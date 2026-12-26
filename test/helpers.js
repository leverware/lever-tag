/* Shared helpers for the tests: tiny WAV/AIFF writers and a temp folder. */
const fs = require('fs');
const os = require('os');
const path = require('path');

function tempDir() { return fs.mkdtempSync(path.join(os.tmpdir(), 'lever-tag-test-')); }

/* 16-bit PCM WAV from an array of channel arrays (values -1..1). */
function wavBytes(channels, rate) {
  const n = channels[0].length, c = channels.length;
  const buf = Buffer.alloc(44 + n * c * 2);
  buf.write('RIFF', 0); buf.writeUInt32LE(36 + n * c * 2, 4); buf.write('WAVEfmt ', 8);
  buf.writeUInt32LE(16, 16); buf.writeUInt16LE(1, 20); buf.writeUInt16LE(c, 22);
  buf.writeUInt32LE(rate, 24); buf.writeUInt32LE(rate * c * 2, 28); buf.writeUInt16LE(c * 2, 32); buf.writeUInt16LE(16, 34);
  buf.write('data', 36); buf.writeUInt32LE(n * c * 2, 40);
  for (let i = 0; i < n; i++) for (let ch = 0; ch < c; ch++) buf.writeInt16LE(Math.round(channels[ch][i] * 32767), 44 + (i * c + ch) * 2);
  return buf;
}

/* The same samples in a big-endian AIFF container. */
function aiffBytes(channels, rate) {
  const n = channels[0].length, c = channels.length;
  const data = Buffer.alloc(n * c * 2);
  for (let i = 0; i < n; i++) for (let ch = 0; ch < c; ch++) data.writeInt16BE(Math.round(channels[ch][i] * 32767), (i * c + ch) * 2);
  const comm = Buffer.alloc(26);
  comm.write('COMM', 0); comm.writeUInt32BE(18, 4); comm.writeUInt16BE(c, 8); comm.writeUInt32BE(n, 10); comm.writeUInt16BE(16, 14);
  const e = Math.floor(Math.log2(rate)), mant = rate * Math.pow(2, 63 - e);
  comm.writeUInt16BE(16383 + e, 16); comm.writeUInt32BE(Math.floor(mant / 4294967296), 18); comm.writeUInt32BE(mant % 4294967296, 22);
  const ssnd = Buffer.alloc(16);
  ssnd.write('SSND', 0); ssnd.writeUInt32BE(8 + data.length, 4);
  const head = Buffer.alloc(12);
  head.write('FORM', 0); head.writeUInt32BE(4 + comm.length + ssnd.length + data.length, 4); head.write('AIFF', 8);
  return Buffer.concat([head, comm, ssnd, data]);
}

function sine(freq, seconds, rate, amp) {
  const out = new Float32Array(Math.round(seconds * rate));
  for (let i = 0; i < out.length; i++) out[i] = amp * Math.sin(2 * Math.PI * freq * i / rate);
  return out;
}

module.exports = { tempDir, wavBytes, aiffBytes, sine };
