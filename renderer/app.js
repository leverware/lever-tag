/* LEVER_TAG — the window.
   Draws the sections, decodes audio for measuring, and plays tracks at a
   matched loudness. It never touches the disk or the network itself:
   everything goes through the global `api` that preload.js exposes.
   File and folder names are untrusted text: they are only ever placed with
   textContent, never as HTML.
   The look and the wording follow the Leverware design language: words
   instead of icons, the brightest tone only on things that can be pressed,
   and errors that say what happened, why, and what is unaffected. */
'use strict';

const TARGET_LUFS = -16;   // every track is played at this loudness…
const CEILING_DBTP = -1;   // …unless that would push its true peak above this
const ANALYSIS_RATE = 44100;
const UPLOAD_RATE = 16000; // what the AI receives: mono, 16 kHz
const FULL_UPLOAD_SECS = 360;

const $ = (sel) => document.querySelector(sel);

let state = { folders: [], files: {}, settings: {}, ai: { hasKey: false, model: '' }, version: '' };
let tracks = [];
let fileKeys = {};          // path -> "size:mtime" from the last scan
let sortKey = 'title', sortDir = 1;
let searchText = '';
const selected = new Set(); // ticked track ids
let openId = null;          // track shown in the TRACK section
let job = null;             // a running batch: { cancel }
let closeCurrentView = null;

/* ---------- small helpers ---------- */

function el(tag, cls, text) {
  const n = document.createElement(tag);
  if (cls) n.className = cls;
  if (text !== undefined && text !== null) n.textContent = text;
  return n;
}

function button(label, onPress, cls) {
  const b = el('button', cls || '', label);
  b.type = 'button';
  b.addEventListener('click', onPress);
  return b;
}

function fmtTime(s) {
  if (!isFinite(s) || s < 0) s = 0;
  const m = Math.floor(s / 60);
  return m + ':' + String(Math.floor(s % 60)).padStart(2, '0');
}

const baseName = (p) => p.split(/[\\/]/).pop();
const dirName = (p) => p.slice(0, Math.max(p.lastIndexOf('/'), p.lastIndexOf('\\')));
const plural = (n, word) => n + ' ' + word + (n === 1 ? '' : 's');
const sentence = (s) => { s = String(s).trim(); return /[.!?]$/.test(s) ? s : s + '.'; };

/* One line above the player says what just happened. Errors start with
   "!!" and say what happened, the likely reason, and what is unaffected. */
