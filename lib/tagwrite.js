/*
 * tagwrite.js — put tags into audio files.
 *
 * Works on WAV, AIFF, MP3 and FLAC. The sound itself is never decoded or
 * re-encoded: the file is taken apart into its sections, the section that
 * holds the tags is replaced, and every other byte is copied across as it
 * is. The result always goes to a NEW file; the caller decides whether
 * that file then takes the place of the original.
 *
 *   plan(file, fields)           -> what the new file will be made of
 *   write(file, dest, fields)    -> writes it, then checks that the sound
 *                                   in dest is byte for byte the sound in file
 *
 * fields: { genre, bpm, key, mood, comment, keywords, extra: { NAME: text } }
 *   All are plain text and all are optional. An empty field is left alone
 *   in the file, never cleared.
 *
 * Where the tags go:
 *   MP3   ID3v2 tag at the start (an existing v2.3 or v2.4 tag is kept and
 *         updated; a new one is v2.3, which the most programs read)
 *   WAV   an "id3 " section and a LIST/INFO section, both at the end
 *   AIFF  an "ID3 " section at the end
 *   FLAC  the Vorbis comment block
 *
 * A file this module is not sure about is refused with a plain reason
 * rather than risked.
 */
const fs = require('fs');
const path = require('path');
const crypto = require('crypto');

class Refused extends Error {}
const refuse = (why) => { throw new Refused(why); };

const SUPPORTED = { '.wav': 'wav', '.aif': 'aiff', '.aiff': 'aiff', '.mp3': 'mp3', '.flac': 'flac' };
const kindOf = (file) => SUPPORTED[path.extname(file).toLowerCase()] || null;

/* ---------- reading pieces of a file ---------- */

function readAt(fd, pos, len) {
  const buf = Buffer.alloc(len);
  const got = fs.readSync(fd, buf, 0, len, pos);
  return got === len ? buf : buf.subarray(0, got);
}

/* ---------- ID3v2 ---------- */

const syncsafe = (n) => Buffer.from([(n >> 21) & 0x7f, (n >> 14) & 0x7f, (n >> 7) & 0x7f, n & 0x7f]);
const unsyncsafe = (b, o) => ((b[o] & 0x7f) << 21) | ((b[o + 1] & 0x7f) << 14) | ((b[o + 2] & 0x7f) << 7) | (b[o + 3] & 0x7f);

/* Text for a frame body. v2.3 uses UTF-16 with a byte-order mark, v2.4 UTF-8. */
function encText(text, version) {
  if (version === 4) return { enc: 3, bytes: Buffer.from(text, 'utf8'), nul: Buffer.from([0]) };
  return { enc: 1, bytes: Buffer.concat([Buffer.from([0xff, 0xfe]), Buffer.from(text, 'utf16le')]), nul: Buffer.from([0, 0]) };
}
function textFrame(text, version) {
  const t = encText(text, version);
  return Buffer.concat([Buffer.from([t.enc]), t.bytes]);
}
/* TXXX and COMM carry a short description before the text. */
function describedFrame(desc, text, version, lang) {
  const d = encText(desc, version), t = encText(text, version);
  return Buffer.concat([Buffer.from([t.enc]), lang ? Buffer.from(lang, 'latin1') : Buffer.alloc(0), d.bytes, d.nul, t.bytes]);
}

/* The description of an existing TXXX or COMM frame, to tell ours apart. */
function frameDescription(body, hasLang) {
  if (!body.length) return '';
  const enc = body[0];
  let p = 1 + (hasLang ? 3 : 0);
  const wide = enc === 1 || enc === 2;
  let end = p;
  if (wide) { while (end + 1 < body.length && !(body[end] === 0 && body[end + 1] === 0)) end += 2; }
  else { while (end < body.length && body[end] !== 0) end++; }
  const raw = body.subarray(p, end);
  try {
    if (enc === 1) return raw.length >= 2 && raw[0] === 0xfe && raw[1] === 0xff
      ? Buffer.from(raw.subarray(2)).swap16().toString('utf16le') : raw.subarray(raw.length >= 2 && raw[0] === 0xff ? 2 : 0).toString('utf16le');
    if (enc === 2) return Buffer.from(raw).swap16().toString('utf16le');
    return raw.toString(enc === 3 ? 'utf8' : 'latin1');
  } catch (e) { return ''; }
}

