/*
 * audioconv.js — in-memory AIFF/AIFF-C → WAV conversion.
 *
 * Chromium (the app's audio engine) cannot decode AIFF, so the PCM samples
 * are repacked into a WAV container at playback and analysis time. Pure
 * buffer work: the source file is only READ; nothing on disk is modified.
 *
 * Supports AIFF (big-endian PCM 8/16/24/32-bit) and AIFF-C with 'NONE'
 * (BE PCM) or 'sowt' (LE PCM, common on Macs) compression.
 */

/* 80-bit IEEE 754 extended float (used for sampleRate in AIFF COMM). */
function readExtended80(buf, off) {
  const expon = buf.readUInt16BE(off) & 0x7fff;
  const hiMant = buf.readUInt32BE(off + 2);
  const loMant = buf.readUInt32BE(off + 6);
  if (expon === 0 && hiMant === 0 && loMant === 0) return 0;
  const mant = hiMant * 4294967296 + loMant;
  return mant * Math.pow(2, expon - 16383 - 63);
}

function aiffToWav(buf) {
  if (buf.length < 12 || buf.toString('ascii', 0, 4) !== 'FORM') throw new Error('Not an AIFF file');
  const formType = buf.toString('ascii', 8, 12);
  if (formType !== 'AIFF' && formType !== 'AIFC') throw new Error('Not an AIFF file');

  let off = 12;
  let comm = null;
  let ssnd = null;
  while (off + 8 <= buf.length) {
    const id = buf.toString('ascii', off, off + 4);
    const size = buf.readUInt32BE(off + 4);
    const body = off + 8;
    if (id === 'COMM') {
      const numChannels = buf.readUInt16BE(body);
      const sampleSize = buf.readUInt16BE(body + 6);
      const sampleRate = Math.round(readExtended80(buf, body + 8));
      let compression = 'NONE';
      if (formType === 'AIFC' && size >= 22) compression = buf.toString('ascii', body + 18, body + 22);
      comm = { numChannels, sampleSize, sampleRate, compression };
    } else if (id === 'SSND') {
      const dataOffset = buf.readUInt32BE(body);
      ssnd = { start: body + 8 + dataOffset, size: size - 8 - dataOffset };
    }
    off = body + size + (size % 2); // chunks are word-aligned
  }
  if (!comm) throw new Error('AIFF missing COMM chunk');
  if (!ssnd) throw new Error('AIFF missing sound data');
  const comp = comm.compression.toLowerCase().trim();
  if (comp !== 'none' && comp !== 'sowt') throw new Error('Compressed AIFF (' + comm.compression + ') not supported');

  const bytesPerSample = Math.ceil(comm.sampleSize / 8);
  const dataLen = Math.min(ssnd.size, buf.length - ssnd.start);
  const src = buf.subarray(ssnd.start, ssnd.start + dataLen);

  // Repack samples little-endian (WAV). 8-bit: AIFF is signed, WAV unsigned.
  let out;
  if (bytesPerSample === 1) {
    out = Buffer.alloc(src.length);
    for (let i = 0; i < src.length; i++) out[i] = (src[i] + 128) & 0xff;
  } else if (comp === 'sowt') {
    out = Buffer.from(src); // already little-endian
  } else {
    out = Buffer.alloc(src.length);
    const n = Math.floor(src.length / bytesPerSample);
    for (let i = 0; i < n; i++) {
      const base = i * bytesPerSample;
      for (let b = 0; b < bytesPerSample; b++) out[base + b] = src[base + bytesPerSample - 1 - b];
    }
  }

  // WAV (RIFF) header, PCM format
  const blockAlign = comm.numChannels * bytesPerSample;
  const header = Buffer.alloc(44);
  header.write('RIFF', 0, 'ascii');
  header.writeUInt32LE(36 + out.length, 4);
  header.write('WAVE', 8, 'ascii');
  header.write('fmt ', 12, 'ascii');
  header.writeUInt32LE(16, 16);
  header.writeUInt16LE(1, 20); // PCM
  header.writeUInt16LE(comm.numChannels, 22);
  header.writeUInt32LE(comm.sampleRate, 24);
  header.writeUInt32LE(comm.sampleRate * blockAlign, 28);
  header.writeUInt16LE(blockAlign, 32);
  header.writeUInt16LE(bytesPerSample * 8, 34);
  header.write('data', 36, 'ascii');
  header.writeUInt32LE(out.length, 40);
  return Buffer.concat([header, out]);
}

module.exports = { aiffToWav };