function say(text) {
  const m = $('#message');
  m.className = 'quiet';
  m.textContent = text || '';
  m.title = text || '';
}
/* System errors can carry folder paths and codes. Neither belongs in a message. */
function tidy(text) {
  return String(text || '')
    .replace(/(['"])(?:\/|[A-Za-z]:\\|\\\\)[^'"]*\1/g, 'the file')
    .replace(/\b(?:Error: )?E[A-Z]{3,}: /g, '')
    .replace(/, (?:open|stat|scandir|read|lstat|mkdir|rename|unlink) the file/g, '')
    .trim();
}
function trouble(what, why, rest) {
  const m = $('#message');
  m.className = 'trouble';
  m.textContent = '!! ' + [what, tidy(why), rest].filter(Boolean).map(sentence).join(' ');
  m.title = m.textContent;
}

/* The likely reason, in plain words, for a failure while reading audio. */
function reasonFor(e) {
  const msg = String((e && e.message) || e);
  if (/decode|EncodingError/i.test(msg)) return 'The file may be damaged, or in a format that cannot be read';
  if (/ENOENT|no such file/i.test(msg)) return 'The file is no longer where it was. Press "Look again"';
  if (/EACCES|EPERM/i.test(msg)) return 'This computer did not allow the file to be read';
  return tidy(msg);
}

/* The likely reason, in plain words, when the AI did not answer. */
function aiReason(msg) {
  msg = String(msg || '');
  if (/not accepted|answered 40[13]|API key/i.test(msg)) return 'Google did not accept the key. Check it under "Change the AI key"';
  if (/answered 429|quota|rate/i.test(msg)) return 'The key has reached its limit for now. Try again later, or check the plan on Google\'s side';
  if (/answered 5\d\d/.test(msg)) return 'Google\'s service is having trouble. Try again later';
  if (/answered 4\d\d/.test(msg)) return 'Google refused the request. The chosen model may not accept audio';
  if (/fetch failed|network|ENOTFOUND|ECONN|timed? ?out/i.test(msg)) return 'There may be no internet connection';
  if (/JSON|object|bad |empty|response shape/i.test(msg)) return 'The answer that came back could not be used. Trying once more often works';
  return tidy(msg);
}

/* ---------- a second view in the same window ---------- */

/* Takes the place of the everyday screen, and is named like any section. */
function openView(name, about, build) {
  $('#view-name').textContent = name;
  $('#view-sentence').textContent = about;
  const panel = $('#view-panel');
  panel.replaceChildren();
  panel.scrollTop = 0;
  closeCurrentView = closeView;
  say('');
  build(panel);
  $('#home').classList.add('hidden');
  $('#view').classList.remove('hidden');
  const first = panel.querySelector('input, select, textarea, button');
  if (first) first.focus();
}

function closeView() {
  closeCurrentView = null;
  $('#view').classList.add('hidden');
  $('#view-panel').replaceChildren();
  $('#home').classList.remove('hidden');
  render();
}

function block(parent, ...children) {
  const b = el('div', 'block');
  children.filter(Boolean).forEach(c => b.appendChild(typeof c === 'string' ? el('p', null, c) : c));
  parent.appendChild(b);
  return b;
}
function buttons(...list) {
  const row = el('div', 'buttons');
  list.filter(Boolean).forEach(b => row.appendChild(b));
  return row;
}
function pair(label, value) {
  const p = el('div', 'pair');
  p.appendChild(el('span', 'quiet', label));
  p.appendChild(typeof value === 'string' ? el('span', null, value) : value);
  return p;
}

/* ---------- progress: words, counts, a bar and a Stop button ---------- */

function showProgress(text, done, total) {
  $('#progress').classList.remove('hidden');
  $('#progress-text').textContent = text;
  $('#progress-fill').style.width = (total ? Math.round(done / total * 100) : 0) + '%';
}
function hideProgress() { $('#progress').classList.add('hidden'); }

/* ---------- data ---------- */

/* What is known about a file, if it has not changed on disk since. */
function analysisOf(path) {
  const rec = path && state.files[path];
  return rec && rec.key === fileKeys[path] && rec.analysis ? rec.analysis : null;
}

function trackById(id) { return tracks.find(t => t.id === id) || null; }

function searchBlob(t) {
  const a = analysisOf(t.audioPath);
  const d = a && a.descriptive;
  return [t.title, a && a.key, a && a.camelot, a && a.tags.join(' '), d && d.description, d && d.emotions.join(' '), d && d.vocals]
    .filter(Boolean).join(' ').toLowerCase();
}

function visibleTracks() {
  const terms = searchText.split(/[\s,]+/).filter(Boolean);
  let list = tracks;
  if (terms.length) list = list.filter(t => { const blob = searchBlob(t); return terms.every(term => blob.includes(term)); });
  const val = (t) => {
    const a = analysisOf(t.audioPath) || {};
    switch (sortKey) {
      case 'bpm': return a.bpm || t.bpm || 0;
      case 'key': return a.camelot ? parseInt(a.camelot, 10) * 2 + (a.camelot.endsWith('B') ? 1 : 0) : 99;
      case 'lufs': return a.lufs === null || a.lufs === undefined ? -999 : a.lufs;
      case 'len': return a.duration || 0;
      case 'genre': return (a.descriptive && a.descriptive.genre) || '~';
      default: return t.title.toLowerCase();
    }
  };
  return [...list].sort((x, y) => {
    const a = val(x), b = val(y);
    return (a < b ? -1 : a > b ? 1 : x.title.localeCompare(y.title)) * sortDir;
  });
}

/* ---------- FOLDERS ---------- */

function renderFolders() {
  const box = $('#folder-list');
  box.replaceChildren();
  state.folders.forEach(dir => {
    const line = el('div', 'folder');
    line.appendChild(el('span', null, dir));
    const x = button('x', async () => {
      const res = await api.removeFolder(dir);
      if (res.ok) { state.folders = res.folders; await rescan(); say('Stopped listing ' + dir + '. The folder itself was not touched.'); }
    });
    x.title = 'Stop listing this folder here. The folder itself is not touched.';
    x.setAttribute('aria-label', 'Stop listing ' + dir);
    line.appendChild(x);
    box.appendChild(line);
  });
  $('#btn-rescan').disabled = !state.folders.length;
  $('#folders-note').textContent = state.folders.length
    ? '"Look again" after you add, move or rename files.'
    : 'No folders yet. "Look again" turns on once one is added.';
}

/* ---------- TRACKS ---------- */

const COLS = [
  { key: 'pick', label: '' },
  { key: 'play', label: '' },
  { key: 'title', label: 'TRACK', sort: true },
  { key: 'bpm', label: 'BPM', sort: true },
  { key: 'key', label: 'KEY', sort: true },
  { key: 'lufs', label: 'LUFS', sort: true },
  { key: 'len', label: 'LENGTH', sort: true },
  { key: 'files', label: 'FILES' },
  { key: 'genre', label: 'GENRE', sort: true },
  { key: 'moods', label: 'MOODS' }
];

function renderHead() {
  const head = $('#thead');
  head.replaceChildren();
  COLS.forEach(c => {
    const cell = el('div', 'cell c-' + c.key);
    if (c.key === 'pick') {
      const all = el('input');
      all.type = 'checkbox';
      all.title = 'Tick every track shown';
      all.setAttribute('aria-label', 'Tick every track shown');
      const shown = visibleTracks();
      all.checked = shown.length > 0 && shown.every(t => selected.has(t.id));
      all.disabled = !shown.length;
      all.dataset.focus = 'tick-all';
      all.addEventListener('change', () => { shown.forEach(t => all.checked ? selected.add(t.id) : selected.delete(t.id)); render(); });
      cell.appendChild(all);
    } else if (c.sort) {
      // A heading that sorts is something you can press, so it looks it.
      const b = button(c.label + (sortKey === c.key ? (sortDir > 0 ? ' ^' : ' v') : ''), () => {
        if (sortKey === c.key) sortDir = -sortDir; else { sortKey = c.key; sortDir = 1; }
        render();
      }, 'sort');
      b.title = 'Sort by this column';
      b.dataset.focus = 'sort:' + c.key;
      cell.appendChild(b);
    } else {
      cell.textContent = c.label;
    }
    head.appendChild(cell);
  });
}

function buildRow(t) {
  const a = analysisOf(t.audioPath);
  const d = a && a.descriptive;
  const isLoaded = !!t.audioPath && t.audioPath === player.path;
  const row = el('div', 'trow' + (t.id === openId ? ' chosen' : ''));

  const pick = el('div', 'cell c-pick');
  const cb = el('input');
  cb.type = 'checkbox';
  cb.checked = selected.has(t.id);
  cb.setAttribute('aria-label', 'Tick ' + t.title);
  cb.dataset.focus = 'tick:' + t.id;
  cb.addEventListener('change', () => { cb.checked ? selected.add(t.id) : selected.delete(t.id); updateButtons(); });
  pick.appendChild(cb);

  const play = el('div', 'cell c-play');
  if (t.audioPath) {
    const isPlaying = isLoaded && !$('#audio').paused;
    const b = button(isPlaying ? '||' : '>', () => playPath(t.audioPath, t.title));
    b.title = isPlaying ? 'Pause' : 'Play';
    b.setAttribute('aria-label', (isPlaying ? 'Pause ' : 'Play ') + t.title);
    b.dataset.focus = 'play:' + t.id;
    play.appendChild(b);
  }

  const title = el('div', 'cell c-title');
  const name = button(t.title, () => { openId = openId === t.id ? null : t.id; render(); }, 'link');
  name.dataset.focus = 'name:' + t.id;
  name.title = (t.audioPath || t.stemsPath) + '\nPress to see everything about this track.';
  title.appendChild(name);
  if (a && a.flags.length) title.appendChild(el('span', 'quiet', '  has notes'));

  const cell = (key, text) => el('div', 'cell c-' + key + (isLoaded && key !== 'genre' && key !== 'moods' ? ' live' : ''), text || '-');
  const files = [t.master && 'master', t.premaster && 'premaster', t.stems && 'stems'].filter(Boolean).join(', ');
  const filesCell = el('div', 'cell c-files', files);
  filesCell.title = [t.masterPath, t.premasterPath, t.stemsPath].filter(Boolean).join('\n');

  row.append(pick, play, title,
    cell('bpm', a && a.bpm ? String(Math.round(a.bpm)) : (t.bpm ? String(t.bpm) : '')),
    cell('key', a ? a.key.replace(' major', '').replace(' minor', 'm') + ' ' + a.camelot : ''),
    cell('lufs', a && a.lufs !== null ? a.lufs.toFixed(1) : ''),
    cell('len', a ? fmtTime(a.duration) : ''),
    filesCell,
    el('div', 'cell c-genre', d && d.genre ? d.genre : '-'),
    el('div', 'cell c-moods', d && d.moods.length ? d.moods.join(', ') : '-'));
  return row;
}

function updateButtons() {
  const n = selected.size;
  const none = !tracks.length;
  $('#btn-measure').textContent = n ? 'Measure ' + n + ' ticked' : 'Measure';
  $('#btn-tag').textContent = n ? 'Describe ' + n + ' ticked with AI' : 'Describe with AI';
  ['#btn-measure', '#btn-tag', '#btn-dupes', '#btn-export', '#search'].forEach(id => { $(id).disabled = none; });
  const note = $('#tracks-note');
  note.replaceChildren();
  if (none) {
    note.appendChild(el('span', null, 'These turn on once a folder with audio in it has been added.'));
  } else {
    note.appendChild(el('span', null,
      '"Measure" works on this computer and is free. "Describe with AI" sends a small copy of each track to Google with your own key, and Google bills that key.'));
    note.appendChild(button(state.ai.hasKey ? 'Change the AI key' : 'Add an AI key', openKeyView, 'link'));
  }
}

function renderRows() {
  const list = visibleTracks();
  const rows = $('#rows');
  rows.replaceChildren(...list.map(buildRow));
  if (list.length) return;
  const empty = el('div', 'empty');
  if (!state.folders.length) {
    empty.appendChild(el('p', null, 'Nothing here yet. Add a folder of music and its tracks are listed here. LEVER_TAG only reads your files: it never renames, moves or changes them.'));
    const b = button('Add a folder', addFolder);
    empty.appendChild(buttons(b));
    b.parentNode.style.marginTop = '12px';
  } else if (!tracks.length) {
    empty.textContent = 'No audio was found in these folders. WAV, AIFF, MP3, FLAC, M4A and OGG files are listed.';
  } else {
    empty.textContent = 'No track matches "' + searchText + '". Clear the "Show only" box to see them all.';
  }
  rows.appendChild(empty);
}

/* Redrawing replaces the buttons, so put keyboard focus back on the one
   that had it. */
function render() {
  const had = document.activeElement && document.activeElement.dataset.focus;
  renderFolders();
  renderHead();
  renderRows();
  updateButtons();
  renderTrack();
  if (had) {
    const again = [...document.querySelectorAll('[data-focus]')].find(n => n.dataset.focus === had);
    if (again && !again.disabled) again.focus();
  }
}

/* ---------- TRACK: everything known about one ---------- */

const NOTE_TEXT = {
  octave_disagreement: (a) => 'The AI heard the tempo at half or double this value. The other reading is ' + a.bpmAlt + ' BPM.',
  relative_key_disagreement: (a) => 'The AI heard a closely related key, ' + (a.descriptive && a.descriptive.keyEstimate) + '.',
  mode_disagreement: (a) => 'The AI heard the same root in the other mode, ' + (a.descriptive && a.descriptive.keyEstimate) + '.',
  filename_bpm_mismatch: (a) => 'The tempo in the file name differs from the measured one, ' + a.bpmAlt + ' BPM. The name was trusted.',
  low_confidence_bpm: () => 'The tempo measurement is uncertain. Worth a listen.',
  low_confidence_key: () => 'The key measurement is uncertain. Worth a listen.',
  energy_disagreement: () => 'The AI\'s energy level does not match how loud the track measures.',
  vocab_rejection: () => 'The AI suggested a tag outside the vocabulary. It was left out.'
};

function renderTrack() {
  const sec = $('#sec-track');
  const t = openId && trackById(openId);
  sec.classList.toggle('hidden', !t);
  const panel = $('#track-panel');
  panel.replaceChildren();
  if (!t) return;
  const a = analysisOf(t.audioPath);
  const d = a && a.descriptive;

  block(panel, el('p', null, t.title), buttons(button('Close', () => { openId = null; render(); })));

  const files = block(panel);
  [['Master', t.masterPath], ['Premaster', t.premasterPath], ['Stems', t.stemsPath]].forEach(([label, p]) => {
    if (!p) { files.appendChild(pair(label, '-')); return; }
    const link = button(baseName(p), () => api.show(p), 'link');
    link.title = p + '\nPress to show it in its folder.';
    files.appendChild(pair(label, link));
  });

  if (a) {
    block(panel,
      pair('Tempo', a.bpm ? Math.round(a.bpm * 10) / 10 + ' BPM' + (a.bpmSource === 'filename' ? ', from the name' : '') : '-'),
      pair('Key', a.key + ', ' + a.camelot + (a.keySource === 'ai' ? ', heard by the AI' : '')),
      pair('Loudness', a.lufs !== null ? a.lufs.toFixed(1) + ' LUFS' : '-'),
      pair('True peak', a.truePeak !== null ? a.truePeak.toFixed(1) + ' dBTP' : '-'),
      pair('Length', fmtTime(a.duration)),
      el('p', 'quiet', 'LUFS is how loud the track sounds overall. True peak is the highest point its waveform reaches.'));
  } else if (t.audioPath) {
    block(panel, el('p', 'quiet', 'Not measured yet. Tempo, key and loudness appear here after "Measure", or the first time it is played.'));
  }

  if (d) {
    const list = (v) => (v && v.length ? v.join(', ') : '-');
    block(panel,
      d.description ? el('p', null, d.description) : null,
      pair('Genre', list([d.genre].concat(d.subgenres).filter(Boolean))),
      pair('Moods', list(d.moods)),
      pair('Emotions', list(d.emotions)),
      pair('Instruments', list(d.instruments)),
      pair('Lead', d.leadInstrument || '-'),
      pair('Vocals', d.vocals || '-'),
      pair('Energy', d.energyLevel || '-'),
      pair('Tempo feel', d.tempoFeel || '-'),
      pair('Use cases', list(d.useCases)),
      pair('Scenes', list(d.sceneKeywords)),
      pair('Dynamics', list(d.dynamics)),
      el('p', 'quiet', d.modelId === 'manual' ? 'Tagged by hand.' : 'Described by ' + d.modelId + '.'));
  } else if (a) {
    block(panel, el('p', 'quiet', 'No tags yet. Describe it with AI, or tag it by hand without a key.'));
  }

  if (a && (a.flags.length || a.aiError)) {
    const notes = block(panel);
    if (a.aiError) notes.appendChild(el('p', 'trouble', '!! the AI did not describe this track. ' + sentence(aiReason(a.aiError)) + ' Its measurements were kept.'));
    a.flags.filter(f => NOTE_TEXT[f]).forEach(f => notes.appendChild(el('p', 'quiet', NOTE_TEXT[f](a))));
  }

  if (t.audioPath) {
    block(panel, buttons(
      button(a ? 'Measure again' : 'Measure', () => runJob('Measuring', [t], false)),
      button(d ? 'Change tags' : 'Tag by hand', () => openTagEditor(t)),
      button(d ? 'Describe again with AI' : 'Describe with AI', () => startTagging([t]))));
  } else {
    block(panel, el('p', 'quiet', 'Only a stems folder was found for this track, so there is nothing to play, measure or tag.'));
  }
}

/* ---------- decoding and measuring ---------- */

const worker = new Worker('dsp-worker.js');
const pendingDsp = new Map();
let dspSeq = 0;
worker.onmessage = (ev) => {
  const p = pendingDsp.get(ev.data.id);
  if (!p) return;
  pendingDsp.delete(ev.data.id);
  ev.data.ok ? p.resolve(ev.data.result) : p.reject(new Error(ev.data.error));
};
function runDsp(channels, rate) {
  return new Promise((resolve, reject) => {
    const id = ++dspSeq;
    pendingDsp.set(id, { resolve, reject });
    worker.postMessage({ id, channels, rate }, channels.map(c => c.buffer));
  });
}

/* Decode a whole file to samples at `rate`. The browser engine resamples
   with a proper anti-aliasing filter. */
async function decodeAt(bytes, rate) {
  const ctx = new OfflineAudioContext(1, 1, rate);
  // decodeAudioData takes ownership of the buffer it is given, so hand it a copy.
  return ctx.decodeAudioData(bytes.buffer.slice(bytes.byteOffset, bytes.byteOffset + bytes.byteLength));
}

function mixToMono(buf) {
  const n = buf.length, chans = buf.numberOfChannels;
  const mono = new Float32Array(n);
  for (let c = 0; c < chans; c++) {
    const ch = buf.getChannelData(c);
    for (let i = 0; i < n; i++) mono[i] += ch[i];
  }
  if (chans > 1) for (let i = 0; i < n; i++) mono[i] /= chans;
  return mono;
}

function encodeWav16(mono, rate) {
  const out = new DataView(new ArrayBuffer(44 + mono.length * 2));
  const ascii = (off, s) => { for (let i = 0; i < s.length; i++) out.setUint8(off + i, s.charCodeAt(i)); };
  ascii(0, 'RIFF'); out.setUint32(4, 36 + mono.length * 2, true); ascii(8, 'WAVEfmt ');
  out.setUint32(16, 16, true); out.setUint16(20, 1, true); out.setUint16(22, 1, true);
  out.setUint32(24, rate, true); out.setUint32(28, rate * 2, true); out.setUint16(32, 2, true); out.setUint16(34, 16, true);
  ascii(36, 'data'); out.setUint32(40, mono.length * 2, true);
  for (let i = 0; i < mono.length; i++) {
    const s = Math.max(-1, Math.min(1, mono[i]));
    out.setInt16(44 + i * 2, Math.round(s * 32767), true);
  }
  return new Uint8Array(out.buffer);
}

/* What the AI hears: a mono 16 kHz copy. Tracks over six minutes are sent
   as three excerpts (start, middle, end) joined by short silences, and the
   AI is told so. */
async function prepareUpload(bytes) {
  const mono = mixToMono(await decodeAt(bytes, UPLOAD_RATE));
  const dur = mono.length / UPLOAD_RATE;
  if (dur <= FULL_UPLOAD_SECS) return { data: encodeWav16(mono, UPLOAD_RATE), mime: 'audio/wav', windowNote: null };
  const sr = UPLOAD_RATE;
  const gap = Math.round(0.5 * sr);
  const start = mono.subarray(0, 150 * sr);
  const centre = Math.floor(mono.length / 2);
  const mid = mono.subarray(centre - 60 * sr, centre + 60 * sr);
  const end = mono.subarray(mono.length - 60 * sr);
  const joined = new Float32Array(start.length + mid.length + end.length + gap * 2);
  joined.set(start, 0);
  joined.set(mid, start.length + gap);
  joined.set(end, start.length + gap + mid.length + gap);
  return {
    data: encodeWav16(joined, sr), mime: 'audio/wav',
    windowNote: 'first 150s + middle 120s + last 60s of a ' + Math.round(dur) + 's track'
  };
}

/* Measure one file and store the result; with `withAi`, also tag it. */
async function measure(path, withAi) {
  const read = await api.readAudio(path);
  if (!read.ok) throw new Error(read.error);
  const buf = await decodeAt(read.data, ANALYSIS_RATE);
  const channels = [];
  for (let c = 0; c < Math.min(2, buf.numberOfChannels); c++) channels.push(new Float32Array(buf.getChannelData(c)));
  const dsp = await runDsp(channels, ANALYSIS_RATE);
  const upload = withAi ? await prepareUpload(read.data) : null;
  const res = await api.saveAnalysis({ path, dsp, upload });
  if (!res.ok) throw new Error(res.error);
  state.files[path] = res.record;
  return res;
}


/* ---------- batches ---------- */

async function runJob(label, list, withAi) {
  if (job) { say('Still working on the last request. Press "Stop" to end it.'); return; }
  list = list.filter(t => t.audioPath);
  if (!list.length) { say('Nothing to do. Every track shown is already done. Tick tracks to do them again.'); return; }
  const verb = withAi ? 'describe' : 'measure';
  job = { cancel: false };
  say('');
  const problems = [];
  let done = 0, aiFailsInARow = 0, stoppedEarly = false;
  for (const t of list) {
    if (job.cancel) break;
    showProgress(label + ' ' + (done + 1) + ' of ' + list.length + ': ' + t.title, done, list.length);
    try {
      const res = await measure(t.audioPath, withAi);
      if (res.aiError) {
        problems.push('the AI did not describe "' + t.title + '". ' + sentence(aiReason(res.aiError)) + ' Its measurements were kept.');
        aiFailsInARow++;
      } else aiFailsInARow = 0;
    } catch (e) {
      if (e.message === 'no-key') { job = null; hideProgress(); openKeyView(); return; }
      problems.push('could not ' + verb + ' "' + t.title + '". ' + sentence(reasonFor(e)) + ' Nothing else is affected.');
    }
    done++;
    render();
    // Three AI failures in a row is a problem with the key, the model or
    // the connection, not with the tracks: stop rather than fail them all.
    if (aiFailsInARow >= 3) { stoppedEarly = true; break; }
  }
  const stopped = job.cancel;
  job = null;
  hideProgress();
  render();
  const summary = (stopped ? 'Stopped. ' : '') + plural(done - problems.length, 'track') + ' done.';
  if (!problems.length) { say(summary); return; }
  if (problems.length === 1 && !stoppedEarly) { trouble(problems[0]); return; }
  openView('PROBLEMS', 'what went wrong just now. Everything not listed here went through.', (v) => {
    const b = block(v, el('p', null, summary + ' ' + plural(problems.length, 'track') + ' had a problem.'));
    if (stoppedEarly) b.appendChild(el('p', 'trouble', '!! stopped after three AI failures in a row. The key, the model or the internet connection is the likely reason. The remaining tracks were not sent.'));
    const listBox = block(v);
    problems.forEach(p => listBox.appendChild(el('p', 'trouble', '!! ' + p)));
    block(v, buttons(button('Back to the tracks', closeView, 'main'), stoppedEarly ? button('Check the AI key', openKeyView) : null));
  });
}

/* The tracks a button above the table applies to: the ticked ones, or
   every shown track that still needs it. */
function targets(needs) {
  if (selected.size) return tracks.filter(t => selected.has(t.id));
  return visibleTracks().filter(needs);
}

/* Sending audio away cannot be taken back, so say exactly what will go
   where, and name the buttons for what they do. */
async function startTagging(list) {
  if (job) { say('Still working on the last request. Press "Stop" to end it.'); return; }
  list = list.filter(t => t.audioPath);
  if (!list.length) { say('Nothing to describe. Every track shown already has tags. Tick tracks to describe them again.'); return; }
  const cfg = await api.aiGetConfig();
  if (!cfg.hasKey) { openKeyView(); return; }
  const byHand = list.filter(t => { const a = analysisOf(t.audioPath); return a && a.descriptive && a.descriptive.modelId === 'manual'; }).length;
  openView('SEND TO GOOGLE', 'check what will be sent before it goes.', (v) => {
    block(v,
      el('p', null, 'A small copy of ' + (list.length === 1 ? '"' + list[0].title + '"' : plural(list.length, 'track')) +
        ' will be sent to Google\'s Gemini service (' + cfg.model + '), which listens and sends back a description and tags.'),
      el('p', 'quiet', 'The copy is mono and low quality, made for this purpose. Your files are not changed. Nothing else leaves this computer.'),
      el('p', 'quiet', 'It uses your own key, and Google bills that key\'s account. With the Flash models a three-minute track has cost well under one US cent, and free keys have a daily limit. Prices change, so check Google\'s price list.'),
      byHand ? el('p', null, byHand + ' of these ' + (byHand === 1 ? 'has' : 'have') + ' tags you entered by hand. The AI\'s tags will replace them.') : null);
    block(v, buttons(
      button('Send ' + plural(list.length, 'track') + ' to Google', () => { closeView(); runJob('Describing', list, true); }, 'main'),
      button('Do not send', closeView)));
  });
}

/* ---------- tagging by hand ---------- */

let editorVocab = null; // the same lists the AI must choose from

/* A set of words to switch on and off, with a box to narrow the long lists. */
function wordPicker(label, options, chosen, max) {
  const box = el('div', 'field');
  const head = el('label', null, '');
  box.appendChild(head);
  const filter = el('input', 'filter');
  filter.type = 'search';
  filter.placeholder = 'type to narrow the list';
  filter.setAttribute('aria-label', 'Narrow the list of ' + label.toLowerCase());
  if (options.length > 16) box.appendChild(filter);
  const list = el('div', 'picker');
  box.appendChild(list);
  const draw = (refocus) => {
    const full = chosen.size >= max;
    head.textContent = label + ': ' + chosen.size + ' of up to ' + max + ' chosen.' + (full ? ' Take one away to pick another.' : '');
    const q = filter.value.trim().toLowerCase();
    list.replaceChildren();
    // Chosen words first, so they stay in view while narrowing.
    const shown = options.filter(o => chosen.has(o.id) || !q || o.name.toLowerCase().includes(q) || o.id.includes(q));
    shown.sort((a, b) => (chosen.has(b.id) ? 1 : 0) - (chosen.has(a.id) ? 1 : 0));
    shown.forEach(o => {
      const on = chosen.has(o.id);
      const word = button(o.name, () => { on ? chosen.delete(o.id) : chosen.add(o.id); draw(o.id); }, on ? 'picked' : '');
      word.setAttribute('aria-pressed', String(on));
      word.disabled = full && !on;
      list.appendChild(word);
      if (refocus === o.id) word.focus();
    });
  };
  filter.addEventListener('input', () => draw());
  draw();
  return box;
}

/* One of a few options, side by side; the chosen one is filled. */
function optionRow(label, options, value) {
  const box = el('div', 'field');
  box.appendChild(el('label', null, label));
  const row = el('div', 'buttons');
  box.appendChild(row);
  const pick = { value: value || '' };
  const draw = (refocus) => {
    row.replaceChildren();
    [''].concat(options).forEach(o => {
      const b = button(o || 'not set', () => { pick.value = o; draw(o); }, pick.value === o ? 'picked' : '');
      b.setAttribute('aria-pressed', String(pick.value === o));
      row.appendChild(b);
      if (refocus === o) b.focus();
    });
  };
  draw();
  return { box, pick };
}

/* One of a long list: a drop-down. */
function listField(label, options, value) {
  const box = el('div', 'field inline');
  const lab = el('label', null, label);
  const sel = el('select');
  sel.id = 'f-' + label.toLowerCase().replace(/\W+/g, '-');
  lab.htmlFor = sel.id;
  [{ id: '', name: 'not set' }].concat(options).forEach(o => { const opt = el('option', null, o.name); opt.value = o.id; sel.appendChild(opt); });
  sel.value = value || '';
  box.append(lab, sel);
  return { box, sel };
}

async function openTagEditor(t) {
  if (job) { say('Still working on the last request. Press "Stop" to end it.'); return; }
  if (!editorVocab) {
    const res = await api.getVocab();
    if (!res.ok) { trouble('could not open the tag lists', res.error, 'Your tracks are not affected'); return; }
    editorVocab = res.vocab;
  }
  // Tags hang on a measured track, so measure first if that has not happened.
  if (!analysisOf(t.audioPath)) {
    say('Measuring ' + t.title + ' first.');
    try { await measure(t.audioPath, false); } catch (e) {
      trouble('could not measure "' + t.title + '"', reasonFor(e), 'Nothing else is affected');
      return;
    }
    say('');
  }
  const d = analysisOf(t.audioPath).descriptive || {};
  const v = editorVocab;
  const plain = (ids) => ids.map(id => ({ id, name: id }));
  const sets = {};
  ['subgenres', 'moods', 'emotions', 'instruments', 'useCases', 'dynamics'].forEach(k => { sets[k] = new Set(d[k] || []); });

  openView('TAGS', 'for "' + t.title + '". The same word lists the AI uses, so every track is described alike. Everything is optional.', (panel) => {
    const genre = listField('Genre', v.genres, d.genre);
    const lead = listField('Lead instrument', v.instruments, d.leadInstrument);
    const energy = optionRow('Energy', v.energyLevels, d.energyLevel);
    const feel = optionRow('Tempo feel', v.tempoFeels, d.tempoFeel);
    const vocals = optionRow('Vocals', v.vocals, d.vocals);
    block(panel, genre.box, energy.box, feel.box, vocals.box);
    block(panel,
      wordPicker('Subgenres', v.subgenres, sets.subgenres, 3),
      wordPicker('Moods', v.moods, sets.moods, 8),
      wordPicker('Emotions', v.emotions, sets.emotions, 4));
    block(panel,
      wordPicker('Instruments', v.instruments, sets.instruments, 10),
      lead.box);
    block(panel,
      wordPicker('Use cases', v.useCases, sets.useCases, 6),
      wordPicker('Dynamics', plain(v.dynamics), sets.dynamics, 4));

    const scenes = el('div', 'field');
    const sceneLabel = el('label', null, 'Scenes it suits, in your own words, with commas between them. Up to 10.');
    const sceneInput = el('input');
    sceneInput.type = 'text';
    sceneInput.id = 'f-scenes';
    sceneLabel.htmlFor = sceneInput.id;
    sceneInput.placeholder = 'night drive, slow motion';
    sceneInput.value = (d.sceneKeywords || []).join(', ');
    scenes.append(sceneLabel, sceneInput);

    const desc = el('div', 'field');
    const descLabel = el('label', null, 'Description');
    const descInput = el('textarea');
    descInput.id = 'f-description';
    descLabel.htmlFor = descInput.id;
    descInput.rows = 3;
    descInput.maxLength = 1000;
    descInput.placeholder = 'A slow piano piece that opens up into strings near the end.';
    descInput.value = d.description || '';
    desc.append(descLabel, descInput);
    block(panel, scenes, desc);

    const save = button('Save tags', async () => {
      const res = await api.saveTags({ path: t.audioPath, tags: {
        genre: genre.sel.value, energyLevel: energy.pick.value, tempoFeel: feel.pick.value, vocals: vocals.pick.value,
        leadInstrument: lead.sel.value, subgenres: [...sets.subgenres], moods: [...sets.moods], emotions: [...sets.emotions],
        instruments: [...sets.instruments], useCases: [...sets.useCases], dynamics: [...sets.dynamics],
        sceneKeywords: sceneInput.value.split(','), description: descInput.value
      } });
      if (!res.ok) { trouble('could not save the tags', res.error, 'What you picked is still on screen'); return; }
      state.files[t.audioPath] = res.record;
      closeView();
      say(res.record.analysis.descriptive ? 'Tags saved for ' + t.title + '.' : 'Tags cleared for ' + t.title + '.');
    }, 'main');
    block(panel, buttons(save, button('Leave without saving', closeView)),
      el('p', 'quiet', 'Tags are kept in LEVER_TAG\'s own list. They are not written into your audio files.'));
  });
}

/* ---------- NOW PLAYING ---------- */

const player = { path: '', title: '', ctx: null, gain: null, levelOn: true, token: 0 };

function ensureGraph() {
  if (player.ctx) return;
  player.ctx = new AudioContext();
  const source = player.ctx.createMediaElementSource($('#audio'));
  player.gain = player.ctx.createGain();
  source.connect(player.gain);
  player.gain.connect(player.ctx.destination);
}

function applyGain() {
  $('#pl-level').textContent = 'Same loudness: ' + (player.levelOn ? 'on' : 'off');
  $('#pl-level').setAttribute('aria-pressed', String(player.levelOn));
  const a = analysisOf(player.path);
  const g = player.levelOn && a ? LeverDsp.matchGain(a.lufs, a.truePeak, TARGET_LUFS, CEILING_DBTP) : 1;
  if (player.gain) player.gain.gain.value = g;
  const db = 20 * Math.log10(g);
  $('#pl-gain').textContent = !player.path ? '' : !player.levelOn ? 'played as it is'
    : a ? (db >= 0 ? 'turned up ' : 'turned down ') + Math.abs(db).toFixed(1) + ' dB' : '';
}

function setSeekFill() {
  const seek = $('#pl-seek');
  seek.style.setProperty('--fill', (Number(seek.value) / 10) + '%');
}

function nothingPlaying() {
  player.path = '';
  $('#pl-title').textContent = 'Nothing is playing. Press > beside a track.';
  $('#pl-title').className = 'quiet';
  $('#pl-toggle').disabled = true;
  $('#pl-seek').disabled = true;
  applyGain();
}

async function playPath(path, title) {
  const audio = $('#audio');
  if (player.path === path && audio.src) {
    audio.paused ? audio.play() : audio.pause();
    return;
  }
  const token = ++player.token;
  audio.pause();
  player.path = path;
  player.title = title;
  const label = $('#pl-title');
  try {
    // The level must be known before the first sound, or the match would
    // arrive as a jump in volume.
    if (!analysisOf(path)) {
      label.className = 'quiet';
      label.textContent = 'Measuring the loudness of ' + title + ' first.';
      await measure(path, false);
      if (token !== player.token) return;
    }
    const res = await api.audioUrl(path);
    if (!res.ok) throw new Error(res.error);
    if (token !== player.token) return;
    ensureGraph();
    applyGain();
    label.className = 'live';
    label.textContent = title;
    $('#pl-toggle').disabled = false;
    $('#pl-seek').disabled = false;
    audio.src = res.url;
    await audio.play();
    say('');
  } catch (e) {
    if (token !== player.token) return;
    nothingPlaying();
    trouble('could not play "' + title + '"', reasonFor(e), 'Nothing else is affected');
  }
  render();
}

function initPlayer() {
  const audio = $('#audio');
  const seek = $('#pl-seek');
  let seeking = false;
  const toggle = () => { if (audio.src) audio.paused ? audio.play() : audio.pause(); };
  const sync = () => {
    $('#pl-toggle').textContent = audio.paused ? '>' : '||';
    $('#pl-toggle').setAttribute('aria-label', audio.paused ? 'Play' : 'Pause');
    render();
  };
  audio.addEventListener('play', sync);
  audio.addEventListener('pause', sync);
  audio.addEventListener('ended', sync);
  audio.addEventListener('timeupdate', () => {
    $('#pl-time').textContent = fmtTime(audio.currentTime);
    $('#pl-dur').textContent = fmtTime(audio.duration);
    if (!seeking && audio.duration) { seek.value = String(Math.round(audio.currentTime / audio.duration * 1000)); setSeekFill(); }
  });
  audio.addEventListener('error', () => {
    if (!audio.src) return;
    trouble('could not play "' + player.title + '"', 'The file may be damaged, or in a format that cannot be played', 'Nothing else is affected');
  });
  seek.addEventListener('input', () => { seeking = true; setSeekFill(); });
  seek.addEventListener('change', () => {
    if (audio.duration) audio.currentTime = Number(seek.value) / 1000 * audio.duration;
    seeking = false;
  });
  $('#pl-toggle').addEventListener('click', toggle);
  $('#pl-level').addEventListener('click', () => {
    player.levelOn = !player.levelOn;
    applyGain();
    api.setSetting('sameLoudness', player.levelOn);
  });
  player.levelOn = state.settings.sameLoudness !== false;
  nothingPlaying();

  document.addEventListener('keydown', (ev) => {
    const typing = /INPUT|TEXTAREA|SELECT/.test(ev.target.tagName) && ev.target.type !== 'checkbox' && ev.target.type !== 'range';
    if (ev.key === 'Escape') {
      // Escape stops a job, or closes whatever was opened last.
      if (typing && ev.target.value && ev.target.type === 'search') return; // let it clear the box first
      if (job) stopJob();
      else if (closeCurrentView) closeCurrentView();
      else if (openId) { openId = null; render(); }
      return;
    }
    if (ev.code !== 'Space' || typing || ev.target.tagName === 'BUTTON' || ev.target.type === 'checkbox') return;
    ev.preventDefault();
    toggle();
  });
}

function stopJob() {
  if (!job) return;
  job.cancel = true;
  if (job.stop) job.stop();
  $('#progress-text').textContent = 'Stopping after this one.';
}

/* ---------- DUPLICATES ---------- */

async function openDuplicates() {
  if (job) { say('Still working on the last request. Press "Stop" to end it.'); return; }
  let text, fill, stop;
  openView('DUPLICATES', 'files that sound the same, or nearly. Nothing is deleted or changed here.', (v) => {
    text = el('p', null, 'Reading the sound of every file. The first time takes a while. After that it is quick.');
    const bar = el('div', 'bar');
    fill = el('span');
    bar.appendChild(fill);
    stop = button('Stop', stopJob);
    const b = block(v, text, bar, buttons(stop));
    b.id = 'dupe-progress';
  });
  job = { cancel: false, stop: () => api.stopDuplicates(), onProgress: (p) => {
    if (!p.total || job.cancel) return;
    text.textContent = 'Reading the sound of file ' + p.done + ' of ' + p.total + '.';
    fill.style.width = Math.round(p.done / p.total * 100) + '%';
  } };
  const res = await api.findDuplicates();
  job = null;
  const v = $('#view-panel');
  if ($('#view-name').textContent !== 'DUPLICATES' || $('#view').classList.contains('hidden')) return;
  v.replaceChildren();
  if (!res.ok) {
    block(v, el('p', 'trouble', '!! could not look for duplicates. ' + sentence(tidy(res.error)) + ' Your files are not affected.'),
      buttons(button('Back to the tracks', closeView, 'main')));
    return;
  }
  const n = res.groups.length;
  block(v,
    el('p', null, (res.stopped ? 'Stopped before every file was read. ' : '') + (n
      ? plural(n, 'group') + ' found among ' + plural(res.checked, 'file') + '. Listen, then tidy up in your own file manager.'
      : 'No duplicates among ' + plural(res.checked, 'file') + '.')),
    buttons(button('Back to the tracks', closeView, 'main')));
  if (n) {
    const all = block(v);
    res.groups.forEach(g => {
      const card = el('div', 'group');
      const head = el('div');
      head.appendChild(el('span', 'name quiet', g.kind === 'identical' ? 'The same sound exactly.' : 'Alike: the same length, and close in name or tempo.'));
      const not = button('These are different', async () => { await api.dismissDuplicates(g.items.map(i => i.path)); card.remove(); });
      not.title = 'Remember that these are different, and stop listing them together.';
      head.appendChild(not);
      card.appendChild(head);
      g.items.forEach(it => {
        const line = el('div');
        const play = button('>', () => playPath(it.path, it.name));
        play.setAttribute('aria-label', 'Play ' + it.name);
        const name = el('div', 'name');
        name.append(el('div', null, it.name), el('div', 'quiet', dirName(it.path)));
        const meta = el('span', 'quiet', [it.duration ? fmtTime(it.duration) : '', (it.size / 1048576).toFixed(1) + ' MB'].filter(Boolean).join(', '));
        const show = button('Show in folder', () => api.show(it.path));
        line.append(play, name, meta, show);
        card.appendChild(line);
      });
      all.appendChild(card);
    });
  }
  if (res.errors.length) {
    block(v, el('p', 'trouble', '!! ' + plural(res.errors.length, 'file') + ' could not be read: ' + res.errors.slice(0, 5).map(tidy).join('; ') +
      '. They may be damaged. They were left out, and nothing else is affected.'));
  }
}

/* ---------- AI KEY ---------- */

async function openKeyView() {
  if (job) { say('Still working on the last request. Press "Stop" to end it.'); return; }
  const cfg = await api.aiGetConfig();
  openView('AI KEY', 'only needed for "Describe with AI". Everything else works without one.', (v) => {
    block(v,
      el('p', null, 'Describing uses Google\'s Gemini, because it can listen to audio. Make a key at aistudio.google.com/apikey and paste it here.'),
      el('p', 'quiet', 'The key is kept on this computer, in LEVER_TAG\'s own data folder, and is sent only to Google. Google bills the key\'s account for what you send. Free keys have a daily limit.'));

    const keyField = el('div', 'field inline');
    const keyLabel = el('label', null, 'Key');
    const key = el('input');
    key.type = 'password';
    key.id = 'f-key';
    keyLabel.htmlFor = key.id;
    key.placeholder = cfg.hasKey ? 'a key is saved. Paste a new one to replace it' : 'paste your Gemini key, it starts with AIza';
    key.autocomplete = 'off';
    key.spellcheck = false;
    keyField.append(keyLabel, key);

    const modelField = el('div', 'field inline');
    const modelLabel = el('label', null, 'Model');
    const model = el('select');
    model.id = 'f-model';
    modelLabel.htmlFor = model.id;
    const setModels = (names, current) => {
      model.replaceChildren();
      [...new Set([current, ...names])].filter(Boolean).forEach(n => { const o = el('option', null, n); o.value = n; model.appendChild(o); });
      model.value = current;
    };
    setModels([], cfg.model);
    modelField.append(modelLabel, model);
    const result = el('p', 'quiet', 'To choose another model, press "Ask Google which models this key can use".');
    block(v, keyField, modelField, result);

    const save = button('Save', async () => {
      const res = await api.aiSetConfig({ key: key.value.trim(), model: model.value });
      if (!res.ok) { result.className = 'trouble'; result.textContent = '!! could not save. ' + sentence(tidy(res.error)) + ' Nothing was changed.'; return; }
      state.ai = { hasKey: res.hasKey, model: res.model };
      closeView();
      say(res.hasKey ? 'Saved. "Describe with AI" is ready.' : 'Saved. There is no key yet.');
    }, 'main');
    const test = button('Ask Google which models this key can use', async () => {
      result.className = 'quiet';
      result.textContent = 'Asking Google.';
      const res = await api.aiListModels(key.value);
      if (!res.ok) {
        result.className = 'trouble';
        result.textContent = res.error === 'no-key'
          ? '!! there is no key to check. Paste one in the box above first.'
          : '!! could not check the key. ' + sentence(aiReason(res.error)) + ' Nothing was changed.';
        return;
      }
      setModels(res.models, model.value);
      result.textContent = 'The key works. It can use ' + plural(res.models.length, 'model') + '. Pick one above, then save.';
    });
    const remove = button('Remove the saved key', async () => {
      const res = await api.aiSetConfig({ clearKey: true });
      state.ai.hasKey = !!(res && res.hasKey);
      closeView();
      say('The key was removed from this computer.');
    });
    remove.disabled = !cfg.hasKey;
    block(v, buttons(save, test, remove, button('Leave without saving', closeView)),
      cfg.hasKey ? null : el('p', 'quiet', '"Remove the saved key" turns on once a key has been saved.'));
  });
}

/* ---------- SAVE TABLE ---------- */

function openSaveTable() {
  const save = async (fmt) => {
    const res = await api.exportTags(fmt);
    if (!res.ok) { closeView(); trouble('could not save the table', res.error, 'Your tracks and tags are not affected'); return; }
    if (!res.saved) return; // the save window was closed without choosing a place
    closeView();
    say('Saved ' + plural(res.count, 'track') + ' to ' + baseName(res.saved) + '.');
  };
  openView('SAVE TABLE', 'one row per track, with everything measured and tagged so far.', (v) => {
    block(v,
      el('p', null, 'CSV opens in Excel, Numbers and Google Sheets. JSON is for other programs.'),
      el('p', 'quiet', 'You choose where the file goes. Your audio files are not touched.'),
      buttons(button('Save as CSV', () => save('csv'), 'main'), button('Save as JSON', () => save('json')), button('Back to the tracks', closeView)));
  });
}

/* ---------- ABOUT ---------- */

function openAbout() {
  if (!$('#view').classList.contains('hidden') && $('#view-name').textContent === 'ABOUT') { closeView(); return; }
  if (job) { say('Still working on the last request. Press "Stop" to end it.'); return; }
  openView('ABOUT', 'what this is, who made it and what it sends.', (v) => {
    block(v,
      el('p', null, 'LEVER_TAG ' + state.version),
      el('p', null, 'Shows what is in a music folder, plays it at one loudness, finds duplicates and tags tracks.'),
      el('p', null, 'Made with AI by a working composer and producer, for their own use, and shared so others can use and improve it. It is provided as is. Keep backups of your work.'));
    block(v,
      el('p', null, 'It sends nothing over the internet, with one exception. "Describe with AI" sends a small copy of the tracks you choose, with their name, tempo and key, to Google\'s Gemini service using your own key. "Ask Google which models this key can use" sends only the key, to Google.'));
    block(v,
      el('p', null, 'Licence: Apache 2.0. Free to use, change and share.'),
      el('p', null, 'leverware.org'),
      el('p', null, 'Report a bug on the Issues page at github.com/leverware/lever-tag.'));
    block(v,
      el('p', 'quiet', 'Parts made by others, and their licences:'),
      el('p', null, 'Electron, the frame the program runs in. MIT licence.'),
      el('p', null, 'Chromium and Node.js, inside Electron. BSD-style and MIT licences.'),
      el('p', null, 'Fragment Mono, the typeface. SIL Open Font License 1.1. Its licence file is in renderer/fonts.'));
    block(v, buttons(button('Back to the tracks', closeView, 'main')));
  });
}

/* ---------- start ---------- */

async function addFolder() {
  const r = await api.addFolder();
  if (!r.ok) { trouble('could not add the folder', r.error, 'Nothing was changed'); return; }
  if (r.added) { state.folders = r.folders; await rescan(); }
}

async function rescan() {
  say('Looking through your folders.');
  const res = await api.scan();
  if (!res.ok) { trouble('could not look through the folders', res.error, 'What was listed before is still shown'); return; }
  tracks = res.tracks;
  fileKeys = {};
  tracks.forEach(t => { if (t.audioPath) fileKeys[t.audioPath] = t.audioKey; });
  Object.assign(fileKeys, res.fileKeys);
  [...selected].forEach(id => { if (!trackById(id)) selected.delete(id); });
  if (openId && !trackById(openId)) openId = null;
  render();
  if (res.missing.length) trouble('could not find ' + res.missing.join(', '), 'The drive may be unplugged, or the folder was moved', 'Everything else is listed');
  else say(state.folders.length ? plural(tracks.length, 'track') + ' found in ' + plural(state.folders.length, 'folder') + '.' : '');
}

async function init() {
  const res = await api.state();
  state = res.state;
  initPlayer();

  $('#link-about').addEventListener('click', (ev) => { ev.preventDefault(); openAbout(); });
  $('#btn-add').addEventListener('click', addFolder);
  $('#btn-rescan').addEventListener('click', rescan);
  $('#btn-measure').addEventListener('click', () => runJob('Measuring', targets(t => t.audioPath && !analysisOf(t.audioPath)), false));
  $('#btn-tag').addEventListener('click', () => startTagging(targets(t => { const a = analysisOf(t.audioPath); return t.audioPath && !(a && a.descriptive); })));
  $('#btn-dupes').addEventListener('click', openDuplicates);
  $('#btn-export').addEventListener('click', openSaveTable);
  $('#progress-stop').addEventListener('click', stopJob);
  $('#search').addEventListener('input', (ev) => { searchText = ev.target.value.trim().toLowerCase(); render(); });
  api.onDuplicateProgress((p) => { if (job && job.onProgress) job.onProgress(p); });

  await rescan();
}

init();