/* Split an existing tag into its frames. Refuses what cannot be kept safely. */
function parseId3(tag) {
  if (tag.length < 10 || tag.toString('latin1', 0, 3) !== 'ID3') refuse('its tag section is not one this version understands');
  const version = tag[3], flags = tag[5];
  if (version !== 3 && version !== 4) refuse('it has an old kind of tag (ID3v2.' + version + ') that this version does not update');
  if (flags & 0x80) refuse('its tag uses a storage scheme (unsynchronisation) that this version does not update');
  if (flags & 0x40) refuse('its tag has an extended header, which this version does not update');
  if (flags & 0x10) refuse('its tag has a footer, which this version does not update');
  const size = unsyncsafe(tag, 6);
  const frames = [];
  let p = 10;
  const end = Math.min(10 + size, tag.length);
  while (p + 10 <= end) {
    const id = tag.toString('latin1', p, p + 4);
    if (!/^[A-Z0-9]{4}$/.test(id)) break; // padding, or the end
    const len = version === 4 ? unsyncsafe(tag, p + 4) : tag.readUInt32BE(p + 4);
    const fflags = tag.readUInt16BE(p + 8);
    if (p + 10 + len > end) refuse('its existing tag is damaged');
    frames.push({ id, flags: fflags, body: tag.subarray(p + 10, p + 10 + len) });
    p += 10 + len;
  }
  return { version, frames };
}

const TXXX_NAMES = { mood: 'MOOD', keywords: 'KEYWORDS' };

/* A whole ID3v2 tag: the frames of `existing` (a Buffer, or null) with the
   given fields put in place of the old ones. */
function buildId3(existing, fields) {
  const old = existing ? parseId3(existing) : { version: 3, frames: [] };
  const version = old.version;
  const fresh = [];
  const drop = new Set();     // plain frame ids we replace
  const dropTxxx = new Set(); // TXXX descriptions we replace (upper case)
  let dropComment = false;

  const put = (id, body) => fresh.push({ id, flags: 0, body });
  const txxx = (name, text) => { dropTxxx.add(name.toUpperCase()); put('TXXX', describedFrame(name, text, version, null)); };

  if (fields.genre) { drop.add('TCON'); put('TCON', textFrame(fields.genre, version)); }
  if (fields.bpm) { drop.add('TBPM'); put('TBPM', textFrame(String(fields.bpm), version)); }
  if (fields.key) { drop.add('TKEY'); put('TKEY', textFrame(fields.key, version)); }
  if (fields.mood) {
    if (version === 4) { drop.add('TMOO'); put('TMOO', textFrame(fields.mood, version)); }
    txxx(TXXX_NAMES.mood, fields.mood);
  }
  if (fields.keywords) txxx(TXXX_NAMES.keywords, fields.keywords);
  if (fields.comment) { dropComment = true; put('COMM', describedFrame('', fields.comment, version, 'eng')); }
  Object.keys(fields.extra || {}).forEach(name => { if (fields.extra[name]) txxx(name, fields.extra[name]); });

  const kept = old.frames.filter(f => {
    if (drop.has(f.id)) return false;
    if (f.id === 'TXXX' && dropTxxx.has(frameDescription(f.body, false).toUpperCase())) return false;
    // The plain comment (the one with no description) is ours to replace.
    if (f.id === 'COMM' && dropComment && frameDescription(f.body, true) === '') return false;
    return true;
  });

  const parts = [];
  kept.concat(fresh).forEach(f => {
    const head = Buffer.alloc(10);
    head.write(f.id, 0, 4, 'latin1');
    if (version === 4) syncsafe(f.body.length).copy(head, 4); else head.writeUInt32BE(f.body.length, 4);
    head.writeUInt16BE(f.flags, 8);
    parts.push(head, f.body);
  });
  parts.push(Buffer.alloc(1024)); // room for small later edits by other programs
  const bodyBytes = Buffer.concat(parts);
  if (bodyBytes.length > 0x0fffffff) refuse('its tags would be too large');
  const header = Buffer.concat([Buffer.from('ID3', 'latin1'), Buffer.from([version, 0, 0]), syncsafe(bodyBytes.length)]);
  return Buffer.concat([header, bodyBytes]);
}

/* ---------- the plans: a list of parts the new file is made of ----------
   Each part is { data: Buffer } or { from: start, to: end } (bytes copied
   from the original). `audio` names the byte range that is the sound. */

