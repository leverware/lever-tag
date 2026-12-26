/* Fingerprints, AIFF conversion, duplicate grouping, export, key storage, library. */
const test = require('node:test');
const assert = require('node:assert');
const fs = require('fs');
const path = require('path');
const { fingerprint } = require('../lib/fingerprint-worker');
const { aiffToWav } = require('../lib/audioconv');
const { findDuplicateGroups, diceSim } = require('../lib/duplicates');
const exporter = require('../lib/export');
const { createKeystore } = require('../lib/keystore');
const { createLibrary } = require('../lib/library');
const { tempDir, wavBytes, aiffBytes, sine } = require('./helpers');

const tone = [sine(440, 1, 44100, 0.5), sine(660, 1, 44100, 0.5)];

test('fingerprint: the same audio matches across WAV and AIFF, names and tags', () => {
  const dir = tempDir();
  const wav = path.join(dir, 'a.wav'), aif = path.join(dir, 'renamed.aiff'), other = path.join(dir, 'b.wav');
  fs.writeFileSync(wav, wavBytes(tone, 44100));
  fs.writeFileSync(aif, aiffBytes(tone, 44100));
  fs.writeFileSync(other, wavBytes([sine(441, 1, 44100, 0.5), tone[1]], 44100));
  const a = fingerprint(wav), b = fingerprint(aif), c = fingerprint(other);
  assert.strictEqual(a.hash, b.hash);
  assert.notStrictEqual(a.hash, c.hash);
  assert.ok(Math.abs(a.seconds - 1) < 0.001 && Math.abs(b.seconds - 1) < 0.001);
});

test('fingerprint: MP3 ignores its ID3 tag; other formats hash the whole file', () => {
  const dir = tempDir();
  const audio = Buffer.from('not really mpeg frames, but stable bytes');
  const tag = (n) => Buffer.concat([Buffer.from('ID3'), Buffer.from([4, 0, 0, 0, 0, 0, n]), Buffer.alloc(n, 65)]);
  fs.writeFileSync(path.join(dir, 'a.mp3'), Buffer.concat([tag(10), audio]));
  fs.writeFileSync(path.join(dir, 'b.mp3'), Buffer.concat([tag(40), audio]));
  fs.writeFileSync(path.join(dir, 'c.flac'), audio);
  assert.strictEqual(fingerprint(path.join(dir, 'a.mp3')).hash, fingerprint(path.join(dir, 'b.mp3')).hash);
  assert.ok(fingerprint(path.join(dir, 'c.flac')).hash.startsWith('file:'));
});

test('AIFF converts to a WAV holding the same samples', () => {
  assert.deepStrictEqual(aiffToWav(aiffBytes(tone, 44100)), wavBytes(tone, 44100));
  assert.throws(() => aiffToWav(Buffer.from('RIFFxxxxWAVE')), /Not an AIFF/);
});

test('duplicates: identical by fingerprint, similar by length and name, dismissals remembered', () => {
  const items = [
    { path: '/m/a.wav', name: 'Amber.wav', hash: 'h1', duration: 100 },
    { path: '/m/copy/a.aiff', name: 'Totally Different.aiff', hash: 'h1', duration: 100 },
    { path: '/m/b.wav', name: 'Birch Master.wav', hash: 'h2', duration: 200.2 },
    { path: '/m/b2.wav', name: 'Birch Master v2.wav', hash: 'h3', duration: 200.5 },
    { path: '/m/c.wav', name: 'Zinc.wav', hash: 'h4', duration: 200.4 },
    { path: '/m/d.wav', name: 'Nickel.wav', hash: 'h5', duration: 50 }
  ];
  const groups = findDuplicateGroups(items, []);
  assert.strictEqual(groups.length, 2);
  assert.deepStrictEqual([groups[0].kind, groups[0].items.map(i => i.path)], ['identical', ['/m/a.wav', '/m/copy/a.aiff']]);
  assert.deepStrictEqual([groups[1].kind, groups[1].items.map(i => i.path).sort()], ['similar', ['/m/b.wav', '/m/b2.wav']]);
  assert.strictEqual(findDuplicateGroups(items, [['/m/copy/a.aiff', '/m/a.wav'], ['/m/b.wav', '/m/b2.wav']]).length, 0);
  assert.strictEqual(diceSim('amber', 'amber'), 1);
  assert.strictEqual(diceSim('abc', 'abd'), 0);
});

