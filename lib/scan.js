/*
 * scan.js — read-only folder scanner.
 *
 * SAFETY: this module uses ONLY fs.readdirSync and fs.statSync.
 * It never opens, writes, renames, moves, copies or deletes anything.
 * It looks at file and folder NAMES and returns detected track info.
 *
 * Detection rules:
 *  - Stems live in folders whose name contains "stem". A generic folder
 *    ("Stems") takes its track name from the parent folder.
 *  - Premasters contain "premaster" / "pre-master" or a separate "PM" token.
 *  - Masters are files named like the track, or track name + "Master".
 *  - Tempo appears as e.g. "120bpm" / "120 BPM" / "120b" in stem folder
 *    names, stem file names, or the track file name.
 */
const fs = require('fs');
const path = require('path');

const AUDIO_EXTS = new Set(['.wav', '.aif', '.aiff', '.mp3', '.m4a', '.flac', '.ogg']);
const MAX_DEPTH = 6;

const isAudio = (name) => AUDIO_EXTS.has(path.extname(name).toLowerCase());
const isHidden = (name) => name.startsWith('.') || name.startsWith('_');

/* "pm" marks a premaster whenever it is not buried inside a longer word
   (so "Amber PM", "AmberPM", "pm-mix" match; "shipment" does not). */
const PREMASTER_RE = /pre[\s_-]?master|(^|[^a-z])pm|pm([^a-z]|$)/i;
const MASTER_RE = /(^|[\s_\-.()[\]])master(ed)?([\s_\-.()[\]]|$)/i;
const STEM_DIR_RE = /stem/i;
const BPM_RE = /(\d{2,3})\s*bpm|bpm\s*(\d{2,3})/i;
const BPM_SHORT_RE = /(?:^|[\s_()[\-])(\d{2,3})\s?b(?=$|[\s_.)\]-])/i; // "80b" shorthand

/* The extension and any tempo token are set aside first, so that neither
   ".mp3"-style endings nor "120bpm" can read as the "pm" of a premaster. */
function isPremasterName(base) {
  const name = isAudio(base) ? base.slice(0, base.length - path.extname(base).length) : base;
  return PREMASTER_RE.test(name.replace(/bpm/gi, ' '));
}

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

/* Strip classification words, bpm tokens and stray separators from a name. */
function cleanTitle(base) {
  let s = base;
  if (isAudio(s)) s = s.slice(0, s.length - path.extname(s).length);
  s = s.replace(/pre[\s_-]?master(ed)?/gi, ' ');
  s = s.replace(MASTER_RE, ' $3');
  s = s.replace(/(^|[^a-zα-ωά-ώ])pm(?=[^a-zα-ωά-ώ]|$)/gi, '$1 ');
  s = s.replace(/pm$/gi, ' ');
  s = s.replace(/(\d{2,3})\s*bpm|bpm\s*(\d{2,3})/gi, ' ');
  s = s.replace(/(^|[\s_()[\-])(\d{2,3})\s?b(?=$|[\s_.)\]-])/gi, (m, pre, num) => {
    const n = Number(num);
    return n >= 40 && n <= 250 ? pre : m; // strip "80b" only when it reads as a tempo
  });
  s = s.replace(/stems?/gi, ' ');
  s = s.replace(/(^|[\s_\-.])v\d{1,2}([\s_\-.]|$)/gi, ' '); // version tags: v2, v10
  s = s.replace(/(^|[\s_\-.])final([\s_\-.]|$)/gi, ' ');
  s = s.replace(/[_\-.]+/g, ' ');
  s = s.replace(/\(\s*\)|\[\s*\]/g, ' ');
  s = s.replace(/\s+/g, ' ').trim();
  return s;
}

/* Letters and digits of any script, lowercased: the identity of a title. */
const normKey = (title) => title.toLowerCase().replace(/[^\p{L}\p{N}]+/gu, '');

function walk(dir, depth, out) {
  let entries;
  try { entries = fs.readdirSync(dir, { withFileTypes: true }); } catch (e) { return; }
  for (const ent of entries) {
    if (isHidden(ent.name)) continue;
    const full = path.join(dir, ent.name);
    if (ent.isDirectory()) {
      // Stem folders are recorded as a whole; the files inside are not tracks.
      if (STEM_DIR_RE.test(ent.name)) out.stemDirs.push(full);
      else if (depth < MAX_DEPTH) walk(full, depth + 1, out);
    } else if (ent.isFile() && isAudio(ent.name)) {
      out.audioFiles.push(full);
    }
  }
}