function planMp3(fd, size, fields) {
  const head = readAt(fd, 0, 10);
  let tagLen = 0, existing = null;
  if (head.length === 10 && head.toString('latin1', 0, 3) === 'ID3') {
    tagLen = 10 + unsyncsafe(head, 6);
    if (tagLen > size || tagLen > 64 * 1024 * 1024) refuse('its existing tag is damaged');
    existing = readAt(fd, 0, tagLen);
  }
  if (size - tagLen < 4) refuse('it holds no sound');
  return { parts: [{ data: buildId3(existing, fields) }, { from: tagLen, to: size }], audio: { from: tagLen, to: size } };
}

/* RIFF (little-endian sizes) and AIFF (big-endian) share one shape: a
   12-byte header, then sections of { 4-letter name, size, bytes, pad }. */
function readSections(fd, size, bigEndian, formNames, typeNames) {
  const head = readAt(fd, 0, 12);
  const form = head.toString('latin1', 0, 4), type = head.toString('latin1', 8, 12);
  if (head.length < 12 || !formNames.includes(form)) refuse(form === 'RF64' || form === 'BW64'
    ? 'it is a very large file in the RF64 format, which this version does not update' : 'it is not laid out as expected');
  if (!typeNames.includes(type)) refuse('it is not laid out as expected');
  const sections = [];
  let p = 12;
  while (p + 8 <= size) {
    const h = readAt(fd, p, 8);
    const id = h.toString('latin1', 0, 4);
    const len = bigEndian ? h.readUInt32BE(4) : h.readUInt32LE(4);
    if (p + 8 + len > size) {
      // Some programs leave the last section's size slightly wrong. Only the
      // sound section may run to the end of the file; anything else is refused.
      if (id === (bigEndian ? 'SSND' : 'data')) { sections.push({ id, start: p, bodyLen: size - p - 8, end: size, ragged: true }); break; }
      refuse('one of its sections is cut short');
    }
    const end = p + 8 + len + (len % 2);
    sections.push({ id, start: p, bodyLen: len, end: Math.min(end, size) });
    p = end;
  }
  return { type, sections };
}

function sectionHeader(id, len, bigEndian) {
  const h = Buffer.alloc(8);
  h.write(id, 0, 4, 'latin1');
  if (bigEndian) h.writeUInt32BE(len, 4); else h.writeUInt32LE(len, 4);
  return h;
}
const padded = (buf) => (buf.length % 2 ? Buffer.concat([buf, Buffer.alloc(1)]) : buf);

/* The LIST/INFO section of a WAV: older, simpler, read by many programs. */
function buildInfoList(existingBody, fields) {
  const items = [];
  if (existingBody && existingBody.toString('latin1', 0, 4) === 'INFO') {
    let p = 4;
    while (p + 8 <= existingBody.length) {
      const id = existingBody.toString('latin1', p, p + 4);
      const len = existingBody.readUInt32LE(p + 4);
      if (p + 8 + len > existingBody.length) break;
      items.push({ id, body: existingBody.subarray(p + 8, p + 8 + len) });
      p += 8 + len + (len % 2);
    }
  }
  const set = (id, text) => {
    if (!text) return;
    const body = Buffer.concat([Buffer.from(text, 'utf8'), Buffer.alloc(1)]);
    const at = items.findIndex(i => i.id === id);
    if (at >= 0) items[at] = { id, body }; else items.push({ id, body });
  };
  set('IGNR', fields.genre);
  set('ICMT', fields.comment);
  set('IKEY', fields.keywords);
  if (!items.length) return null;
  const parts = [Buffer.from('INFO', 'latin1')];
  items.forEach(i => parts.push(sectionHeader(i.id, i.body.length, false), padded(i.body)));
  return Buffer.concat(parts);
}

