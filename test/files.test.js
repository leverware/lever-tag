/* The file lister, AIFF conversion, export, tags inside files, key storage, the saved list. */
const test = require('node:test');
const assert = require('node:assert');
const fs = require('fs');
const path = require('path');
const files = require('../lib/files');
const tagwrite = require('../lib/tagwrite');
const { aiffToWav } = require('../lib/audioconv');
const exporter = require('../lib/export');
const { createKeystore } = require('../lib/keystore');
const { createLibrary } = require('../lib/library');
const { tempDir, wavBytes, aiffBytes, sine } = require('./helpers');

const tone = [sine(440, 1, 44100, 0.5), sine(660, 1, 44100, 0.5)];

test('files: a folder gives all its audio, however deep; nothing is left out without being asked', () => {
  const dir = tempDir();
  const put = (rel) => { const p = path.join(dir, rel); fs.mkdirSync(path.dirname(p), { recursive: true }); fs.writeFileSync(p, 'x'); return p; };
  const a = put('Album/One.wav'), b = put('Album/Deep/Two.MP3'), c = put('Loose.flac');
  const k = put('Album/One Stems 100bpm/Kick.wav');
  put('Album/notes.txt'); put('Album/.hidden.wav'); put('_old/Three.wav');
  const txt = put('readme.txt');
  const r = files.collectAudio([path.join(dir, 'Album'), c, txt, c, path.join(dir, 'nowhere')]);
  assert.deepStrictEqual(r.files.map(f => f.path), [a, b, k, c].sort((x, y) => x.localeCompare(y)));
  assert.deepStrictEqual(r.files.find(f => f.path === k).rel, path.join('One Stems 100bpm', 'Kick.wav'));
  assert.strictEqual(r.files.find(f => f.path === c).rel, 'Loose.flac');
  assert.deepStrictEqual([r.other, r.folders], [1, 1]);
  assert.strictEqual(files.collectAudio([c]).folders, 0);
});

test('files: leaving out by the user\'s own words', () => {
  assert.deepStrictEqual(files.parseWords(' Stems, PM ,, pm, premaster '), ['stems', 'pm', 'premaster']);
  assert.deepStrictEqual(files.parseWords(''), []);
  const out = (rel, text) => files.leftOutBy(rel, files.parseWords(text));
  assert.strictEqual(out(path.join('One Stems 100bpm', 'Kick.wav'), 'stem'), 'stem');
  assert.strictEqual(out('Song_stem bass.wav', 'stem'), 'stem');
  assert.strictEqual(out('Song PM.wav', 'PM'), 'pm');
  assert.strictEqual(out('Song-pm2.wav', 'pm'), 'pm');
  assert.strictEqual(out('Song 120bpm.wav', 'pm'), null, 'not inside a longer word');
  assert.strictEqual(out('System Shock.wav', 'stem'), null);
  assert.strictEqual(out('Song.mp3', 'mp'), null, 'the extension is not looked at');
  assert.strictEqual(out('Été premaster.wav', 'premaster, alt'), 'premaster');
  assert.strictEqual(out('Song.wav', ''), null);
});

test('files: tempo written in a name, and the title a file gives', () => {
  assert.strictEqual(files.extractBpm('Amber 120bpm.wav'), 120);
  assert.strictEqual(files.extractBpm('Amber BPM 98'), 98);
  assert.strictEqual(files.extractBpm('Amber_80b.wav'), 80);
  assert.strictEqual(files.extractBpm('Track 9.wav'), null);
  assert.strictEqual(files.extractBpm('Take 300bpm.wav'), null);
  assert.strictEqual(files.titleOf(path.join('a', 'Tin Roof v2.aiff')), 'Tin Roof v2');
});

test('AIFF converts to a WAV holding the same samples', () => {
  assert.deepStrictEqual(aiffToWav(aiffBytes(tone, 44100)), wavBytes(tone, 44100));
  assert.throws(() => aiffToWav(Buffer.from('RIFFxxxxWAVE')), /Not an AIFF/);
});

