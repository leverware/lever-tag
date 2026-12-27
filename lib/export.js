/*
 * export.js — turn the tags into a spreadsheet-friendly CSV or JSON, or
 * into the fields that are written inside an audio file.
 *
 * rows: [{ title, path, analysis }] where analysis is the merged record
 * from tagger.merge() (or undefined for tracks not measured yet).
 */
const path = require('path');

const COLUMNS = [
  'filename', 'title', 'duration_s', 'bpm', 'key', 'camelot',
  'genre', 'subgenres', 'moods', 'emotions', 'energy_level', 'tempo_feel', 'instruments', 'lead_instrument',
  'vocals', 'dynamics', 'use_cases', 'scene_keywords', 'keywords', 'description', 'path'
];

const num = (v) => (v === null || v === undefined || !isFinite(v) ? '' : String(v));

/*
 * Tags are stored as short ids ("neo-classical", "true-crime"). What goes
 * into a table or a file is the word as a person writes it ("Neo-Classical",
 * "True Crime"). `names` is tagger.displayNames(vocab): { genres: { id: name }, ... }.
 * Anything without a listed name (the fixed scales, free-text scenes) has
 * its hyphens turned back into spaces.
 */
const plainWord = (id) => String(id || '').replace(/-/g, ' ');
function worder(names) {
  const word = (kind, id) => (id && names && names[kind] && names[kind][id]) || plainWord(id);
  const words = (kind, ids) => (Array.isArray(ids) ? ids.map(id => word(kind, id)) : []);
  return { word, words };
}
const join = (v) => v.join('; ');

/* The words of one track, ready to show: every list as display names. */
function worded(analysis, names) {
  const a = analysis || {};
  const d = a.descriptive || {};
  const { word, words } = worder(names);
  const out = {
    genre: word('genres', d.genre), subgenres: words('subgenres', d.subgenres), moods: words('moods', d.moods),
    emotions: words('emotions', d.emotions), energyLevel: plainWord(d.energyLevel), tempoFeel: plainWord(d.tempoFeel),
    instruments: words('instruments', d.instruments), leadInstrument: word('instruments', d.leadInstrument),
    vocals: plainWord(d.vocals), dynamics: words('', d.dynamics), useCases: words('useCases', d.useCases),
    sceneKeywords: words('', d.sceneKeywords), description: d.description || ''
  };
  // Keywords: everything someone might search by, each once.
  out.keywords = [];
  [[out.genre], out.subgenres, out.moods, out.instruments, out.useCases, out.sceneKeywords].forEach(l => l.forEach(w => {
    if (w && !out.keywords.some(k => k.toLowerCase() === w.toLowerCase())) out.keywords.push(w);
  }));
  return out;
}

function flatten(row, names) {
  const a = row.analysis || {};
  const w = worded(a, names);
  return {
    filename: row.path ? path.basename(row.path) : '',
    title: row.title || '',
    duration_s: num(a.duration),
    bpm: a.bpm ? String(Math.round(a.bpm * 10) / 10) : '',
    key: a.key || '',
    camelot: a.camelot || '',
    genre: w.genre,
    subgenres: join(w.subgenres),
    moods: join(w.moods),
    emotions: join(w.emotions),
    energy_level: w.energyLevel,
    tempo_feel: w.tempoFeel,
    instruments: join(w.instruments),
    lead_instrument: w.leadInstrument,
    vocals: w.vocals,
    dynamics: join(w.dynamics),
    use_cases: join(w.useCases),
    scene_keywords: join(w.sceneKeywords),
    keywords: join(w.keywords),
    description: w.description,
    path: row.path || ''
  };
}

/* Cells that a spreadsheet would run as a formula are prefixed with an
   apostrophe, so a file name like "=cmd()" stays text. */
function csvCell(value) {
  let s = String(value);
  if (/^[=+\-@\t\r]/.test(s) && !/^-?\d+(\.\d+)?$/.test(s)) s = "'" + s;
  return /[",\r\n]/.test(s) ? '"' + s.replace(/"/g, '""') + '"' : s;
}

function toCsv(rows, names) {
  const lines = [COLUMNS.join(',')];
  for (const row of rows) {
    const flat = flatten(row, names);
    lines.push(COLUMNS.map(c => csvCell(flat[c])).join(','));
  }
  return lines.join('\r\n') + '\r\n';
}

function toJson(rows, names) {
  return JSON.stringify(rows.map(r => {
    const a = r.analysis || {};
    const w = worded(a, names);
    // Lists stay lists here; the CSV joins them.
    return Object.assign(flatten(r, names), {
      duration_s: a.duration || null, bpm: a.bpm ? Math.round(a.bpm * 10) / 10 : null,
      subgenres: w.subgenres, moods: w.moods, emotions: w.emotions, instruments: w.instruments,
      dynamics: w.dynamics, use_cases: w.useCases, scene_keywords: w.sceneKeywords, keywords: w.keywords
    });
  }), null, 2);
}

/* "A minor" as tag readers expect it in a key field: "Am". */
function shortKey(key) {
  const m = /^([A-G]#?)\s+(major|minor)$/.exec(key || '');
  return m ? m[1] + (m[2] === 'minor' ? 'm' : '') : '';
}

/*
 * The fields written inside an audio file (see tagwrite.js) for one
 * track's analysis. Returns null when the track has no tags yet: a file
 * is only written once there is a description to put in it.
 */
function fileFields(analysis, names) {
  const a = analysis || {};
  if (!a.descriptive) return null;
  const w = worded(a, names);
  const extra = {
    SUBGENRE: join(w.subgenres),
    EMOTIONS: join(w.emotions),
    ENERGY: w.energyLevel,
    'TEMPO FEEL': w.tempoFeel,
    INSTRUMENTS: join(w.instruments),
    'LEAD INSTRUMENT': w.leadInstrument,
    VOCALS: w.vocals,
    'USE CASES': join(w.useCases),
    SCENES: join(w.sceneKeywords),
    DYNAMICS: join(w.dynamics),
    CAMELOT: a.camelot || ''
  };
  return {
    genre: w.genre,
    bpm: a.bpm ? Math.round(a.bpm) : 0,
    key: shortKey(a.key),
    mood: join(w.moods),
    comment: w.description,
    keywords: join(w.keywords),
    extra
  };
}

module.exports = { COLUMNS, flatten, toCsv, toJson, fileFields, shortKey, worded };
