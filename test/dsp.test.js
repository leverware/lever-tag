const test = require('node:test');
const assert = require('node:assert');
const dsp = require('../lib/dsp');
const { sine } = require('./helpers');

const RATE = 44100;

test('FFT finds a sine in the right bin', () => {
  const n = 1024, re = new Float32Array(n), im = new Float32Array(n);
  for (let i = 0; i < n; i++) re[i] = Math.cos(2 * Math.PI * 37 * i / n);
  dsp.fft(re, im);
  let best = 0;
  for (let i = 1; i < n / 2; i++) if (Math.hypot(re[i], im[i]) > Math.hypot(re[best], im[best])) best = i;
  assert.strictEqual(best, 37);
  assert.ok(Math.abs(Math.hypot(re[37], im[37]) - n / 2) < 1);
});

test('tempo: a 120 BPM click track reads as 120 with 60 as the alternate', () => {
  const audio = new Float32Array(RATE * 30);
  const period = RATE * 60 / 120;
  for (let beat = 0; beat * period < audio.length - 400; beat++) {
    const start = Math.round(beat * period);
    for (let i = 0; i < 400; i++) audio[start + i] = Math.sin(2 * Math.PI * 1000 * i / RATE) * Math.exp(-i / 80);
  }
  const r = dsp.detectBpm(audio, RATE);
  assert.ok(Math.abs(r.bpm - 120) <= 0.5, 'got ' + r.bpm);
  assert.ok(Math.abs(r.bpmAlt - 60) <= 0.5, 'alt ' + r.bpmAlt);
});

test('tempo: silence and very short audio give no reading', () => {
  assert.strictEqual(dsp.detectBpm(new Float32Array(RATE * 5), RATE).bpm, 0);
  assert.strictEqual(dsp.detectBpm(new Float32Array(100), RATE).bpm, 0);
});

function scale(rootHz, steps, triad) {
  // The tonic triad, the scale, then the triad again: each note for 0.5 s.
  const out = [];
  [...triad, ...steps, ...triad].forEach((semi) => {
    const tone = sine(rootHz * Math.pow(2, semi / 12), 0.5, RATE, 0.3);
    out.push(tone);
  });
  const all = new Float32Array(out.reduce((a, b) => a + b.length, 0));
  let off = 0;
  out.forEach(t => { all.set(t, off); off += t.length; });
  return all;
}

test('key: scales are recognised, and the Camelot code follows', () => {
  const cMajor = dsp.detectKey(scale(261.63, [0, 2, 4, 5, 7, 9, 11, 12], [0, 4, 7]), RATE);
  assert.deepStrictEqual([cMajor.root, cMajor.mode], ['C', 'major']);
  const aMinor = dsp.detectKey(scale(220, [0, 2, 3, 5, 7, 8, 10, 12], [0, 3, 7]), RATE);
  assert.deepStrictEqual([aMinor.root, aMinor.mode], ['A', 'minor']);
  assert.strictEqual(dsp.camelot('C', 'major'), '8B');
  assert.strictEqual(dsp.camelot('A', 'minor'), '8A');
  assert.strictEqual(dsp.camelot('F#', 'minor'), '11A');
  assert.strictEqual(dsp.camelot('G', 'major'), '9B');
});

test('analyze returns every field for a stereo signal', () => {
  const tone = sine(440, 12, RATE, 0.25);
  const r = dsp.analyze([tone, Float32Array.from(tone)], RATE);
  assert.strictEqual(r.duration, 12);
  assert.ok(r.energyProxy > 0 && r.energyProxy <= 1);
  assert.strictEqual(r.keyRoot, 'A');
});
