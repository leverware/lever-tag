/*
 * files.js — find the audio files in what the user picked or dropped.
 *
 * SAFETY: this module uses ONLY fs.readdirSync and fs.statSync. It never
 * opens, writes, renames, moves, copies or deletes anything.
 *
 * A folder gives every audio file inside it, however deep (to a limit).
 * Nothing is left out here. What to leave out (stems, premasters, or
 * whatever the user calls them) is the user's choice, made by word: see
 * leftOutBy().
 */
const fs = require('fs');
const path = require('path');

const AUDIO_EXTS = new Set(['.wav', '.aif', '.aiff', '.mp3', '.m4a', '.flac', '.ogg']);
const MAX_DEPTH = 8;

const isAudio = (name) => AUDIO_EXTS.has(path.extname(name).toLowerCase());
const isHidden = (name) => name.startsWith('.') || name.startsWith('_');
const BPM_RE = /(\d{2,3})\s*bpm|bpm\s*(\d{2,3})/i;
const BPM_SHORT_RE = /(?:^|[\s_()[\-])(\d{2,3})\s?b(?=$|[\s_.)\]-])/i; // "80b" shorthand

/* A tempo written in a name: "120bpm", "BPM 98" or "80b". */
function extractBpm(text) {
  const m = BPM_RE.exec(text);
  if (m) {
    const n = Number(m[1] || m[2]);
    if (n >= 40 && n <= 250) return n;
  }
  const s = BPM_SHORT_RE.exec(text);
  if (s) {
    const n = Number(s[1]);
    if (n >= 40 && n <= 250) return n;
  }
  return null;
}

/* The file name without its extension: what the track is called here. */
function titleOf(file) {
  const base = path.basename(file);
  return base.slice(0, base.length - path.extname(base).length);
}

/*
 * paths: files and folders, as picked or dropped.
 * Returns { files: [{ path, rel }], other: n, folders: n }
 *   rel:     the part of the path the user's words are matched against:
 *            for a file found in a picked folder, its path inside that
 *            folder; for a file picked by itself, its name
 *   other:   picked files that are not audio
 *   folders: how many of the picked things were folders
 */
function collectAudio(paths) {
  const found = new Map();
  let other = 0, folders = 0;

  const walk = (root, dir, depth) => {
    if (depth > MAX_DEPTH) return;
    let entries = [];
    try { entries = fs.readdirSync(dir, { withFileTypes: true }); } catch (e) { return; }
    for (const e of entries) {
      if (isHidden(e.name)) continue;
      const full = path.join(dir, e.name);
      if (e.isDirectory()) walk(root, full, depth + 1);
      else if (e.isFile() && isAudio(e.name) && !found.has(full)) found.set(full, path.relative(root, full));
    }
  };

  for (const p of paths) {
    let st;
    try { st = fs.statSync(p); } catch (e) { continue; }
    if (st.isDirectory()) { folders++; walk(p, p, 0); }
    else if (st.isFile() && isAudio(p)) { if (!found.has(p)) found.set(p, path.basename(p)); }
    else if (st.isFile()) other++;
  }
  const files = [...found].map(([p, rel]) => ({ path: p, rel })).sort((a, b) => a.path.localeCompare(b.path));
  return { files, other, folders };
}

/* The user's words, from one line of text with commas between them. */
function parseWords(text) {
  const out = [];
  String(text || '').split(',').forEach(w => {
    w = w.trim().toLowerCase();
    if (w && !out.includes(w)) out.push(w);
  });
  return out.slice(0, 20);
}

/*
 * Does a file's name or folder carry one of the user's words?
 * A word counts where it starts a word in the name, in any case:
 *   "stem" matches "Stems/Kick.wav" and "Song_stem bass.wav"
 *   "pm"   matches "Song PM.wav" and "Song-pm2.wav", but not "Song 120bpm.wav"
 * The extension is not looked at, so "pm" never matches ".mp3"-like endings.
 */
function leftOutBy(rel, words) {
  const text = rel.slice(0, rel.length - path.extname(rel).length).toLowerCase();
  for (const w of words) {
    let from = 0;
    for (;;) {
      const at = text.indexOf(w, from);
      if (at < 0) break;
      if (at === 0 || !/[\p{L}\p{N}]/u.test(text[at - 1])) return w;
      from = at + 1;
    }
  }
  return null;
}

module.exports = { collectAudio, parseWords, leftOutBy, extractBpm, titleOf, isAudio, AUDIO_EXTS };
