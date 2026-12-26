const test = require('node:test');
const assert = require('node:assert');
const fs = require('fs');
const path = require('path');
const { scanFolder, cleanTitle, extractBpm, isPremasterName } = require('../lib/scan');
const { tempDir } = require('./helpers');

function tree(root, files) {
  for (const f of files) {
    const full = path.join(root, ...f.split('/'));
    fs.mkdirSync(path.dirname(full), { recursive: true });
    fs.writeFileSync(full, '');
  }
}

test('reads tempo tokens from names', () => {
  assert.strictEqual(extractBpm('Amber 120bpm.wav'), 120);
  assert.strictEqual(extractBpm('Amber BPM 98'), 98);
  assert.strictEqual(extractBpm('Amber_80b.wav'), 80);
  assert.strictEqual(extractBpm('Track 9.wav'), null);
  assert.strictEqual(extractBpm('Shipment 999bpm'), null);
});

test('cleans classification words out of titles', () => {
  assert.strictEqual(cleanTitle('Amber - Master.wav'), 'Amber');
  assert.strictEqual(cleanTitle('Amber PM.wav'), 'Amber');
  assert.strictEqual(cleanTitle('Amber_premaster_120bpm.aif'), 'Amber');
  assert.strictEqual(cleanTitle('Amber Stems'), 'Amber');
  assert.strictEqual(cleanTitle('Shipment.wav'), 'Shipment');
  assert.strictEqual(cleanTitle('Mr. Jones.flac'), 'Mr Jones');
});

test('premasters are told apart from tempo tokens and ordinary words', () => {
  ['Amber PM.wav', 'AmberPM.wav', 'pm-mix.wav', 'Amber premaster.wav', 'Amber Pre-Master 120bpm.aif'].forEach(n => assert.ok(isPremasterName(n), n));
  ['Amber.wav', 'Amber 120bpm.wav', 'Long Piece 66bpm.mp3', 'Shipment.wav', 'Amber - Master.wav'].forEach(n => assert.ok(!isPremasterName(n), n));
});

test('groups masters, premasters and stems into tracks', () => {
  const root = tempDir();
  tree(root, [
    'Amber/Amber.wav', 'Amber/Amber PM.wav', 'Amber/Amber Stems 120/Drums.wav', 'Amber/Amber Stems 120/Bass.wav',
    'Birch - Master.mp3', 'Birch - Master.wav',
    'Cobalt/Stems/Cobalt Piano 96bpm.wav',
    '夜明け.wav', '.hidden.wav', 'notes.txt'
  ]);
  const { tracks, stats } = scanFolder(root);
  const by = Object.fromEntries(tracks.map(t => [t.title, t]));
  assert.deepStrictEqual(Object.keys(by).sort(), ['Amber', 'Birch', 'Cobalt', '夜明け']);

  assert.ok(by.Amber.master && by.Amber.premaster && by.Amber.stems);
  assert.strictEqual(by.Amber.bpm, 120);
  assert.strictEqual(path.basename(by.Amber.masterPath), 'Amber.wav');
  assert.strictEqual(path.basename(by.Amber.premasterPath), 'Amber PM.wav');
  assert.strictEqual(by.Amber.files.length, 2, 'stem files are not listed as loose audio');

  assert.strictEqual(path.basename(by.Birch.masterPath), 'Birch - Master.wav', 'WAV is preferred over MP3');
  assert.strictEqual(by.Birch.files.length, 2);

  assert.ok(by.Cobalt.stems && !by.Cobalt.master, 'a generic Stems folder takes its name from the parent');
  assert.strictEqual(by.Cobalt.bpm, 96);

  assert.strictEqual(stats.audioFiles, 5);
  assert.strictEqual(stats.stemFolders, 2);
});

test('a missing folder scans as empty instead of throwing', () => {
  assert.deepStrictEqual(scanFolder(path.join(tempDir(), 'nope')).tracks, []);
});