test('export: CSV quotes what needs quoting and defuses spreadsheet formulas', () => {
  const rows = [
    { title: 'Amber, Part "2"', path: path.join('music', '=cmd().wav'), analysis: {
      duration: 100, bpm: 120.04, key: 'C major', camelot: '8B', tags: ['pop', '120bpm'],
      descriptive: { genre: 'pop', subgenres: [], moods: ['bouncy', 'fun'], emotions: [], energyLevel: 'high', tempoFeel: 'driving',
        instruments: ['claps'], leadInstrument: null, vocals: 'instrumental', dynamics: [], useCases: ['vlog'], sceneKeywords: [], description: 'Line one\nline two' } } },
    { title: 'Unmeasured', path: path.join('music', 'u.wav') }
  ];
  const lines = exporter.toCsv(rows).split('\r\n');
  assert.strictEqual(lines[0], exporter.COLUMNS.join(','));
  assert.ok(lines[1].startsWith("'=cmd().wav,\"Amber, Part \"\"2\"\"\",100,120,C major,8B,pop,,bouncy; fun,"));
  assert.ok(exporter.toCsv(rows).includes('"Line one\nline two"'));
  assert.ok(lines[lines.length - 2].startsWith('u.wav,Unmeasured,,,,,,,'));
  const json = JSON.parse(exporter.toJson(rows));
  assert.strictEqual(json[0].genre, 'pop');
  assert.ok(Array.isArray(json[0].moods) && Array.isArray(json[1].moods));
  assert.strictEqual(json[1].title, 'Unmeasured');
});

test('key storage: saved, read back, replaced and removed', () => {
  const dir = path.join(tempDir(), 'data');
  const ks = createKeystore({ dir, safeStorage: null, platform: 'darwin' });
  assert.strictEqual(ks.get(), '');
  assert.ok(!ks.set('  '));
  assert.ok(ks.set(' key-one '));
  assert.strictEqual(ks.get(), 'key-one');
  if (process.platform !== 'win32') assert.strictEqual(fs.statSync(path.join(dir, 'ai-key')).mode & 0o777, 0o600);
  assert.ok(ks.set('key-two'));
  assert.strictEqual(ks.get(), 'key-two');
  ks.remove();
  assert.ok(!ks.has());
});

test('key storage: encrypted on Windows, never stored in the clear there', () => {
  const dir = tempDir();
  const fake = {
    isEncryptionAvailable: () => true,
    encryptString: (s) => Buffer.from(s.split('').reverse().join('')),
    decryptString: (b) => b.toString().split('').reverse().join('')
  };
  const ks = createKeystore({ dir, safeStorage: fake, platform: 'win32' });
  assert.ok(ks.set('my-secret-key'));
  assert.strictEqual(ks.get(), 'my-secret-key');
  assert.ok(!fs.readFileSync(path.join(dir, 'ai-key')).toString().includes('my-secret-key'));
});

test('library: saves atomically, reloads, and sets a damaged file aside', () => {
  const file = path.join(tempDir(), 'sub', 'library.json');
  const lib = createLibrary(file);
  assert.deepStrictEqual(lib.load().list, []);
  lib.data.list.push('/music/a.wav');
  lib.data.files['/music/a.wav'] = { key: '1:2', hash: 'h' };
  lib.saveNow();
  assert.ok(!fs.existsSync(file + '.tmp'));
  const again = createLibrary(file);
  assert.deepStrictEqual(again.load().files['/music/a.wav'], { key: '1:2', hash: 'h' });
  fs.writeFileSync(file, '{ broken');
  const fresh = createLibrary(file);
  assert.deepStrictEqual(fresh.load().list, []);
  assert.ok(fs.readdirSync(path.dirname(file)).some(f => f.includes('unreadable')));
});

