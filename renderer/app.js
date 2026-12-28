/* LEVER_TAG — the window.
   Draws the sections, decodes audio so it can be measured and sent for
   tagging, and plays tracks. It never touches the disk or the network
   itself: everything goes through the global `api` that preload.js exposes.
   File and folder names are untrusted text: they are only ever placed with
   textContent, never as HTML.
   The look and the wording follow the Leverware design language: words
   instead of icons, the brightest tone only on things that can be pressed,
   and errors that say what happened, why, and what is unaffected. */
'use strict';

const ANALYSIS_RATE = 44100;
const UPLOAD_RATE = 16000; // what the AI receives: mono, 16 kHz
const FULL_UPLOAD_SECS = 360;

const $ = (sel) => document.querySelector(sel);

let state = { tracks: [], files: {}, settings: {}, ai: { hasKey: false, model: '' }, version: '' };
let tracks = [];            // the list: { id, path, title, key, missing, writable }
let sortKey = '', sortDir = 1; // '' keeps the order the tracks were added in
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
  if (/ENOENT|no such file/i.test(msg)) return 'The file is no longer where it was. It may have been moved or renamed';
  if (/EACCES|EPERM/i.test(msg)) return 'This computer did not allow the file to be read';
  return tidy(msg);
}

/* The likely reason, in plain words, when the AI did not answer. */
function aiReason(msg) {
  msg = String(msg || '');
  if (/not accepted|answered 40[13]|API key/i.test(msg)) return 'Google did not accept the key. Check it under "AI key"';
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
  $('#progress-fill').style.width = (total ? Math.max(1, Math.round(done / total * 100)) : 0) + '%';
}
function hideProgress() { $('#progress').classList.add('hidden'); }

/* ---------- data ---------- */

/* A tag as a person writes it: "neo-classical" is shown as "Neo-Classical". */
let wordNames = {};
const plainWord = (id) => String(id || '').replace(/-/g, ' ');
const word = (kind, id) => (id && wordNames[kind] && wordNames[kind][id]) || plainWord(id);
const words = (kind, ids) => (ids || []).map(id => word(kind, id));

function trackById(id) { return tracks.find(t => t.id === id) || null; }

/* What is known about a track, if its file has not changed on disk since. */
function recordOf(t) {
  const rec = t && state.files[t.path];
  return rec && (t.missing || rec.key === t.key) ? rec : null;
}
function analysisOf(t) { const rec = recordOf(t); return rec && rec.analysis ? rec.analysis : null; }
function tagsOf(t) { const a = analysisOf(t); return a && a.descriptive ? a.descriptive : null; }

function searchBlob(t) {
  const a = analysisOf(t);
  const d = a && a.descriptive;
  return [t.title, a && a.key, a && a.camelot, a && a.tags.join(' '), d && d.description, d && d.emotions.join(' '), d && d.vocals,
    d && word('genres', d.genre), d && words('moods', d.moods).join(' '), d && words('useCases', d.useCases).join(' '), d && words('instruments', d.instruments).join(' ')]
    .filter(Boolean).join(' ').toLowerCase();
}