function planContainer(fd, size, fields, kind) {
  const big = kind === 'aiff';
  const { sections } = big
    ? readSections(fd, size, true, ['FORM'], ['AIFF', 'AIFC'])
    : readSections(fd, size, false, ['RIFF'], ['WAVE']);
  const soundId = big ? 'SSND' : 'data';
  const sound = sections.filter(s => s.id === soundId);
  if (sound.length !== 1) refuse('it does not hold exactly one section of sound');

  const isId3 = (s) => s.id.toLowerCase() === 'id3 ';
  const isInfo = (s) => !big && s.id === 'LIST' && s.bodyLen >= 4 && readAt(fd, s.start + 8, 4).toString('latin1') === 'INFO';
  const oldId3 = sections.find(isId3);
  const oldInfo = sections.find(isInfo);
  const tooBig = (s) => s && s.bodyLen > 64 * 1024 * 1024;
  if (tooBig(oldId3) || tooBig(oldInfo)) refuse('its existing tags are unusually large');

  const parts = [{ data: null }]; // the 12-byte header, filled in below
  const header = readAt(fd, 0, 12);
  let total = 4; // the type name counts toward the size
  let audio = null;
  sections.forEach(s => {
    if (isId3(s) || isInfo(s)) return; // rebuilt below
    if (s.ragged || (s.end - s.start) % 2) {
      // Bring a ragged last section back to an even length.
      parts.push({ data: sectionHeader(s.id, s.bodyLen, big) }, { from: s.start + 8, to: s.start + 8 + s.bodyLen });
      if (s.bodyLen % 2) parts.push({ data: Buffer.alloc(1) });
      total += 8 + s.bodyLen + (s.bodyLen % 2);
    } else {
      parts.push({ from: s.start, to: s.end });
      total += s.end - s.start;
    }
    if (s.id === soundId) audio = { from: s.start + 8, to: s.start + 8 + s.bodyLen };
  });

  if (!big) {
    const info = buildInfoList(oldInfo ? readAt(fd, oldInfo.start + 8, oldInfo.bodyLen) : null, fields);
    if (info) { parts.push({ data: sectionHeader('LIST', info.length, false) }, { data: padded(info) }); total += 8 + info.length + (info.length % 2); }
  }
  const id3 = buildId3(oldId3 ? readAt(fd, oldId3.start + 8, oldId3.bodyLen) : null, fields);
  parts.push({ data: sectionHeader(big ? 'ID3 ' : 'id3 ', id3.length, big) }, { data: padded(id3) });
  total += 8 + id3.length + (id3.length % 2);

  if (total > 0xffffffff) refuse('it would grow past the largest size this kind of file allows');
  const newHeader = Buffer.from(header);
  if (big) newHeader.writeUInt32BE(total, 4); else newHeader.writeUInt32LE(total, 4);
  parts[0].data = newHeader;
  return { parts, audio };
}

/* FLAC keeps its tags as NAME=text lines in one "Vorbis comment" block. */
function planFlac(fd, size, fields) {
  if (readAt(fd, 0, 4).toString('latin1') !== 'fLaC') refuse('it does not start the way a FLAC file should');
  const blocks = [];
  let p = 4, last = false;
  while (!last) {
    const h = readAt(fd, p, 4);
    if (h.length < 4) refuse('its header is cut short');
    last = !!(h[0] & 0x80);
    const type = h[0] & 0x7f, len = h.readUIntBE(1, 3);
    if (p + 4 + len > size) refuse('its header is cut short');
    blocks.push({ type, start: p, len });
    p += 4 + len;
  }
  const audioStart = p;
  if (blocks[0].type !== 0) refuse('it does not start the way a FLAC file should');

  const wanted = {};
  const set = (name, text) => { if (text) wanted[name] = text; };
  set('GENRE', fields.genre);
  set('BPM', fields.bpm ? String(fields.bpm) : '');
  set('INITIALKEY', fields.key);
  set('MOOD', fields.mood);
  set('COMMENT', fields.comment);
  set('DESCRIPTION', fields.comment);
  set('KEYWORDS', fields.keywords);
  Object.keys(fields.extra || {}).forEach(name => set(name.toUpperCase().replace(/[^A-Z0-9_]/g, '_'), fields.extra[name]));

  let vendor = Buffer.from('LEVER_TAG', 'utf8');
  let lines = [];
  const oldComment = blocks.find(b => b.type === 4);
  if (oldComment) {
    const body = readAt(fd, oldComment.start + 4, oldComment.len);
    try {
      const vlen = body.readUInt32LE(0);
      vendor = body.subarray(4, 4 + vlen);
      let q = 4 + vlen;
      const count = body.readUInt32LE(q); q += 4;
      for (let i = 0; i < count; i++) {
        const l = body.readUInt32LE(q); q += 4;
        if (q + l > body.length) throw new Error('short');
        lines.push(body.subarray(q, q + l)); q += l;
      }
    } catch (e) { refuse('its existing tags are damaged'); }
  }
  const nameOf = (line) => { const s = line.toString('utf8'); const eq = s.indexOf('='); return eq < 0 ? '' : s.slice(0, eq).toUpperCase(); };
  lines = lines.filter(line => !(nameOf(line) in wanted));
  Object.keys(wanted).forEach(name => lines.push(Buffer.from(name + '=' + wanted[name], 'utf8')));
  const u32 = (n) => { const b = Buffer.alloc(4); b.writeUInt32LE(n, 0); return b; };
  const comment = Buffer.concat([u32(vendor.length), vendor, u32(lines.length)].concat(...lines.map(l => [u32(l.length), l])));
  if (comment.length > 0xffffff) refuse('its tags would be too large');

  const blockHeader = (type, len, isLast) => { const b = Buffer.alloc(4); b[0] = (isLast ? 0x80 : 0) | type; b.writeUIntBE(len, 1, 3); return b; };
  const parts = [{ data: Buffer.from('fLaC', 'latin1') }];
  // Every block is kept in its place, except the comment (rebuilt) and
  // padding (dropped, then added back fresh at the end).
  const keep = blocks.filter(b => b.type !== 4 && b.type !== 1);
  keep.forEach(b => parts.push({ data: blockHeader(b.type, b.len, false) }, { from: b.start + 4, to: b.start + 4 + b.len }));
  parts.push({ data: blockHeader(4, comment.length, false) }, { data: comment });
  parts.push({ data: blockHeader(1, 1024, true) }, { data: Buffer.alloc(1024) });
  parts.push({ from: audioStart, to: size });
  return { parts, audio: { from: audioStart, to: size } };
}