/* ---------- tags inside files ---------- */

const FIELDS = { genre: 'cinematic', bpm: 120, key: 'Am', mood: 'tense; dark', comment: 'A slow cue. Élan 日本語.', keywords: 'chase; night',
  extra: { ENERGY: 'high', 'USE CASES': 'trailer; drama' } };

/* A small MP3-shaped file: an optional ID3 tag, then bytes standing in for sound. */
function fakeMp3(withTag) {
  const sound = Buffer.concat([Buffer.from([0xff, 0xfb, 0x90, 0x00]), Buffer.alloc(400, 7)]);
  if (!withTag) return { bytes: sound, sound };
  const tag = tagwrite.buildId3(null, { genre: 'rock', extra: { ARTISTNOTE: 'keep me' } });
  return { bytes: Buffer.concat([tag, sound]), sound };
}
function fakeFlac() {
  const block = (type, body, last) => Buffer.concat([Buffer.from([(last ? 0x80 : 0) | type, 0, (body.length >> 8) & 255, body.length & 255]), body]);
  const u32 = (n) => { const b = Buffer.alloc(4); b.writeUInt32LE(n); return b; };
  const line = Buffer.from('TITLE=Old Title'), gline = Buffer.from('genre=rock');
  const comment = Buffer.concat([u32(4), Buffer.from('test'), u32(2), u32(line.length), line, u32(gline.length), gline]);
  const sound = Buffer.alloc(300, 9);
  return { bytes: Buffer.concat([Buffer.from('fLaC'), block(0, Buffer.alloc(34, 1)), block(4, comment), block(1, Buffer.alloc(50), true), sound]), sound };
}
const frameTexts = (tagBytes) => {
  const out = {};
  tagwrite.parseId3(tagBytes).frames.forEach(f => { (out[f.id] = out[f.id] || []).push(f.body); });
  return out;
};
const utf16 = (body, skip) => body.subarray(skip).toString('utf16le').replace(/\ufeff/g, '');

test('tagwrite: WAV keeps its sound and other sections, and gains an id3 and an INFO section', () => {
  const dir = tempDir();
  const src = path.join(dir, 'a.wav'), dest = path.join(dir, 'out.wav'), dest2 = path.join(dir, 'out2.wav');
  const plain = wavBytes(tone, 44100);
  // An extra section with an odd length after the sound, as real files have.
  const odd = Buffer.concat([Buffer.from('bext'), Buffer.from([3, 0, 0, 0]), Buffer.from('abc'), Buffer.alloc(1)]);
  const bytes = Buffer.concat([plain, odd]);
  bytes.writeUInt32LE(bytes.length - 8, 4);
  fs.writeFileSync(src, bytes);
  tagwrite.write(src, dest, FIELDS);
  const out = fs.readFileSync(dest);
  assert.strictEqual(out.readUInt32LE(4), out.length - 8);
  assert.ok(out.subarray(0, bytes.length).subarray(12).equals(bytes.subarray(12)), 'everything that was there is still there, in place');
  assert.ok(out.includes(Buffer.from('LIST')) && out.includes(Buffer.from('INFOIGNR')) && out.includes(Buffer.from('id3 ')));
  assert.ok(out.includes(Buffer.from('cinematic', 'utf16le')));
  // Writing again replaces the tags instead of piling them up.
  tagwrite.write(dest, dest2, Object.assign({}, FIELDS, { genre: 'ambient' }));
  const out2 = fs.readFileSync(dest2);
  assert.strictEqual(out2.length, out.length - 6, 'same sections; "ambient" is two letters shorter, once in UTF-16 and once in UTF-8');
  assert.ok(!out2.includes(Buffer.from('cinematic', 'utf16le')) && out2.includes(Buffer.from('ambient', 'utf16le')));
  assert.strictEqual(out2.indexOf(Buffer.from('id3 ')), out2.lastIndexOf(Buffer.from('id3 ')));
  assert.ok(fs.readFileSync(src).equals(bytes), 'the original is only read');
});