function visibleTracks() {
  const terms = searchText.split(/[\s,]+/).filter(Boolean);
  let list = tracks;
  if (terms.length) list = list.filter(t => { const blob = searchBlob(t); return terms.every(term => blob.includes(term)); });
  if (!sortKey) return list;
  const val = (t) => {
    const a = analysisOf(t) || {};
    switch (sortKey) {
      case 'bpm': return a.bpm || 0;
      case 'key': return a.camelot ? parseInt(a.camelot, 10) * 2 + (a.camelot.endsWith('B') ? 1 : 0) : 99;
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

/* The tracks a button above the table applies to: the ticked ones, or
   every track shown. */
function targets() {
  return selected.size ? tracks.filter(t => selected.has(t.id)) : visibleTracks();
}

function takeList(res) {
  tracks = res.tracks;
  [...selected].forEach(id => { if (!trackById(id)) selected.delete(id); });
  if (openId && !trackById(openId)) openId = null;
}

/* ---------- TRACKS ---------- */

const COLS = [
  { key: 'pick', label: '' },
  { key: 'play', label: '' },
  { key: 'title', label: 'TRACK', sort: true },
  { key: 'bpm', label: 'BPM', sort: true },
  { key: 'key', label: 'KEY', sort: true },
  { key: 'len', label: 'LENGTH', sort: true },
  { key: 'genre', label: 'GENRE', sort: true },
  { key: 'moods', label: 'MOODS' },
  { key: 'saved', label: 'IN FILE' }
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
  const rec = recordOf(t);
  const a = analysisOf(t);
  const d = a && a.descriptive;
  const isLoaded = t.path === player.path;
  const row = el('div', 'trow' + (t.id === openId ? ' chosen' : ''));

  const pick = el('div', 'cell c-pick');
  const cb = el('input');
  cb.type = 'checkbox';
  cb.checked = selected.has(t.id);
  cb.setAttribute('aria-label', 'Tick ' + t.title);
  cb.dataset.focus = 'tick:' + t.id;
  cb.addEventListener('change', () => { cb.checked ? selected.add(t.id) : selected.delete(t.id); updateButtons(); renderHead(); });
  pick.appendChild(cb);

  const play = el('div', 'cell c-play');
  if (!t.missing) {
    const isPlaying = isLoaded && !$('#audio').paused;
    const b = button(isPlaying ? '||' : '>', () => playPath(t.path, t.title));
    b.title = isPlaying ? 'Pause' : 'Play';
    b.setAttribute('aria-label', (isPlaying ? 'Pause ' : 'Play ') + t.title);
    b.dataset.focus = 'play:' + t.id;
    play.appendChild(b);
  }

  const title = el('div', 'cell c-title');
  const name = button(t.title, () => { openId = openId === t.id ? null : t.id; render(); }, 'link');
  name.dataset.focus = 'name:' + t.id;
  name.title = t.path + '\nPress to see and change its tags.';
  title.appendChild(name);
  if (t.missing) title.appendChild(el('span', 'quiet', '  not found'));
  else if (a && a.aiError && !d) title.appendChild(el('span', 'quiet', '  not tagged, see why'));

  const cell = (key, text) => el('div', 'cell c-' + key + (isLoaded && key !== 'genre' && key !== 'moods' ? ' live' : ''), text || '-');
  row.append(pick, play, title,
    cell('bpm', a && a.bpm ? String(Math.round(a.bpm)) : ''),
    cell('key', a ? a.key.replace(' major', '').replace(' minor', 'm') + ' ' + a.camelot : ''),
    cell('len', a ? fmtTime(a.duration) : ''),
    el('div', 'cell c-genre', d && d.genre ? word('genres', d.genre) : '-'),
    el('div', 'cell c-moods', d && d.moods.length ? words('moods', d.moods).join(', ') : '-'),
    el('div', 'cell c-saved quiet', rec && rec.written ? 'yes' : '-'));
  return row;
}

function updateButtons() {
  const n = selected.size;
  const none = !tracks.length;
  $('#btn-add').className = none ? 'main' : '';
  $('#btn-tag').className = none ? '' : 'main';
  $('#btn-tag').textContent = n ? 'Tag ' + n + ' ticked with AI' : 'Tag with AI';
  $('#btn-save').textContent = n ? 'Save tags of ' + n + ' ticked' : 'Save tags';
  $('#btn-remove').textContent = n ? 'Take ' + n + ' ticked off the list' : 'Take off the list';
  ['#btn-tag', '#btn-save', '#search'].forEach(id => { $(id).disabled = none; });
  $('#btn-remove').disabled = !n;
  $('#btn-key').textContent = state.ai.hasKey ? 'AI key' : 'Add your AI key';
  const note = $('#tracks-note');
  note.replaceChildren();
  if (none) {
    note.appendChild(el('span', null, '"Tag with AI" and "Save tags" turn on once there is a track in the list.'));
  } else {
    note.appendChild(el('span', null, state.ai.hasKey
      ? '"Tag with AI" sends a small copy of each track to Google with your own key, and Google bills that key. "Take off the list" turns on when tracks are ticked.'
      : '"Tag with AI" needs your own Gemini key from Google first: press "Add your AI key". "Take off the list" turns on when tracks are ticked.'));
  }
}

function renderRows() {
  const list = visibleTracks();
  const rows = $('#rows');
  rows.replaceChildren(...list.map(buildRow));
  if (list.length) return;
  const empty = el('div', 'empty');
  if (!tracks.length) {
    empty.appendChild(el('p', null, 'Nothing here yet. Three steps:'));
    empty.appendChild(el('p', null, '1. Add your own Gemini key from Google, once.' + (state.ai.hasKey ? ' Done.' : '')));
    empty.appendChild(el('p', null, '2. Add tracks, or drop files or a folder anywhere on this window. With a folder, you choose what to leave out.'));
    empty.appendChild(el('p', null, '3. Press "Tag with AI". Check what comes back, change what is wrong, then save the tags as a table or into the files.'));
    const row = buttons(state.ai.hasKey ? null : button('Add your AI key', openKeyView), button('Add tracks', () => addTracks('files')), button('Add a folder', () => addTracks('folder')));
    row.style.marginTop = '12px';
    empty.appendChild(row);
  } else {
    empty.textContent = 'No track matches "' + searchText + '". Clear the "Show only" box to see them all.';
  }
  rows.appendChild(empty);
}

/* Redrawing replaces the buttons, so put keyboard focus back on the one
   that had it. */
function render() {
  const had = document.activeElement && document.activeElement.dataset.focus;
  renderHead();
  renderRows();
  updateButtons();
  renderTrack();
  if (had) {
    const again = [...document.querySelectorAll('[data-focus]')].find(n => n.dataset.focus === had);
    if (again && !again.disabled) again.focus();
  }
}

/* ---------- TRACK: one track's tags ---------- */

const NOTE_TEXT = {
  octave_disagreement: (a) => 'The AI heard the tempo at half or double this value. The other reading is ' + a.bpmAlt + ' BPM.',
  relative_key_disagreement: (a) => 'The AI heard a closely related key, ' + (a.descriptive && a.descriptive.keyEstimate) + '.',
  mode_disagreement: (a) => 'The AI heard the same root in the other mode, ' + (a.descriptive && a.descriptive.keyEstimate) + '.',
  filename_bpm_mismatch: (a) => 'The tempo in the file name differs from the measured one, ' + a.bpmAlt + ' BPM. The name was trusted.',
  low_confidence_bpm: () => 'The tempo measurement is uncertain. Worth a listen.',
  low_confidence_key: () => 'The key measurement is uncertain. Worth a listen.',
  energy_disagreement: () => 'The AI\'s energy level does not match how strong the track measures. Worth a listen.',
  vocab_rejection: () => 'The AI suggested a word outside the lists. It was left out.'
};

function renderTrack() {
  const sec = $('#sec-track');
  const t = openId && trackById(openId);
  sec.classList.toggle('hidden', !t);
  const panel = $('#track-panel');
  panel.replaceChildren();
  if (!t) return;
  const rec = recordOf(t);
  const a = analysisOf(t);
  const d = a && a.descriptive;

  const top = block(panel, el('p', null, t.title));
  if (t.missing) {
    top.appendChild(el('p', 'quiet', 'The file was not found where it was. It may have been moved or renamed, or its drive is unplugged. Its tags are kept.'));
  } else {
    const link = button(baseName(t.path), () => api.show(t.path), 'link');
    link.title = t.path + '\nPress to show it in its folder.';
    top.appendChild(link);
  }

  if (a) {
    block(panel,
      pair('Tempo', a.bpm ? Math.round(a.bpm * 10) / 10 + ' BPM' + (a.bpmSource === 'filename' ? ', from the name' : '') : '-'),
      pair('Key', a.key + ', ' + a.camelot + (a.keySource === 'ai' ? ', heard by the AI' : '')),
      pair('Length', fmtTime(a.duration)),
      el('p', 'quiet', 'Tempo and key are measured on this computer, not guessed by the AI.'));
  }

  if (d) {
    const list = (v) => (v && v.length ? v.join(', ') : '-');
    block(panel,
      d.description ? el('p', null, d.description) : null,
      pair('Genre', list([word('genres', d.genre)].concat(words('subgenres', d.subgenres)).filter(Boolean))),
      pair('Moods', list(words('moods', d.moods))),
      pair('Emotions', list(words('emotions', d.emotions))),
      pair('Instruments', list(words('instruments', d.instruments))),
      pair('Lead', word('instruments', d.leadInstrument) || '-'),
      pair('Vocals', plainWord(d.vocals) || '-'),
      pair('Energy', plainWord(d.energyLevel) || '-'),
      pair('Tempo feel', plainWord(d.tempoFeel) || '-'),
      pair('Use cases', list(words('useCases', d.useCases))),
      pair('Scenes', list(words('', d.sceneKeywords))),
      pair('Dynamics', list(words('', d.dynamics))),
      el('p', 'quiet', (d.modelId === 'manual' ? 'Changed by hand.' : 'Tagged by ' + d.modelId + '.') +
        (rec && rec.written ? ' These tags are inside the file.' : ' Not written into the file.')));
  } else {
    block(panel, el('p', 'quiet', 'No tags yet. Press "Tag with AI".'));
  }

  if (a && (a.flags.some(f => NOTE_TEXT[f]) || a.aiError)) {
    const notes = block(panel);
    if (a.aiError) notes.appendChild(el('p', 'trouble', '!! the AI did not tag this track. ' + sentence(aiReason(a.aiError)) + ' Nothing else is affected.'));
    a.flags.filter(f => NOTE_TEXT[f]).forEach(f => notes.appendChild(el('p', 'quiet', NOTE_TEXT[f](a))));
  }

  const tag = button(d ? 'Tag again with AI' : 'Tag with AI', () => startTagging([t]));
  const change = button(d ? 'Change tags' : 'Write tags by hand', () => openTagEditor(t));
  tag.disabled = change.disabled = t.missing;
  block(panel, buttons(tag, change,
    button('Take off the list', () => removeTracks([t])),
    button('Close', () => { openId = null; render(); })));
}

/* ---------- decoding, measuring and preparing what the AI hears ---------- */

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

/* Measure one file's tempo, key and length on this computer and store the
   result; with `withAi`, also send a small copy to be described. */
async function measure(path, withAi, step) {
  step = step || (() => {});
  step('Reading the file', 0.05);
  const read = await api.readAudio(path);
  if (!read.ok) throw new Error(read.error);
  step('Measuring tempo and key', 0.15);
  const buf = await decodeAt(read.data, ANALYSIS_RATE);
  const channels = [];
  for (let c = 0; c < Math.min(2, buf.numberOfChannels); c++) channels.push(new Float32Array(buf.getChannelData(c)));
  const dsp = await runDsp(channels, ANALYSIS_RATE);
  if (withAi) step('Making the small copy for Google', 0.4);
  const upload = withAi ? await prepareUpload(read.data) : null;
  if (withAi) step('Sent to Google, waiting for the tags', 0.5, true);
  const res = await api.saveAnalysis({ path, dsp, upload });
  if (!res.ok) throw new Error(res.error);
  state.files[path] = res.record;
  return res;
}


/* ---------- tagging ---------- */

async function runJob(list) {
  job = { cancel: false };
  say('');
  const problems = [];
  let done = 0, aiFailsInARow = 0, stoppedEarly = false;
  for (const t of list) {
    if (job.cancel) break;
    // The bar moves with each step of each track. How long Google takes is
    // not known ahead, so that step counts the seconds in words instead.
    const head = 'Tagging ' + (done + 1) + ' of ' + list.length + ', ' + t.title + '. ';
    let ticking = null;
    const step = (what, part, wait) => {
      clearInterval(ticking);
      const show = (extra) => showProgress(head + what + (extra || '') + '.', done + part, list.length);
      show();
      if (!wait) return;
      const since = Date.now();
      ticking = setInterval(() => show(', ' + Math.round((Date.now() - since) / 1000) + ' s so far'), 1000);
    };
    try {
      const res = await measure(t.path, true, step).finally(() => clearInterval(ticking));
      if (res.aiError) {
        problems.push('the AI did not tag "' + t.title + '". ' + sentence(aiReason(res.aiError)) + ' Nothing else is affected.');
        aiFailsInARow++;
      } else aiFailsInARow = 0;
    } catch (e) {
      if (e.message === 'no-key') { job = null; hideProgress(); openKeyView(); return; }
      problems.push('could not tag "' + t.title + '". ' + sentence(reasonFor(e)) + ' Nothing else is affected.');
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
  const good = done - problems.length;
  const summary = (stopped ? 'Stopped. ' : '') + plural(good, 'track') + ' tagged.' +
    (good ? ' Press a name to check its tags, then "Save tags".' : '');
  if (!problems.length) { say(summary); return; }
  if (problems.length === 1 && !stoppedEarly) { trouble(problems[0]); return; }
  openView('PROBLEMS', 'what went wrong just now. Everything not listed here went through.', (v) => {
    const b = block(v, el('p', null, (stopped ? 'Stopped. ' : '') + plural(good, 'track') + ' tagged. ' + plural(problems.length, 'track') + ' had a problem.'));
    if (stoppedEarly) b.appendChild(el('p', 'trouble', '!! stopped after three AI failures in a row. The key, the model or the internet connection is the likely reason. The remaining tracks were not sent.'));
    const listBox = block(v);
    problems.forEach(p => listBox.appendChild(el('p', 'trouble', '!! ' + p)));
    block(v, buttons(button('Back to the tracks', closeView, 'main'), stoppedEarly ? button('Check the AI key', openKeyView) : null));
  });
}

/* Sending audio away cannot be taken back, so say exactly what will go
   where, and name the buttons for what they do. */
async function startTagging(list) {
  if (job) { say('Still working on the last request. Press "Stop" to end it.'); return; }
  const cfg = await api.aiGetConfig();
  if (!cfg.hasKey) { openKeyView(); return; }
  const missing = list.filter(t => t.missing).length;
  list = list.filter(t => !t.missing);
  // With nothing ticked, tracks that already have tags are left alone.
  const already = selected.size || list.length === 1 ? 0 : list.filter(t => tagsOf(t)).length;
  if (already) list = list.filter(t => !tagsOf(t));
  if (!list.length) {
    say(already ? 'Every track shown already has tags. Tick tracks to tag them again.' : 'There is nothing to tag. The files of these tracks were not found.');
    return;
  }
  const again = list.filter(t => tagsOf(t));
  const byHand = again.filter(t => tagsOf(t).modelId === 'manual').length;
  openView('SEND TO GOOGLE', 'check what will be sent before it goes.', (v) => {
    block(v,
      el('p', null, 'A small copy of ' + (list.length === 1 ? '"' + list[0].title + '"' : plural(list.length, 'track')) +
        ' will be sent to Google\'s Gemini service (' + cfg.model + '), which listens and sends back a description and tags.'),
      el('p', null, 'What goes to Google for each track: that copy of the audio, the track\'s name as taken from the file name, and its length. With them go the fixed instructions and word lists that tell Gemini how to answer. Nothing else: no file paths, no other tags, and not the measured tempo or key.'),
      el('p', 'quiet', 'The copy is mono and low quality, made for this purpose. A track over six minutes is sent as three excerpts. Your files are not changed.'),
      el('p', null, 'Google handles audio differently for free and paid keys. With a free key, Google may use what you send to improve its products. Check Google\'s terms for your key before you send unreleased music: ai.google.dev/gemini-api/terms'),
      el('p', null, 'Send only music you are allowed to share. Client work and co-written tracks may need the other people\'s agreement first.'),
      el('p', 'quiet', 'It uses your own key, and Google bills that key\'s account. Free keys have a daily limit. Prices depend on the model and change, so check Google\'s price list.'),
      already ? el('p', 'quiet', plural(already, 'track') + ' already ' + (already === 1 ? 'has' : 'have') + ' tags and will not be sent. Tick tracks to tag them again.') : null,
      missing ? el('p', 'quiet', plural(missing, 'track') + ' could not be found on disk and will not be sent.') : null,
      again.length ? el('p', null, (again.length === 1 ? 'This track already has tags' : plural(again.length, 'track') + ' already have tags') + '. The new ones will replace them' +
        (byHand ? ', including changes you made by hand' : '') + '.') : null);
    block(v, buttons(
      button('Send ' + plural(list.length, 'track') + ' to Google', () => { closeView(); runJob(list); }, 'main'),
      button('Do not send', closeView)));
  });
}

/* ---------- changing tags by hand ---------- */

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
      const b = button(o ? plainWord(o) : 'not set', () => { pick.value = o; draw(o); }, pick.value === o ? 'picked' : '');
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
  if (t.missing) { trouble('could not find "' + t.title + '"', 'The file may have been moved or renamed, or its drive is unplugged', 'Its tags are kept'); return; }
  if (!analysisOf(t)) {
    say('Measuring ' + t.title + ' first.');
    try { await measure(t.path, false); } catch (e) {
      trouble('could not measure "' + t.title + '"', reasonFor(e), 'Nothing else is affected');
      return;
    }
    say('');
  }
  const d = analysisOf(t).descriptive || {};
  const v = editorVocab;
  const plain = (ids) => ids.map(id => ({ id, name: plainWord(id) }));
  const sets = {};
  ['subgenres', 'moods', 'emotions', 'instruments', 'useCases', 'dynamics'].forEach(k => { sets[k] = new Set(d[k] || []); });

  openView('TAGS', 'for "' + t.title + '". Change anything the AI got wrong. The same word lists it chooses from.', (panel) => {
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
    sceneInput.value = (d.sceneKeywords || []).map(plainWord).join(', ');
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
      const res = await api.saveTags({ path: t.path, tags: {
        genre: genre.sel.value, energyLevel: energy.pick.value, tempoFeel: feel.pick.value, vocals: vocals.pick.value,
        leadInstrument: lead.sel.value, subgenres: [...sets.subgenres], moods: [...sets.moods], emotions: [...sets.emotions],
        instruments: [...sets.instruments], useCases: [...sets.useCases], dynamics: [...sets.dynamics],
        sceneKeywords: sceneInput.value.split(','), description: descInput.value
      } });
      if (!res.ok) { trouble('could not save the tags', res.error, 'What you picked is still on screen'); return; }
      state.files[t.path] = res.record;
      closeView();
      say(res.record.analysis.descriptive ? 'Tags saved for ' + t.title + '.' : 'Tags cleared for ' + t.title + '.');
    }, 'main');
    block(panel, buttons(save, button('Leave without saving', closeView)),
      el('p', 'quiet', 'This changes LEVER_TAG\'s own list only. To put the tags into a table or into the files, press "Save tags" afterwards.'));
  });
}

/* ---------- LISTEN ---------- */

const player = { path: '', title: '', token: 0 };

function setSeekFill() {
  const seek = $('#pl-seek');
  seek.style.setProperty('--fill', (Number(seek.value) / 10) + '%');
}

function nothingPlaying() {
  const audio = $('#audio');
  audio.pause();
  audio.removeAttribute('src');
  audio.load(); // lets go of the file, so it can be written to
  player.path = '';
  player.token++;
  $('#pl-title').textContent = 'Nothing is playing. Press > beside a track.';
  $('#pl-title').className = 'quiet';
  $('#pl-toggle').disabled = true;
  $('#pl-toggle').textContent = '>';
  $('#pl-seek').disabled = true;
  $('#pl-seek').value = '0';
  $('#pl-time').textContent = $('#pl-dur').textContent = '0:00';
  setSeekFill();
}

async function playPath(path, title) {
  const audio = $('#audio');
  if (player.path === path && audio.hasAttribute('src')) {
    audio.paused ? audio.play() : audio.pause();
    return;
  }
  const token = ++player.token;
  audio.pause();
  player.path = path;
  player.title = title;
  try {
    const res = await api.audioUrl(path);
    if (!res.ok) throw new Error(res.error);
    if (token !== player.token) return;
    $('#pl-title').className = 'live';
    $('#pl-title').textContent = title;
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
  const toggle = () => { if (audio.hasAttribute('src')) audio.paused ? audio.play() : audio.pause(); };
  const sync = () => {
    $('#pl-toggle').textContent = audio.paused ? '>' : '||';
    $('#pl-toggle').setAttribute('aria-label', audio.paused ? 'Play' : 'Pause');
    if ($('#view').classList.contains('hidden')) render();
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
    if (!audio.hasAttribute('src')) return;
    const title = player.title;
    nothingPlaying();
    trouble('could not play "' + title + '"', 'The file may be damaged, or in a format that cannot be played', 'Nothing else is affected');
    render();
  });
  seek.addEventListener('input', () => { seeking = true; setSeekFill(); });
  seek.addEventListener('change', () => {
    if (audio.duration) audio.currentTime = Number(seek.value) / 1000 * audio.duration;
    seeking = false;
  });
  $('#pl-toggle').addEventListener('click', toggle);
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
  else $('#progress-text').textContent = 'Stopping after this one.';
}

/* ---------- AI KEY ---------- */

async function openKeyView() {
  if (job) { say('Still working on the last request. Press "Stop" to end it.'); return; }
  const cfg = await api.aiGetConfig();
  openView('AI KEY', 'your own key for Google\'s Gemini, the service that listens to the tracks.', (v) => {
    block(v,
      el('p', null, 'Tagging uses Google\'s Gemini, because it can listen to audio. Make a key at aistudio.google.com/apikey, signed in with a Google account, and paste it here.'),
      el('p', 'quiet', 'The key is kept on this computer, in LEVER_TAG\'s own data folder, and is sent only to Google. Google bills the key\'s account for what you send. Free keys have a daily limit.'),
      el('p', 'quiet', 'Google handles audio differently for free and paid keys. Check Google\'s terms for your key before you send unreleased music: ai.google.dev/gemini-api/terms'));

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
      say(res.hasKey ? 'Saved. "Tag with AI" is ready.' : 'Saved. There is no key yet.');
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

/* ---------- SAVE TAGS ---------- */

const WRITTEN_FIELDS = 'Genre, tempo, key, moods and the description (as the comment) go into the fields most programs read. ' +
  'The other tags go in as named fields: subgenre, emotions, energy, tempo feel, instruments, vocals, use cases, scenes, dynamics and keywords.';

/* Three ways out: a table, tagged copies, or into the files themselves. */
function openSave() {
  if (job) { say('Still working on the last request. Press "Stop" to end it.'); return; }
  const list = targets();
  const tagged = list.filter(t => tagsOf(t) && !t.missing);
  const canWrite = tagged.filter(t => t.writable);
  const cannot = tagged.length - canWrite.length;
  const lost = list.filter(t => tagsOf(t) && t.missing).length;
  const scope = selected.size ? 'the ' + plural(list.length, 'ticked track') : plural(list.length, 'track') + ' shown';

  openView('SAVE TAGS', 'take the tags out of LEVER_TAG: as a table, in tagged copies, or inside your files.', (v) => {
    block(v,
      el('p', null, tagged.length
        ? (tagged.length === list.length ? (list.length === 1 ? 'The track' : 'All ' + list.length + ' tracks') : tagged.length + ' of the ' + list.length + ' tracks') +
          (selected.size ? ' ticked ' : ' shown ') + (tagged.length === 1 ? 'has' : 'have') + ' tags.'
        : 'None of ' + scope + ' ' + (list.length === 1 ? 'has' : 'have') + ' tags yet. Press "Tag with AI" first.'),
      lost ? el('p', 'quiet', plural(lost, 'tagged track') + ' could not be found on disk. ' + (lost === 1 ? 'It goes' : 'They go') + ' into a table, but cannot be written to.') : null);

    const table = async (fmt) => {
      const res = await api.saveTable(fmt, list.filter(t => tagsOf(t)).map(t => t.path));
      if (!res.ok) { closeView(); trouble('could not save the table', res.error, 'Your tracks and tags are not affected'); return; }
      if (!res.saved) return; // the save window was closed without choosing a place
      closeView();
      say('Saved ' + plural(res.count, 'track') + ' to ' + baseName(res.saved) + '.');
    };
    const csv = button('Save a CSV table', () => table('csv'), 'main');
    const json = button('Save a JSON file', () => table('json'));
    csv.disabled = json.disabled = !list.some(t => tagsOf(t));
    block(v,
      el('p', null, 'A table. One row per track, one column per kind of tag.'),
      el('p', 'quiet', 'CSV opens in Excel, Numbers and Google Sheets, and is what most libraries take for bulk uploads. JSON is for other programs. You choose where it goes. Your audio files are not touched.'),
      buttons(csv, json));

    const copies = button('Make tagged copies of ' + plural(canWrite.length, 'track'), () => writeCopies(canWrite));
    const into = button('Write tags into ' + plural(canWrite.length, 'file'), () => confirmOriginals(canWrite));
    copies.disabled = into.disabled = !canWrite.length;
    block(v,
      el('p', null, 'Tagged copies. A copy of each track, with the tags inside it, goes into a folder you pick.'),
      el('p', 'quiet', 'Your own files are only read. A file with the same name already in that folder is never replaced.'),
      buttons(copies));
    block(v,
      el('p', null, 'Into your files. The tags are written inside the files themselves.'),
      el('p', 'quiet', 'This changes your files, so it asks once more before it starts.'),
      buttons(into));
    block(v,
      el('p', 'quiet', 'Tags can be written into WAV, AIFF, MP3 and FLAC files. ' + WRITTEN_FIELDS),
      cannot ? el('p', 'quiet', plural(cannot, 'tagged track') + ' ' + (cannot === 1 ? 'is' : 'are') + ' M4A or OGG, which this version cannot write into. ' + (cannot === 1 ? 'It goes' : 'They go') + ' into a table only.') : null,
      !canWrite.length ? el('p', 'quiet', 'The buttons that are off turn on once a track that can be written into has tags.') : null,
      buttons(button('Back to the tracks', closeView)));
  });
}

async function writeCopies(list) {
  const res = await api.pickFolder();
  if (!res.ok) { trouble('could not open the folder window', res.error, 'Nothing was written'); return; }
  if (!res.folder) return;
  runWrite('copies', list, res.folder);
}

/* Changing someone's own files is confirmed first: what will change, what
   will not, and buttons named for what they do. */
function confirmOriginals(list) {
  openView('WRITE INTO YOUR FILES', 'check what will change before it does.', (v) => {
    block(v,
      el('p', null, plural(list.length, 'file') + ' of yours will be changed: ' + (list.length === 1 ? '"' + baseName(list[0].path) + '"' : 'the files of the tracks with tags') + '.'),
      el('p', null, 'The sound is not touched. Each file is rebuilt beside the original with the tags added, the sound in the new one is compared with the original byte for byte, and only then does it take the original\'s place.'),
      el('p', null, 'What is replaced: a genre, tempo, key, mood or comment already in the file. What is kept: title, artist, artwork and everything else.'),
      el('p', 'quiet', 'LEVER_TAG cannot take this back afterwards. If you want your files left exactly as they are, make tagged copies instead. A track that is playing here is stopped first.'));
    block(v, buttons(
      button('Write tags into ' + plural(list.length, 'file'), () => runWrite('originals', list, null), 'main'),
      button('Leave my files as they are', closeView)));
  });
}

async function runWrite(where, list, folder) {
  if (job) return;
  if (where === 'originals') { nothingPlaying(); }
  let text, fill;
  openView(where === 'copies' ? 'MAKING TAGGED COPIES' : 'WRITING INTO YOUR FILES', 'each file is checked after it is written.', (v) => {
    text = el('p', null, 'Starting.');
    const bar = el('div', 'bar');
    fill = el('span');
    bar.appendChild(fill);
    block(v, text, bar, buttons(button('Stop', stopJob)));
  });
  closeCurrentView = null; // Escape stops the work; it does not leave the view
  job = { cancel: false, stop: () => { text.textContent = 'Stopping after this file.'; api.stopWriting(); }, onProgress: (p) => {
    if (job.cancel) return;
    text.textContent = 'File ' + Math.min(p.done + 1, p.total) + ' of ' + p.total + '.';
    fill.style.width = Math.round(p.done / p.total * 100) + '%';
  } };
  const res = await api.writeTags({ where, paths: list.map(t => t.path), folder });
  job = null;
  if (!res.ok) {
    closeView();
    trouble('could not write the tags', res.error, where === 'copies' ? 'Your files were only read' : 'No file was changed');
    return;
  }
  state.files = res.files;
  takeList(res);
  const good = res.results.filter(r => r.ok);
  const bad = res.results.filter(r => !r.ok);
  const left = list.length - res.results.length;
  openView('DONE', where === 'copies' ? 'the tagged copies.' : 'your files.', (v) => {
    block(v,
      el('p', null, (res.stopped ? 'Stopped. ' : '') + (where === 'copies'
        ? plural(good.length, 'tagged copy').replace('copys', 'copies') + ' made in "' + baseName(folder) + '". Your own files were only read.'
        : 'Tags written into ' + plural(good.length, 'file') + '. The sound in each was checked and is unchanged.')),
      left ? el('p', 'quiet', plural(left, 'file') + ' not reached before the stop. ' + (left === 1 ? 'It was' : 'They were') + ' left as ' + (left === 1 ? 'it was' : 'they were') + '.') : null,
      buttons(button('Back to the tracks', closeView, 'main')));
    if (bad.length) {
      const box = block(v);
      bad.forEach(r => box.appendChild(el('p', 'trouble', '!! could not write "' + baseName(r.path) + '": ' + sentence(tidy(r.error)) +
        (where === 'copies' ? ' No copy was made of it.' : ' The file is as it was.'))));
    }
  });
}

/* ---------- ABOUT ---------- */

function openAbout() {
  if (!$('#view').classList.contains('hidden') && $('#view-name').textContent === 'ABOUT') { closeView(); return; }
  if (job) { say('Still working on the last request. Press "Stop" to end it.'); return; }
  openView('ABOUT', 'what this is, who made it and what it sends.', (v) => {
    block(v,
      el('p', null, 'LEVER_TAG ' + state.version),
      el('p', null, 'Tags your tracks for sync and library work, using Google\'s Gemini with your own key.'),
      el('p', null, 'Made with AI by a working composer and producer, for their own use, and shared so others can use and improve it. It is provided as is. Keep backups of your work.'));
    block(v,
      el('p', null, 'It sends nothing over the internet, with one exception. "Tag with AI" sends a small copy of the audio of the tracks you choose, with each one\'s name (from the file name) and length, to Google\'s Gemini service using your own key. "Ask Google which models this key can use" sends only the key, to Google.'),
      el('p', null, 'It changes your audio files only when you press "Write tags into your files" and confirm. Otherwise they are only read.'));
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

/* ---------- the list ---------- */

function sayAdded(res) {
  const parts = [res.added ? plural(res.added, 'track') + ' added.' : 'No new tracks were added.'];
  if (res.already) parts.push(plural(res.already, 'track') + ' ' + (res.already === 1 ? 'was' : 'were') + ' already in the list.');
  if (res.leftOut) parts.push(plural(res.leftOut, 'file') + ' left out by your words.');
  if (res.other) parts.push(plural(res.other, 'file') + ' ' + (res.other === 1 ? 'is' : 'are') + ' not audio and ' + (res.other === 1 ? 'was' : 'were') + ' left out.');
  if (!res.added && !res.already && !res.leftOut && !res.other) parts.push('No audio was found there. WAV, AIFF, MP3, FLAC, M4A and OGG files can be added.');
  say(parts.join(' '));
}

/* What came back from picking or dropping: either tracks already added
   (files picked one by one), or a folder's contents waiting for the
   person to say what to leave out. */
function takeAdded(res) {
  if (!res.ok) { trouble('could not add the tracks', res.error, 'Nothing was changed'); return; }
  if (res.added === null) return; // the window was closed without choosing
  if (res.ask) { openAddView(res); return; }
  if (closeCurrentView) closeView();
  takeList(res);
  render();
  sayAdded(res);
}

/* A folder often holds more than finished tracks. Everyone names stems
   and premasters their own way, so the person says which words mean
   "leave this out", and sees the count before anything is added. */
function openAddView(res) {
  if (!res.count) {
    if (closeCurrentView) closeView();
    say('No audio was found there. WAV, AIFF, MP3, FLAC, M4A and OGG files can be added.');
    return;
  }
  openView('ADD TRACKS', 'choose what to leave out before the tracks go on the list.', (v) => {
    block(v,
      el('p', null, plural(res.count, 'audio file') + ' found.'),
      el('p', 'quiet', 'Stems, premasters and alternate versions cost the same to tag as finished tracks. If you name them in a regular way, type the words you use and files with those words are left out. Nothing happens to the files themselves.'));

    const field = el('div', 'field');
    const label = el('label', null, 'Leave out files whose name or folder has one of these words. Commas between them. Leave empty to add everything.');
    const input = el('input');
    input.type = 'text';
    input.id = 'f-leave-out';
    label.htmlFor = input.id;
    input.placeholder = 'stems, premaster, PM, instrumental';
    input.value = res.words || '';
    input.spellcheck = false;
    field.append(label, input);
    const count = el('p', null, '');
    const examples = el('p', 'quiet', '');
    const add = button('', async () => takeAdded(await api.addFound(input.value)), 'main');
    block(v, field, count, examples,
      el('p', 'quiet', 'A word counts where it starts a word in the name, in capitals or not. "PM" leaves out "Song PM.wav" but not "Song 120bpm.wav". Your words are remembered for next time.'));
    block(v, buttons(add, button('Add nothing', closeView)));

    let turn = 0;
    const update = async () => {
      const mine = ++turn;
      const r = await api.sift(input.value);
      if (mine !== turn || !r.ok) return;
      count.textContent = r.out
        ? plural(r.out, 'file') + ' left out, ' + plural(r.keep, 'track') + ' to add.'
        : (input.value.trim() ? 'No file has these words. ' : 'Nothing is left out. ') + plural(r.keep, 'track') + ' to add.';
      examples.textContent = r.out ? 'Left out: ' + r.examples.join(', ') + (r.out > r.examples.length ? ', and ' + (r.out - r.examples.length) + ' more.' : '.') : '';
      add.textContent = 'Add ' + plural(r.keep, 'track');
      add.disabled = !r.keep;
    };
    input.addEventListener('input', update);
    input.addEventListener('keydown', (ev) => { if (ev.key === 'Enter' && !add.disabled) add.click(); });
    update();
  });
}

async function addTracks(what) {
  if (job) { say('Still working on the last request. Press "Stop" to end it.'); return; }
  takeAdded(await api.pick(what));
}

async function removeTracks(list) {
  if (job) { say('Still working on the last request. Press "Stop" to end it.'); return; }
  if (list.some(t => t.path === player.path)) nothingPlaying();
  const res = await api.removeTracks(list.map(t => t.path));
  takeList(res);
  render();
  say(plural(list.length, 'track') + ' taken off the list. ' + (list.length === 1 ? 'Its file was' : 'Their files were') + ' not touched, and adding ' + (list.length === 1 ? 'it' : 'them') + ' again brings the tags back.');
}

/* ---------- start ---------- */

async function init() {
  const res = await api.state();
  state = res.state;
  tracks = state.tracks;
  const lists = await api.getVocab();
  if (lists.ok) {
    editorVocab = lists.vocab;
    ['genres', 'subgenres', 'moods', 'emotions', 'instruments', 'useCases'].forEach(k => {
      wordNames[k] = {};
      lists.vocab[k].forEach(e => { wordNames[k][e.id] = e.name; });
    });
  }
  initPlayer();

  $('#link-about').addEventListener('click', (ev) => { ev.preventDefault(); openAbout(); });
  $('#btn-add').addEventListener('click', () => addTracks('files'));
  $('#btn-add-folder').addEventListener('click', () => addTracks('folder'));
  $('#btn-tag').addEventListener('click', () => startTagging(targets()));
  $('#btn-save').addEventListener('click', openSave);
  $('#btn-key').addEventListener('click', openKeyView);
  $('#btn-remove').addEventListener('click', () => removeTracks(tracks.filter(t => selected.has(t.id))));
  $('#progress-stop').addEventListener('click', stopJob);
  $('#search').addEventListener('input', (ev) => { searchText = ev.target.value.trim().toLowerCase(); render(); });
  api.onWriteProgress((p) => { if (job && job.onProgress) job.onProgress(p); });

  // Files and folders can be dropped anywhere on the window.
  document.addEventListener('dragover', (ev) => { ev.preventDefault(); });
  document.addEventListener('drop', async (ev) => {
    ev.preventDefault();
    if (!ev.dataTransfer || !ev.dataTransfer.files.length) return;
    if (job) { say('Still working on the last request. Drop them again when it is done.'); return; }
    takeAdded(await api.addDropped(ev.dataTransfer.files));
  });

  // Files may have moved while the window was in the background.
  window.addEventListener('focus', async () => {
    if (job || !$('#view').classList.contains('hidden')) return;
    const again = await api.refresh();
    if (again.ok) { takeList(again); render(); }
  });

  render();
}

init();
