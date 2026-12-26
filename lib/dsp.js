/*
 * dsp.js — the measurements LEVER_TAG makes on its own, offline and free:
 * tempo, key, loudness (LUFS), true peak and an energy estimate.
 *
 * Plain JavaScript with no dependencies. The same file runs in Node (tests)
 * and in a Web Worker inside the app (loaded with importScripts).
 *
 * Input everywhere is Float32Array samples in the range -1..1.
 */
(function (root, factory) {
  if (typeof module === 'object' && module.exports) module.exports = factory();
  else root.LeverDsp = factory();
})(typeof self !== 'undefined' ? self : this, function () {
  'use strict';

  const KEY_ROOTS = ['C', 'C#', 'D', 'D#', 'E', 'F', 'F#', 'G', 'G#', 'A', 'A#', 'B'];

  /* ---------- FFT (radix-2, in place) ---------- */

  const fftTables = new Map();
  function fftTable(n) {
    let t = fftTables.get(n);
    if (!t) {
      const cos = new Float32Array(n / 2), sin = new Float32Array(n / 2), rev = new Uint32Array(n);
      for (let i = 0; i < n / 2; i++) { cos[i] = Math.cos(2 * Math.PI * i / n); sin[i] = Math.sin(2 * Math.PI * i / n); }
      const bits = Math.log2(n);
      for (let i = 0; i < n; i++) {
        let r = 0;
        for (let b = 0; b < bits; b++) if (i & (1 << b)) r |= 1 << (bits - 1 - b);
        rev[i] = r;
      }
      t = { cos, sin, rev };
      fftTables.set(n, t);
    }
    return t;
  }

  function fft(re, im) {
    const n = re.length;
    const { cos, sin, rev } = fftTable(n);
    for (let i = 0; i < n; i++) {
      const j = rev[i];
      if (j > i) { let t = re[i]; re[i] = re[j]; re[j] = t; t = im[i]; im[i] = im[j]; im[j] = t; }
    }
    for (let size = 2; size <= n; size <<= 1) {
      const half = size >> 1, step = n / size;
      for (let start = 0; start < n; start += size) {
        for (let k = 0, ti = 0; k < half; k++, ti += step) {
          const a = start + k, b = a + half;
          const wr = cos[ti], wi = -sin[ti];
          const xr = re[b] * wr - im[b] * wi, xi = re[b] * wi + im[b] * wr;
          re[b] = re[a] - xr; im[b] = im[a] - xi;
          re[a] += xr; im[a] += xi;
        }
      }
    }
  }

  function hann(n) {
    const w = new Float32Array(n);
    for (let i = 0; i < n; i++) w[i] = 0.5 - 0.5 * Math.cos(2 * Math.PI * i / n);
    return w;
  }

  /* ---------- tempo ----------
   * Spectral-flux onset envelope → autocorrelation with harmonic
   * reinforcement and a log-normal tempo prior. The half/double-time
   * alternate is always reported, because picking the wrong "octave" is the
   * most common mistake in tempo detection. */

  const BPM_FRAME = 1024, BPM_HOP = 512, BPM_MIN = 50, BPM_MAX = 210, BPM_MAX_SECONDS = 180;
  const round2 = (v) => Math.round(v * 100) / 100;
  const round3 = (v) => Math.round(v * 1000) / 1000;

  function onsetEnvelope(audio) {
    const win = hann(BPM_FRAME);
    const nFrames = Math.floor((audio.length - BPM_FRAME) / BPM_HOP) + 1;
    const prev = new Float32Array(BPM_FRAME / 2);
    const env = new Float32Array(nFrames);
    const re = new Float32Array(BPM_FRAME), im = new Float32Array(BPM_FRAME);
    for (let f = 0; f < nFrames; f++) {
      const start = f * BPM_HOP;
      for (let i = 0; i < BPM_FRAME; i++) { re[i] = audio[start + i] * win[i]; im[i] = 0; }
      fft(re, im);
      let flux = 0;
      for (let i = 0; i < BPM_FRAME / 2; i++) {
        const mag = Math.log(1 + Math.hypot(re[i], im[i]));
        const d = mag - prev[i];
        if (d > 0) flux += d;
        prev[i] = mag;
      }
      env[f] = flux;
    }
    const smoothed = Float32Array.from(env);
    for (let i = 1; i < env.length - 1; i++) smoothed[i] = 0.25 * env[i - 1] + 0.5 * env[i] + 0.25 * env[i + 1];
    return smoothed;
  }

  function autocorrelate(x, maxLag) {
    maxLag = Math.min(maxLag, Math.max(0, x.length - 1));
    let energy = 0;
    for (let i = 0; i < x.length; i++) energy += x[i] * x[i];
    const norm = energy > 0 ? energy : 1;
    const ac = new Float64Array(maxLag + 1);
    for (let lag = 0; lag <= maxLag; lag++) {
      let acc = 0;
      for (let i = 0; i < x.length - lag; i++) acc += x[i] * x[i + lag];
      ac[lag] = Math.max(0, acc / norm);
    }
    return ac;
  }

  function interp(ac, lag) {
    if (lag < 0) return 0;
    const idx = Math.floor(lag);
    if (idx + 1 >= ac.length) return 0;
    const frac = lag - idx;
    return ac[idx] * (1 - frac) + ac[idx + 1] * frac;
  }

  /* Log-normal tempo prior centred near 115 BPM. */
  function tempoPrior(bpm) {
    const x = Math.log(bpm / 115);
    return Math.exp(-0.5 * Math.pow(x / 0.5, 2));
  }

  function detectBpm(mono, rate) {
    const none = { bpm: 0, bpmAlt: 0, confidence: 0 };
    const audio = mono.subarray(0, Math.min(mono.length, Math.floor(BPM_MAX_SECONDS * rate)));
    if (audio.length < BPM_FRAME * 8) return none;

    const env = onsetEnvelope(audio);
    const fps = rate / BPM_HOP;
    let mean = 0;
    for (let i = 0; i < env.length; i++) mean += env[i];
    mean /= env.length;
    for (let i = 0; i < env.length; i++) env[i] -= mean;

    const maxLag = Math.ceil(60 / BPM_MIN * fps);
    const ac = autocorrelate(env, maxLag * 4 + 4);

    let best = [0, 0], second = [0, 0]; // [bpm, score]
    for (let cand = BPM_MIN; cand <= BPM_MAX; cand += 0.25) {
      const lag = 60 / cand * fps;
      // A true beat period also shows peaks at 2× and 4× its lag.
      const score = (interp(ac, lag) + 0.5 * interp(ac, lag * 2) + 0.25 * interp(ac, lag * 4)) * tempoPrior(cand);
      const distinct = Math.abs(best[0] / cand - 1) > 0.05;
      if (score > best[1]) {
        if (distinct) second = best;
        best = [cand, score];
      } else if (score > second[1] && distinct) {
        second = [cand, score];
      }
    }
    if (best[1] <= 0) return none;

    const half = best[0] / 2, double = best[0] * 2;
    let alt = best[0];
    if (half >= BPM_MIN && double <= BPM_MAX) alt = interp(ac, 60 / half * fps) >= interp(ac, 60 / double * fps) ? half : double;
    else if (half >= BPM_MIN) alt = half;
    else if (double <= BPM_MAX) alt = double;

    const confidence = second[1] > 0 ? Math.sqrt(Math.min(1, Math.max(0, (best[1] - second[1]) / best[1]))) : 0.5;
    return { bpm: round2(best[0]), bpmAlt: round2(alt), confidence: round3(confidence) };
  }

  /* ---------- key ----------
   * Average chroma → correlation against the 24 Krumhansl-Kessler profiles. */

  const KEY_FRAME = 8192, KEY_HOP = 4096, KEY_FMIN = 55, KEY_FMAX = 5000, KEY_MAX_SECONDS = 240;
  const MAJOR_PROFILE = [6.35, 2.23, 3.48, 2.33, 4.38, 4.09, 2.52, 5.19, 2.39, 3.66, 2.29, 2.88];
  const MINOR_PROFILE = [6.33, 2.68, 3.52, 5.38, 2.60, 3.53, 2.54, 4.75, 3.98, 2.69, 3.34, 3.17];

  function meanChroma(audio, rate) {
    const win = hann(KEY_FRAME);
    const binHz = rate / KEY_FRAME;
    const half = KEY_FRAME / 2;
    // Which pitch class each FFT bin feeds, and how strongly. High
    // frequencies are attenuated: harmonics blur pitch-class evidence.
    const binPc = new Int8Array(half).fill(-1);
    const binWeight = new Float64Array(half);
    for (let i = 1; i < half; i++) {
      const freq = i * binHz;
      if (freq < KEY_FMIN || freq > KEY_FMAX) continue;
      const midi = 69 + 12 * Math.log2(freq / 440);
      binPc[i] = ((Math.round(midi) % 12) + 12) % 12;
      binWeight[i] = 1 / (1 + freq / 1760);
    }
    const chroma = new Float64Array(12);
    const re = new Float32Array(KEY_FRAME), im = new Float32Array(KEY_FRAME);
    const nFrames = Math.floor((audio.length - KEY_FRAME) / KEY_HOP) + 1;
    for (let f = 0; f < nFrames; f++) {
      const start = f * KEY_HOP;
      for (let i = 0; i < KEY_FRAME; i++) { re[i] = audio[start + i] * win[i]; im[i] = 0; }
      fft(re, im);
      for (let i = 1; i < half; i++) {
        if (binPc[i] < 0) continue;
        chroma[binPc[i]] += Math.hypot(re[i], im[i]) * binWeight[i];
      }
    }
    let sum = 0;
    for (let i = 0; i < 12; i++) sum += chroma[i];
    if (sum > 0) for (let i = 0; i < 12; i++) chroma[i] /= sum;
    return chroma;
  }

  function correlation(a, b) {
    let ma = 0, mb = 0;
    for (let i = 0; i < 12; i++) { ma += a[i]; mb += b[i]; }
    ma /= 12; mb /= 12;
    let num = 0, da = 0, db = 0;
    for (let i = 0; i < 12; i++) {
      const xa = a[i] - ma, xb = b[i] - mb;
      num += xa * xb; da += xa * xa; db += xb * xb;
    }
    return da <= 0 || db <= 0 ? 0 : num / Math.sqrt(da * db);
  }

  function detectKey(mono, rate) {
    const audio = mono.subarray(0, Math.min(mono.length, Math.floor(KEY_MAX_SECONDS * rate)));
    if (audio.length < KEY_FRAME) return { root: 'C', mode: 'major', confidence: 0 };
    const chroma = meanChroma(audio, rate);
    const scores = [];
    for (let root = 0; root < 12; root++) {
      const rot = (profile) => profile.map((_, i) => profile[(i + 12 - root) % 12]);
      scores.push({ root, mode: 'major', score: correlation(chroma, rot(MAJOR_PROFILE)) });
      scores.push({ root, mode: 'minor', score: correlation(chroma, rot(MINOR_PROFILE)) });
    }
    scores.sort((a, b) => b.score - a.score);
    const best = scores[0];
    // Confidence: the winner's margin over the runner-up, scaled by how well
    // it correlates at all (flat chroma means low everything).
    const margin = Math.max(0, best.score - scores[1].score);
    const confidence = Math.min(1, Math.max(0, margin * 8 + best.score * 0.3));
    return { root: KEY_ROOTS[best.root], mode: best.mode, confidence: round3(confidence) };
  }

  /* Camelot wheel code: minor = A, major = B; 8A = A minor, 8B = C major. */
  function camelot(root, mode) {
    const idx = KEY_ROOTS.indexOf(root);
    if (idx < 0) return '';
    const mod = (v) => ((v % 12) + 12) % 12;
    let code = mode === 'minor' ? mod(mod(idx - 9) * 7) + 8 : mod(idx * 7) + 8;
    code = ((code - 1) % 12) + 1;
    return code + (mode === 'minor' ? 'A' : 'B');
  }

  /* ---------- loudness (ITU-R BS.1770 / EBU R128 integrated) ----------
   * K-weighting, 400 ms blocks with 75% overlap, absolute gate at −70 LUFS
   * and relative gate 10 LU under the ungated level. */

  function kWeightingCoefficients(rate) {
    // The two BS.1770 filter stages, recomputed for this sample rate.
    let f0 = 1681.974450955533, Q = 0.7071752369554196;
    const G = 3.999843853973347;
    let K = Math.tan(Math.PI * f0 / rate);
    const Vh = Math.pow(10, G / 20), Vb = Math.pow(Vh, 0.4996667741545416);
    let a0 = 1 + K / Q + K * K;
    const shelf = {
      b0: (Vh + Vb * K / Q + K * K) / a0, b1: 2 * (K * K - Vh) / a0, b2: (Vh - Vb * K / Q + K * K) / a0,
      a1: 2 * (K * K - 1) / a0, a2: (1 - K / Q + K * K) / a0
    };
    f0 = 38.13547087602444; Q = 0.5003270373238773;
    K = Math.tan(Math.PI * f0 / rate);
    a0 = 1 + K / Q + K * K;
    const highpass = { b0: 1, b1: -2, b2: 1, a1: 2 * (K * K - 1) / a0, a2: (1 - K / Q + K * K) / a0 };
    return [shelf, highpass];
  }

  function integratedLoudness(channels, rate) {
    if (!channels.length || !channels[0].length || !rate) return null;
    const seg = Math.round(rate * 0.1); // 100 ms; a block is four of these
    const nSeg = Math.floor(channels[0].length / seg);
    if (nSeg < 4) return null;
    const segEnergy = new Float64Array(nSeg);
    const stages = kWeightingCoefficients(rate);
    for (const ch of channels) {
      const s1 = stages[0], s2 = stages[1];
      let x1 = 0, x2 = 0, y1 = 0, y2 = 0, u1 = 0, u2 = 0, v1 = 0, v2 = 0;
      for (let s = 0; s < nSeg; s++) {
        let acc = 0;
        const end = (s + 1) * seg;
        for (let i = s * seg; i < end; i++) {
          const x = ch[i];
          const y = s1.b0 * x + s1.b1 * x1 + s1.b2 * x2 - s1.a1 * y1 - s1.a2 * y2;
          x2 = x1; x1 = x; y2 = y1; y1 = y;
          const v = s2.b0 * y + s2.b1 * u1 + s2.b2 * u2 - s2.a1 * v1 - s2.a2 * v2;
          u2 = u1; u1 = y; v2 = v1; v1 = v;
          acc += v * v;
        }
        segEnergy[s] += acc;
      }
    }
    const blocks = [];
    for (let j = 0; j + 4 <= nSeg; j++) {
      blocks.push((segEnergy[j] + segEnergy[j + 1] + segEnergy[j + 2] + segEnergy[j + 3]) / (4 * seg));
    }
    const lufs = (z) => -0.691 + 10 * Math.log10(z);
    const meanOf = (list) => list.reduce((a, b) => a + b, 0) / list.length;
    const audible = blocks.filter(z => z > 0 && lufs(z) > -70);
    if (!audible.length) return null;
    const threshold = lufs(meanOf(audible)) - 10;
    const gated = audible.filter(z => lufs(z) > threshold);
    if (!gated.length) return null;
    return Math.round(lufs(meanOf(gated)) * 10) / 10;
  }

  /* ---------- true peak ----------
   * The waveform between samples can rise above the samples themselves, so
   * the signal is oversampled 4× (polyphase windowed-sinc) and the highest
   * point found, per BS.1770. */

  const PHASES = 4, TAPS = 12;
  const PHASE_TAPS = (function () {
    const N = PHASES * TAPS, c = (N - 1) / 2;
    const h = new Float64Array(N);
    for (let k = 0; k < N; k++) {
      const x = (k - c) / PHASES;
      const sinc = x === 0 ? 1 : Math.sin(Math.PI * x) / (Math.PI * x);
      const w = 0.42 - 0.5 * Math.cos((2 * Math.PI * k) / (N - 1)) + 0.08 * Math.cos((4 * Math.PI * k) / (N - 1));
      h[k] = sinc * w;
    }
    const phases = [];
    for (let p = 0; p < PHASES; p++) {
      const taps = new Float64Array(TAPS);
      let sum = 0;
      for (let m = 0; m < TAPS; m++) { taps[m] = h[m * PHASES + p]; sum += taps[m]; }
      for (let m = 0; m < TAPS; m++) taps[m] /= sum;
      phases.push(taps);
    }
    return phases;
  })();

  function truePeakOfChannel(ch) {
    let peak = 0;
    const n = ch.length;
    for (let i = 0; i < n; i++) {
      const a = Math.abs(ch[i]);
      if (a > peak) peak = a;
    }
    const halfTaps = TAPS >> 1;
    for (let p = 1; p < PHASES; p++) {
      const taps = PHASE_TAPS[p];
      for (let i = 0; i < n; i++) {
        let acc = 0;
        for (let m = 0; m < TAPS; m++) {
          const idx = i - m + halfTaps;
          if (idx >= 0 && idx < n) acc += taps[m] * ch[idx];
        }
        const a = Math.abs(acc);
        if (a > peak) peak = a;
      }
    }
    return peak;
  }

  function truePeakDb(channels) {
    let peak = 0;
    for (const ch of channels) peak = Math.max(peak, truePeakOfChannel(ch));
    return peak > 0 ? Math.round(20 * Math.log10(peak) * 10) / 10 : null;
  }

  /* ---------- energy estimate (0–1) ----------
   * Mean level of the loudest quarter of the track. Used only to
   * cross-check the AI's "energy level" judgment. */
  function energyProxy(mono) {
    if (!mono.length) return 0;
    const WIN = 4096;
    const rms = [];
    for (let start = 0; start < mono.length; start += WIN) {
      const end = Math.min(mono.length, start + WIN);
      let sq = 0;
      for (let i = start; i < end; i++) sq += mono[i] * mono[i];
      rms.push(Math.sqrt(sq / (end - start)));
    }
    rms.sort((a, b) => b - a);
    const top = rms.slice(0, Math.max(1, Math.floor(rms.length / 4)));
    const mean = top.reduce((a, b) => a + b, 0) / top.length;
    if (mean <= 0) return 0;
    const db = 20 * Math.log10(mean);               // typically −40..−6 dBFS
    return round3(Math.min(1, Math.max(0, (db + 40) / 34)));
  }

  function mixToMono(channels) {
    if (channels.length === 1) return channels[0];
    const n = channels[0].length;
    const mono = new Float32Array(n);
    for (const ch of channels) for (let i = 0; i < n; i++) mono[i] += ch[i];
    for (let i = 0; i < n; i++) mono[i] /= channels.length;
    return mono;
  }

  /* Everything at once. `channels` is an array of Float32Array at `rate`. */
  function analyze(channels, rate) {
    const mono = mixToMono(channels);
    const bpm = detectBpm(mono, rate);
    const key = detectKey(mono, rate);
    return {
      duration: Math.round(mono.length / rate * 10) / 10,
      bpm: bpm.bpm, bpmAlt: bpm.bpmAlt, bpmConfidence: bpm.confidence,
      keyRoot: key.root, keyMode: key.mode, keyConfidence: key.confidence,
      lufs: integratedLoudness(channels, rate),
      truePeak: truePeakDb(channels),
      energyProxy: energyProxy(mono)
    };
  }

  /* Playback gain that brings a track to `targetLufs` without ever pushing
     its true peak above `ceilingDb`. One static gain: no limiting, no
     compression. Unknown loudness plays untouched. */
  function matchGain(lufs, truePeak, targetLufs, ceilingDb) {
    if (lufs === null || lufs === undefined || !isFinite(lufs)) return 1;
    let gainDb = targetLufs - lufs;
    if (truePeak !== null && truePeak !== undefined && isFinite(truePeak)) gainDb = Math.min(gainDb, ceilingDb - truePeak);
    else gainDb = Math.min(gainDb, 0); // no peak known: only ever turn down
    return Math.pow(10, gainDb / 20);
  }

  return {
    KEY_ROOTS, fft, detectBpm, detectKey, camelot, integratedLoudness,
    truePeakOfChannel, truePeakDb, energyProxy, mixToMono, analyze, matchGain
  };
});