test('tagwrite: AIFF gains an ID3 section and still converts to the same WAV', () => {
  const dir = tempDir();
  const src = path.join(dir, 'a.aiff'), dest = path.join(dir, 'out.aiff');
  fs.writeFileSync(src, aiffBytes(tone, 44100));
  tagwrite.write(src, dest, FIELDS);
  const out = fs.readFileSync(dest);
  assert.strictEqual(out.readUInt32BE(4), out.length - 8);
  assert.ok(out.includes(Buffer.from('ID3 ')));
  assert.ok(aiffToWav(out).equals(aiffToWav(fs.readFileSync(src))));
});

test('tagwrite: MP3 with and without a tag; frames it does not own are kept', () => {
  const dir = tempDir();
  for (const withTag of [false, true]) {
    const { bytes, sound } = fakeMp3(withTag);
    const src = path.join(dir, withTag + '.mp3'), dest = path.join(dir, withTag + '-out.mp3');
    fs.writeFileSync(src, bytes);
    tagwrite.write(src, dest, FIELDS);
    const out = fs.readFileSync(dest);
    assert.ok(out.subarray(out.length - sound.length).equals(sound));
    const frames = frameTexts(out.subarray(0, out.length - sound.length));
    assert.strictEqual(frames.TCON.length, 1);
    assert.strictEqual(utf16(frames.TCON[0], 1), 'cinematic');
    assert.strictEqual(utf16(frames.TBPM[0], 1), '120');
    assert.strictEqual(utf16(frames.TKEY[0], 1), 'Am');
    assert.ok(utf16(frames.COMM[0], 4).includes("Élan 日本語"));
    const named = frames.TXXX.map(b => utf16(b, 1));
    assert.ok(named.some(t => t.startsWith('MOOD\0tense; dark')) && named.some(t => t.startsWith('USE CASES\0trailer; drama')));
    assert.strictEqual(named.some(t => t.startsWith('ARTISTNOTE\0keep me')), withTag);
  }
});

test('tagwrite: FLAC keeps its other lines and blocks; same-named lines are replaced whatever their case', () => {
  const dir = tempDir();
  const { bytes, sound } = fakeFlac();
  const src = path.join(dir, 'a.flac'), dest = path.join(dir, 'out.flac');
  fs.writeFileSync(src, bytes);
  tagwrite.write(src, dest, FIELDS);
  const out = fs.readFileSync(dest);
  assert.ok(out.subarray(out.length - sound.length).equals(sound));
  assert.ok(out.subarray(4, 42).equals(bytes.subarray(4, 42)), 'the stream description is untouched');
  const text = out.toString('latin1');
  assert.ok(text.includes('TITLE=Old Title') && text.includes('GENRE=cinematic') && text.includes('INITIALKEY=Am') && text.includes('USE_CASES=trailer; drama'));
  assert.ok(!text.includes('genre=rock'));
});