test('duplicates: a master and a premaster of one track are not listed as similar', () => {
  const items = [
    { path: '/m/Tide.wav', name: 'Tide.wav', hash: 'a', duration: 180, track: 't1' },
    { path: '/m/Tide PM.wav', name: 'Tide PM.wav', hash: 'b', duration: 180, track: 't1' },
    { path: '/old/Tide v2.wav', name: 'Tide v2.wav', hash: 'c', duration: 180.2, track: 't2' }
  ];
  const groups = findDuplicateGroups(items, []);
  assert.equal(groups.length, 1);
  assert.equal(groups[0].kind, 'similar');
  assert.ok(groups[0].items.some(i => i.path === '/old/Tide v2.wav'));
  // With only the two versions of one track, nothing is listed.
  assert.equal(findDuplicateGroups(items.slice(0, 2), []).length, 0);
  // Identical audio is still reported, even inside one track.
  const same = [{ path: '/a', name: 'A.wav', hash: 'h', duration: 9, track: 't' }, { path: '/b', name: 'A PM.wav', hash: 'h', duration: 9, track: 't' }];
  assert.equal(findDuplicateGroups(same, [])[0].kind, 'identical');
});

test('duplicates: same length with different tempos is not a match', () => {
  const items = [
    { path: '/a', name: 'Loop A.wav', hash: 'x', duration: 60, bpm: 120 },
    { path: '/b', name: 'Loop B.wav', hash: 'y', duration: 60, bpm: 90 }
  ];
  assert.strictEqual(findDuplicateGroups(items, []).length, 0);
});

test('export: CSV quotes what needs quoting and defuses spreadsheet formulas', () => {
  const rows = [
    { title: 'Amber, Part "2"', path: path.join('music', '=cmd().wav'), analysis: {
      duration: 100, bpm: 120.04, key: 'C major', camelot: '8B', lufs: -13.3, truePeak: -0.2, tags: ['pop', '120bpm'],
      descriptive: { genre: 'pop', subgenres: [], moods: ['bouncy', 'fun'], emotions: [], energyLevel: 'high', tempoFeel: 'driving',
        instruments: ['claps'], leadInstrument: null, vocals: 'instrumental', dynamics: [], useCases: ['vlog'], sceneKeywords: [], description: 'Line one\nline two' } } },
    { title: 'Unmeasured', path: path.join('music', 'u.wav') }
  ];
  const lines = exporter.toCsv(rows).split('\r\n');
  assert.strictEqual(lines[0], exporter.COLUMNS.join(','));
  assert.ok(lines[1].startsWith("'=cmd().wav,\"Amber, Part \"\"2\"\"\",100,120,C major,8B,-13.3,-0.2,pop,,bouncy; fun,"));
  assert.ok(exporter.toCsv(rows).includes('"Line one\nline two"'));
  assert.ok(lines[lines.length - 2].startsWith('u.wav,Unmeasured,,,,,,,'));
  const json = JSON.parse(exporter.toJson(rows));
  assert.strictEqual(json[0].descriptive.genre, 'pop');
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
  assert.deepStrictEqual(lib.load().folders, []);
  lib.data.folders.push('/music');
  lib.data.files['/music/a.wav'] = { key: '1:2', hash: 'h' };
  lib.saveNow();
  assert.ok(!fs.existsSync(file + '.tmp'));
  const again = createLibrary(file);
  assert.deepStrictEqual(again.load().files['/music/a.wav'], { key: '1:2', hash: 'h' });
  fs.writeFileSync(file, '{ broken');
  const fresh = createLibrary(file);
  assert.deepStrictEqual(fresh.load().folders, []);
  assert.ok(fs.readdirSync(path.dirname(file)).some(f => f.includes('unreadable')));
});