function scanFolder(root) {
  const out = { root, stemDirs: [], audioFiles: [] };
  walk(root, 0, out);

  const tracks = new Map(); // normKey -> track record
  const getTrack = (title, folder) => {
    const key = normKey(title);
    if (!key) return null;
    if (!tracks.has(key)) {
      tracks.set(key, {
        title, bpm: null, folder: folder || root, files: [],
        stems: false, stemsPath: '', premaster: false, premasterPath: '', master: false, masterPath: ''
      });
    }
    return tracks.get(key);
  };

  // 1) Stem folders establish tracks + bpm
  for (const dir of out.stemDirs) {
    const dirName = path.basename(dir);
    let title = cleanTitle(dirName);
    if (!title) title = cleanTitle(path.basename(path.dirname(dir))); // generic "Stems" → parent
    let bpm = extractBpm(dirName);
    // A bare trailing number in a stem folder name is almost always the tempo
    // ("Amber Stems 120"). Claim it as bpm and drop it from the title.
    const trailing = /(?:^|\s)(\d{2,3})\s*$/.exec(title);
    if (trailing) {
      const n = Number(trailing[1]);
      if (n >= 60 && n <= 220) {
        if (!bpm) bpm = n;
        title = title.slice(0, trailing.index).trim();
      }
    }
    if (!bpm) {
      try {
        const files = fs.readdirSync(dir).filter(f => !isHidden(f));
        for (const f of files) { bpm = extractBpm(f); if (bpm) break; }
      } catch (e) { /* unreadable stem dir - ignore */ }
    }
    const t = getTrack(title, path.dirname(dir));
    if (!t) continue;
    t.stems = true;
    if (!t.stemsPath) t.stemsPath = dir;
    if (bpm && !t.bpm) t.bpm = bpm;
  }

  // 2) Loose audio files: premasters and masters
  const preferWav = (oldPath, newPath) => !oldPath ||
    (path.extname(newPath).toLowerCase() === '.wav' && path.extname(oldPath).toLowerCase() !== '.wav');
  for (const file of out.audioFiles) {
    const base = path.basename(file);
    const t = getTrack(cleanTitle(base), path.dirname(file));
    if (!t) continue;
    t.files.push(file);
    const bpm = extractBpm(base);
    if (bpm && !t.bpm) t.bpm = bpm;
    if (isPremasterName(base)) {
      t.premaster = true;
      if (preferWav(t.premasterPath, file)) t.premasterPath = file;
    } else {
      // Any other audio file is a master candidate: prefer explicitly
      // labelled masters, then WAV.
      t.master = true;
      const explicit = MASTER_RE.test(base);
      const oldExplicit = !!t.masterPath && MASTER_RE.test(path.basename(t.masterPath));
      if (!t.masterPath || (explicit && !oldExplicit) || (explicit === oldExplicit && preferWav(t.masterPath, file))) t.masterPath = file;
    }
  }

  // 3) Merge stem-only entries into their main track when the names are
  //    near-matches (one key starts with the other), so a stem folder does
  //    not appear as a separate listing.
  const entries = [...tracks.entries()];
  for (const [key, t] of entries) {
    if (!t.stems || t.master || t.premaster) continue;
    let target = null;
    for (const [k2, t2] of entries) {
      if (k2 === key || (!t2.master && !t2.premaster)) continue;
      if (k2.startsWith(key) || key.startsWith(k2)) { target = t2; break; }
    }
    if (target) {
      target.stems = true;
      if (!target.stemsPath) target.stemsPath = t.stemsPath;
      if (!target.bpm && t.bpm) target.bpm = t.bpm;
      tracks.delete(key);
    }
  }

  return {
    root,
    tracks: [...tracks.values()].sort((a, b) => a.title.localeCompare(b.title)),
    stats: { audioFiles: out.audioFiles.length, stemFolders: out.stemDirs.length }
  };
}

module.exports = { scanFolder, cleanTitle, extractBpm, isPremasterName, normKey, AUDIO_EXTS };
