/*
 * export.js — turn the library into a spreadsheet-friendly CSV or JSON.
 *
 * rows: [{ title, path, analysis }] where analysis is the merged record
 * from tagger.merge() (or undefined for tracks not measured yet).
 */
const path = require('path');

const COLUMNS = [
  'filename', 'title', 'duration_s', 'bpm', 'key', 'camelot', 'lufs', 'true_peak',
  'genre', 'subgenres', 'moods', 'emotions', 'energy_level', 'tempo_feel', 'instruments', 'lead_instrument',
  'vocals', 'dynamics', 'use_cases', 'scene_keywords', 'tags', 'description', 'path'
];

const list = (v) => (Array.isArray(v) ? v.join('; ') : '');
const num = (v) => (v === null || v === undefined || !isFinite(v) ? '' : String(v));

function flatten(row) {
  const a = row.analysis || {};
  const d = a.descriptive || {};
  return {
    filename: row.path ? path.basename(row.path) : '',
    title: row.title || '',
    duration_s: num(a.duration),
    bpm: a.bpm ? String(Math.round(a.bpm * 10) / 10) : '',
    key: a.key || '',
    camelot: a.camelot || '',
    lufs: num(a.lufs),
    true_peak: num(a.truePeak),
    genre: d.genre || '',
    subgenres: list(d.subgenres),
    moods: list(d.moods),
    emotions: list(d.emotions),
    energy_level: d.energyLevel || '',
    tempo_feel: d.tempoFeel || '',
    instruments: list(d.instruments),
    lead_instrument: d.leadInstrument || '',
    vocals: d.vocals || '',
    dynamics: list(d.dynamics),
    use_cases: list(d.useCases),
    scene_keywords: list(d.sceneKeywords),
    tags: list(a.tags),
    description: d.description || '',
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

function toCsv(rows) {
  const lines = [COLUMNS.join(',')];
  for (const row of rows) {
    const flat = flatten(row);
    lines.push(COLUMNS.map(c => csvCell(flat[c])).join(','));
  }
  return lines.join('\r\n') + '\r\n';
}

function toJson(rows) {
  return JSON.stringify(rows.map(r => Object.assign({ title: r.title, path: r.path }, r.analysis || {})), null, 2);
}

module.exports = { COLUMNS, flatten, toCsv, toJson };
