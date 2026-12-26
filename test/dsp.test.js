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

test('loudness: the reference tone of EBU Tech 3341 reads -23.0 LUFS', () => {
  // 1 kHz stereo sine at -23 dBFS peak must read -23.0 LUFS (±0.1).
  const tone = sine(1000, 20, 48000, Math.pow(10, -23 / 20));
  const lufs = dsp.integratedLoudness([tone, Float32Array.from(tone)], 48000);
  assert.ok(Math.abs(lufs + 23) <= 0.1, 'got ' + lufs);
  const at441 = sine(1000, 20, RATE, Math.pow(10, -23 / 20));
  assert.ok(Math.abs(dsp.integratedLoudness([at441, Float32Array.from(at441)], RATE) + 23) <= 0.1);
});

test('loudness: silence is ignored by the gate, and pure silence has no reading', () => {
  const tone = sine(1000, 10, RATE, 0.1);
  const padded = new Float32Array(RATE * 30);
  padded.set(tone, RATE * 10);
  const a = dsp.integratedLoudness([tone], RATE), b = dsp.integratedLoudness([padded], RATE);
  assert.ok(Math.abs(a - b) <= 0.2, a + ' vs ' + b);
  assert.strictEqual(dsp.integratedLoudness([new Float32Array(RATE * 3)], RATE), null);
});

test('true peak: finds the peak between samples', () => {
  // A sine at a quarter of the sample rate, phased so that every sample
  // lands at 0.707 of the real peak.
  const n = 4000, ch = new Float32Array(n);
  for (let i = 0; i < n; i++) ch[i] = Math.sin(2 * Math.PI * i / 4 + Math.PI / 4);
  let samplePeak = 0;
  ch.forEach(v => { samplePeak = Math.max(samplePeak, Math.abs(v)); });
  assert.ok(samplePeak < 0.71);
  const tp = dsp.truePeakOfChannel(ch);
  assert.ok(tp > 0.97 && tp < 1.03, 'got ' + tp);
});

test('playback gain: matches loudness but never past the peak ceiling', () => {
  const db = (g) => 20 * Math.log10(g);
  assert.ok(Math.abs(db(dsp.matchGain(-11, -0.2, -16, -1)) + 5) < 1e-9, 'loud track is turned down to target');
  assert.ok(Math.abs(db(dsp.matchGain(-24, -9, -16, -1)) - 8) < 1e-9, 'quiet track with headroom is raised to target');
  assert.ok(Math.abs(db(dsp.matchGain(-24, -3, -16, -1)) - 2) < 1e-9, 'a boost stops at the ceiling');
  assert.strictEqual(dsp.matchGain(null, null, -16, -1), 1, 'unknown loudness plays untouched');
  assert.strictEqual(dsp.matchGain(-24, null, -16, -1), 1, 'no boost without a known peak');
});

test('analyze returns every field for a stereo signal', () => {
  const tone = sine(440, 12, RATE, 0.25);
  const r = dsp.analyze([tone, Float32Array.from(tone)], RATE);
  assert.strictEqual(r.duration, 12);
  assert.ok(Math.abs(r.truePeak - 20 * Math.log10(0.25)) < 0.2);
  assert.ok(r.lufs < -10 && r.lufs > -20);
  assert.ok(r.energyProxy > 0 && r.energyProxy <= 1);
  assert.strictEqual(r.keyRoot, 'A');
});