/* `kind` is only given when the file's name does not say what it is (a
   temporary file being checked). */
function plan(file, fields, kind) {
  kind = kind || kindOf(file);
  if (!kind) refuse('this kind of file cannot carry tags from LEVER_TAG yet');
  const fd = fs.openSync(file, 'r');
  try {
    const size = fs.fstatSync(fd).size;
    if (kind === 'mp3') return planMp3(fd, size, fields);
    if (kind === 'flac') return planFlac(fd, size, fields);
    return planContainer(fd, size, fields, kind);
  } finally { fs.closeSync(fd); }
}

/* ---------- writing and checking ---------- */

const CHUNK = 4 * 1024 * 1024;

function copyRange(inFd, outFd, from, to, hash) {
  const buf = Buffer.alloc(Math.min(CHUNK, Math.max(1, to - from)));
  let p = from;
  while (p < to) {
    const n = fs.readSync(inFd, buf, 0, Math.min(buf.length, to - p), p);
    if (n <= 0) throw new Error('the file ended early');
    const piece = buf.subarray(0, n);
    if (outFd !== null) fs.writeSync(outFd, piece);
    if (hash) hash.update(piece);
    p += n;
  }
}

function hashRange(file, from, to) {
  const fd = fs.openSync(file, 'r');
  try {
    const hash = crypto.createHash('sha1');
    copyRange(fd, null, from, to, hash);
    return hash.digest('hex');
  } finally { fs.closeSync(fd); }
}

/*
 * Write a tagged version of `file` to `dest` (which must not exist), then
 * prove that the sound in it is unchanged: `dest` is taken apart again
 * from scratch and its sound section compared with the original's.
 * On any failure `dest` is removed and the error is thrown.
 */
function write(file, dest, fields) {
  const p = plan(file, fields);
  const inFd = fs.openSync(file, 'r');
  let outFd = null;
  const soundBefore = crypto.createHash('sha1');
  try {
    outFd = fs.openSync(dest, 'wx'); // never over an existing file
    for (const part of p.parts) {
      if (part.data) fs.writeSync(outFd, part.data);
      else copyRange(inFd, outFd, part.from, part.to, part.from === p.audio.from && part.to === p.audio.to ? soundBefore : null);
    }
    fs.fsyncSync(outFd);
    fs.closeSync(outFd); outFd = null;
    // An empty field list makes plan() keep what is there, which is all
    // the check needs: where the sound sits in the new file.
    const after = plan(dest, {}, kindOf(file));
    const before = soundBefore.digest('hex');
    const direct = p.parts.some(part => !part.data && part.from === p.audio.from && part.to === p.audio.to)
      ? before : hashRange(file, p.audio.from, p.audio.to);
    if (after.audio.to - after.audio.from !== p.audio.to - p.audio.from || hashRange(dest, after.audio.from, after.audio.to) !== direct) {
      throw new Error('the sound in the new file did not match the original, so it was not kept');
    }
  } catch (e) {
    if (outFd !== null) { try { fs.closeSync(outFd); } catch (e2) { /* already closed */ } }
    if (!(e && e.code === 'EEXIST')) { try { fs.unlinkSync(dest); } catch (e2) { /* nothing was made */ } }
    throw e;
  } finally { fs.closeSync(inFd); }
}

module.exports = { plan, write, kindOf, buildId3, parseId3, Refused, SUPPORTED };
