/*
 * fingerprint-worker.js — audio fingerprints in a helper process.
 *
 * For WAV and AIFF the fingerprint is a hash of the DECODED samples in one
 * canonical byte order, so the same audio gives the same fingerprint whether
 * it lives in a WAV or an AIFF, whatever the file is named, and whatever
 * tags are embedded. Container bytes, tags and names never enter the hash.
 * MP3s are hashed over their audio bytes (after any leading ID3 tag).
 * Other formats are hashed whole, which still catches straight copies.
 *
 * Files are only read, never changed.
 */
const fs = require('fs');
const path = require('path');
const crypto = require('crypto');

function pcmInfoWav(buf) {
  let off = 12, fmt = null, data = null;
  while (off + 8 <= buf.length) {
    const id = buf.toString('ascii', off, off + 4);
    let size = buf.readUInt32LE(off + 4);
    if (size > buf.length - (off + 8)) size = buf.length - (off + 8);
    if (id === 'fmt ') {
      let audioFormat = buf.readUInt16LE(off + 8);
      if (audioFormat === 0xfffe && size >= 40) audioFormat = buf.readUInt16LE(off + 8 + 24);
      fmt = { audioFormat, channels: buf.readUInt16LE(off + 10), sampleRate: buf.readUInt32LE(off + 12), bits: buf.readUInt16LE(off + 22) };
    } else if (id === 'data') data = { start: off + 8, size };
    off += 8 + size + (size % 2);
  }
  if (!fmt || !data || fmt.audioFormat !== 1) return null;
  return { start: data.start, size: data.size, bits: fmt.bits, channels: fmt.channels, sampleRate: fmt.sampleRate, le: true };
}

function pcmInfoAiff(buf) {
  let off = 12, comm = null, ssnd = null, rate = 0, le = false;
  const aifc = buf.toString('ascii', 8, 12) === 'AIFC';
  while (off + 8 <= buf.length) {
    const id = buf.toString('ascii', off, off + 4);
    let size = buf.readUInt32BE(off + 4);
    if (size > buf.length - (off + 8)) size = buf.length - (off + 8);
    if (id === 'COMM') {
      comm = { channels: buf.readUInt16BE(off + 8), bits: buf.readUInt16BE(off + 14) };
      const expon = buf.readUInt16BE(off + 16) & 0x7fff;
      const hi = buf.readUInt32BE(off + 18), lo = buf.readUInt32BE(off + 22);
      rate = Math.round((hi * 4294967296 + lo) * Math.pow(2, expon - 16383 - 63));
      if (aifc && size >= 22) {
        const comp = buf.toString('ascii', off + 26, off + 30).toLowerCase();
        if (comp === 'sowt') le = true;
        else if (comp !== 'none') return null; // compressed AIFF-C
      }
    } else if (id === 'SSND') {
      const dataOffset = buf.readUInt32BE(off + 8);
      ssnd = { start: off + 16 + dataOffset, size: size - 8 - dataOffset };
    }
    off += 8 + size + (size % 2);
  }
  if (!comm || !ssnd) return null;
  return { start: ssnd.start, size: ssnd.size, bits: comm.bits, channels: comm.channels, sampleRate: rate, le };
}

function fingerprint(filePath) {
  const buf = fs.readFileSync(filePath);
  const ext = path.extname(filePath).toLowerCase();
  const hash = crypto.createHash('sha1');

  if (ext === '.mp3') {
    let start = 0;
    if (buf.toString('ascii', 0, 3) === 'ID3') {
      const size = ((buf[6] & 0x7f) << 21) | ((buf[7] & 0x7f) << 14) | ((buf[8] & 0x7f) << 7) | (buf[9] & 0x7f);
      start = 10 + size;
    }
    hash.update(buf.subarray(start));
    return { hash: 'mp3:' + hash.digest('hex'), seconds: 0, peakDb: null };
  }

  const info = ext === '.wav' ? pcmInfoWav(buf) : (ext === '.aif' || ext === '.aiff') ? pcmInfoAiff(buf) : null;
  if (!info) {
    hash.update(buf);
    return { hash: 'file:' + hash.digest('hex'), seconds: 0, peakDb: null };
  }
  const bytes = Math.ceil(info.bits / 8);
  const pcm = buf.subarray(info.start, info.start + info.size - (info.size % bytes));
  if (info.le || bytes === 1) {
    hash.update(pcm); // already canonical little-endian
  } else {
    // Byte-swap big-endian samples to the canonical order, in chunks that
    // are always a whole number of samples.
    const CHUNK = (1 << 20) - ((1 << 20) % bytes);
    const tmp = Buffer.alloc(Math.min(CHUNK, pcm.length));
    let base = 0;
    while (base < pcm.length) {
      let len = Math.min(CHUNK, pcm.length - base);
      len -= len % bytes;
      if (!len) break;
      for (let i = 0; i < len; i += bytes) {
        for (let b = 0; b < bytes; b++) tmp[i + b] = pcm[base + i + bytes - 1 - b];
      }
      hash.update(tmp.subarray(0, len));
      base += len;
    }
  }
  const frames = Math.floor(info.size / (bytes * info.channels));
  const seconds = info.sampleRate ? frames / info.sampleRate : 0;
  return { hash: 'pcm' + info.bits + ':' + hash.digest('hex'), seconds };
}

if (require.main === module) {
  process.on('message', ({ items }) => {
    const results = [];
    for (const item of items || []) {
      try {
        const r = fingerprint(item.path);
        results.push({ path: item.path, ok: true, hash: r.hash, seconds: r.seconds, key: item.key });
      } catch (e) {
        results.push({ path: item.path, ok: false, error: String(e.message || e) });
      }
      if (process.send) process.send({ progress: results.length, total: (items || []).length });
    }
    // Exit only once the results message has actually been delivered:
    // exiting immediately can discard it when the payload is large.
    if (process.send) process.send({ done: true, results }, () => process.exit(0));
    else process.exit(0);
  });
}

module.exports = { fingerprint };