test('tagwrite: refuses what it is not sure about, and never writes over a file', () => {
  const dir = tempDir();
  const put = (name, bytes) => { const p = path.join(dir, name); fs.writeFileSync(p, bytes); return p; };
  const good = put('good.wav', wavBytes(tone, 44100));
  const reason = (fn) => { try { fn(); } catch (e) { return e; } return null; };
  assert.ok(reason(() => tagwrite.plan(put('a.m4a', Buffer.alloc(40)), FIELDS)) instanceof tagwrite.Refused);
  assert.ok(reason(() => tagwrite.plan(put('notwav.wav', Buffer.from('this is not a wave file at all')), FIELDS)) instanceof tagwrite.Refused);
  const rf64 = wavBytes(tone, 44100); rf64.write('RF64', 0);
  assert.match(reason(() => tagwrite.plan(put('big.wav', rf64), FIELDS)).message, /RF64/);
  const cut = wavBytes(tone, 44100);
  assert.ok(reason(() => tagwrite.plan(put('cut.wav', Buffer.concat([cut, Buffer.from('LIST'), Buffer.from([99, 0, 0, 0]), Buffer.from('ab')])), FIELDS)) instanceof tagwrite.Refused);
  const v22 = Buffer.concat([Buffer.from('ID3'), Buffer.from([2, 0, 0, 0, 0, 0, 0]), Buffer.alloc(40, 5)]);
  assert.match(reason(() => tagwrite.plan(put('old.mp3', v22), FIELDS)).message, /old kind of tag/);
  // An existing destination is left exactly as it is.
  const there = put('there.wav', Buffer.from('mine'));
  assert.strictEqual(reason(() => tagwrite.write(good, there, FIELDS)).code, 'EEXIST');
  assert.strictEqual(fs.readFileSync(there, 'utf8'), 'mine');
  // A refused write leaves nothing behind.
  const dest = path.join(dir, 'never.m4a');
  assert.ok(reason(() => tagwrite.write(put('b.m4a', Buffer.alloc(40)), dest, FIELDS)));
  assert.ok(!fs.existsSync(dest));
});

test('tagwrite: a WAV whose sound section runs past the end is brought back to a sound file', () => {
  const dir = tempDir();
  const src = path.join(dir, 'ragged.wav'), dest = path.join(dir, 'out.wav');
  const bytes = wavBytes(tone, 44100);
  bytes.writeUInt32LE(bytes.length, 40); // claims 44 bytes more sound than there is
  fs.writeFileSync(src, bytes);
  tagwrite.write(src, dest, FIELDS);
  const out = fs.readFileSync(dest);
  assert.strictEqual(out.readUInt32LE(40), bytes.length - 44);
  assert.ok(out.subarray(44, bytes.length).equals(bytes.subarray(44)));
});

test('export: the fields that go inside a file', () => {
  assert.strictEqual(exporter.fileFields({ duration: 10, bpm: 120, key: 'C major', camelot: '8B', tags: [] }), null, 'nothing is written before there are tags');
  const analysis = { duration: 100, bpm: 119.6, key: 'F# minor', camelot: '11A', tags: ['cinematic', 'tense', '120bpm'],
    descriptive: { genre: 'hip-hop', subgenres: ['tension-underscore'], moods: ['tense', 'dark'], emotions: [], energyLevel: 'very-high', tempoFeel: 'driving',
      instruments: ['strings-section'], leadInstrument: null, vocals: 'female-lead', dynamics: ['stinger-ending'], useCases: ['true-crime'], sceneKeywords: ['car-chase', 'tense'], description: 'A cue.' } };
  const names = { genres: { 'hip-hop': 'Hip Hop' }, moods: { tense: 'Tense', dark: 'Dark' }, useCases: { 'true-crime': 'True Crime' }, instruments: { 'strings-section': 'Strings' } };
  const f = exporter.fileFields(analysis, names);
  assert.deepStrictEqual([f.genre, f.bpm, f.key, f.mood, f.comment], ['Hip Hop', 120, 'F#m', 'Tense; Dark', 'A cue.']);
  assert.strictEqual(f.keywords, 'Hip Hop; tension underscore; Tense; Dark; Strings; True Crime; car chase', 'each word once, whatever its case');
  assert.deepStrictEqual([f.extra['USE CASES'], f.extra.ENERGY, f.extra.VOCALS, f.extra.DYNAMICS, f.extra.EMOTIONS], ['True Crime', 'very high', 'female lead', 'stinger ending', '']);
  // Without the lists of names, ids are still made readable.
  assert.strictEqual(exporter.fileFields(analysis).genre, 'hip hop');
  assert.strictEqual(exporter.shortKey('C major'), 'C');
  assert.strictEqual(exporter.shortKey('nonsense'), '');
});
