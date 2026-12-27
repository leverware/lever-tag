/*
 * LEVER_TAG — main process.
 *
 * Everything that touches the disk or the network happens here, behind one
 * ipcMain.handle per action. The window (renderer/) only draws and decodes
 * audio. Handlers return { ok: true, ... } or { ok: false, error } and
 * never throw across the bridge.
 *
 * What this app writes:
 *   - its own list, tags and settings, in the app's data folder;
 *   - short-lived WAV copies of AIFFs for playback, in the system temp folder;
 *   - the table the user saves through a save dialog;
 *   - tagged COPIES of tracks, into a folder the user picks;
 *   - the user's own audio files, ONLY through "tags:write" with
 *     where: "originals", which the window reaches through a button named
 *     for it and a second view that says what will change (see lib/tagwrite.js).
 */
const { app, BrowserWindow, ipcMain, dialog, shell, safeStorage, Menu, session } = require('electron');
const crypto = require('crypto');
const fs = require('fs');
const path = require('path');
const { pathToFileURL } = require('url');

const files = require('./lib/files');
const tagger = require('./lib/tagger');
const tagwrite = require('./lib/tagwrite');
const { aiffToWav } = require('./lib/audioconv');
const { createKeystore } = require('./lib/keystore');
const { createLibrary } = require('./lib/library');
const exporter = require('./lib/export');

// "--self-test": start fully, load the window, ask nothing, and quit with
// exit code 0 if everything loaded, or 1 if not. Builds use it to prove
// that a download really starts.
const SELF_TEST = process.argv.includes('--self-test');

// Everything the program keeps goes into one folder, Leverware/lever-tag,
// in the standard per-user place of the system. A self-test uses a
// throwaway folder so it never touches a real list. Tests can point
// LEVER_TAG_DATA_DIR somewhere else.
if (SELF_TEST) app.setPath('userData', fs.mkdtempSync(path.join(app.getPath('temp'), 'lever-tag-self-test-')));
else if (process.env.LEVER_TAG_DATA_DIR) app.setPath('userData', process.env.LEVER_TAG_DATA_DIR);
else app.setPath('userData', path.join(app.getPath('appData'), 'Leverware', 'lever-tag'));

let win = null;
let library = null;
let keystore = null;
let vocab = null;
let names = null; // the word lists' display names, for tables and files
const known = new Map(); // path -> { size, mtimeMs, key } for every track in the list that is on disk
const tempDir = path.join(app.getPath('temp'), 'lever-tag-' + process.pid);

const MAX_DECODE_BYTES = 600 * 1024 * 1024;
const isAiff = (p) => /\.aiff?$/i.test(p);
const fail = (e) => ({ ok: false, error: String((e && e.message) || e) });

/* Only tracks in the list can be read, played, revealed or written. */
function knownFile(p) {
  if (typeof p !== 'string' || !known.has(p)) throw new Error('That file is not in the list.');
  return p;
}

function statKey(p) {
  const st = fs.statSync(p);
  return { size: st.size, mtimeMs: st.mtimeMs, key: st.size + ':' + Math.round(st.mtimeMs) };
}

/* Look at every listed track again: which are still there, and whether
   they changed on disk. Returns what the window draws. */
function refreshList() {
  known.clear();
  const tracks = [];
  for (const p of library.data.list) {
    let st = null;
    try { st = statKey(p); known.set(p, st); } catch (e) { /* moved, renamed, or its drive is unplugged */ }
    tracks.push({ id: p, path: p, title: files.titleOf(p), key: st ? st.key : '', missing: !st, writable: !!tagwrite.kindOf(p) });
  }
  return tracks;
}

function publicState() {
  const d = library.data;
  return {
    tracks: refreshList(), files: d.files, settings: d.settings,
    ai: { hasKey: keystore.has(), model: d.settings.aiModel || tagger.DEFAULT_MODEL },
    version: app.getVersion()
  };
}

/* The stored record for a file, or a fresh one if the file changed on disk. */
function recordFor(p, key) {
  const old = library.data.files[p];
  return old && old.key === key ? old : { key };
}

/* ---------- window ---------- */

function createWindow() {
  // Open at the size the window was last left at.
  const saved = library.data.settings.window || {};
  const size = (v, min, fallback) => (Number.isFinite(v) && v >= min && v <= 10000 ? Math.round(v) : fallback);
  win = new BrowserWindow({
    width: size(saved.width, 860, 1240), height: size(saved.height, 560, 820), minWidth: 860, minHeight: 560,
    backgroundColor: '#1D2430', // the dark of the program's pair (see renderer/style.css), so the window never flashes white
    title: 'LEVER_TAG',
    icon: path.join(__dirname, 'renderer', 'icon.png'), // used on Windows and Linux; a built Mac app takes build/icon.png
    webPreferences: {
      preload: path.join(__dirname, 'preload.js'),
      contextIsolation: true, nodeIntegration: false, sandbox: true,
      // The spell checker would fetch its word lists from Google in the background.
      // Nothing is sent that the person did not ask for, so it is off.
      spellcheck: false
    }
  });
  win.loadFile(path.join(__dirname, 'renderer', 'index.html'));
  // The window shows this app and nothing else: no navigation, no popups.
  win.webContents.on('will-navigate', (ev) => ev.preventDefault());
  win.webContents.setWindowOpenHandler(() => ({ action: 'deny' }));
  // Remember the size whenever it changes; the library saves itself shortly after.
  win.on('resize', () => {
    if (win.isMaximized() || win.isFullScreen() || win.isMinimized()) return;
    const [width, height] = win.getSize();
    library.data.settings.window = { width, height };
    library.save();
  });
  win.on('closed', () => { win = null; });
}

/*
 * The frame this program runs in (Chromium) has habits of its own: it would
 * fetch spelling word lists from Google in the background. The window never
 * needs the internet, so every web request it or the frame tries to make is
 * refused. The one thing this program sends, a track to Gemini when asked,
 * is sent by the main process (lib/tagger.js) and does not pass through here.
 */
function quietNetwork() {
  const ses = session.defaultSession;
  ses.setSpellCheckerEnabled(false);
  if (process.platform !== 'darwin') ses.setSpellCheckerLanguages([]);
  ses.webRequest.onBeforeRequest({ urls: ['http://*/*', 'https://*/*', 'ws://*/*', 'wss://*/*'] }, (details, done) => done({ cancel: true }));
}

function buildMenu() {
  const isMac = process.platform === 'darwin';
  Menu.setApplicationMenu(Menu.buildFromTemplate([
    ...(isMac ? [{ role: 'appMenu' }] : []),
    { role: 'editMenu' },
    { label: 'View', submenu: [{ role: 'togglefullscreen' }, { role: 'toggleDevTools' }] },
    { role: 'windowMenu' }
  ]));
}

/* The self-test: wait for the window to finish loading, then check that the
   page drew itself, the typeface loaded, the bridge answers and the word
   lists are there. */
function runSelfTest() {
  const end = (code, why) => {
    if (why) console.error('self-test failed: ' + why);
    try { fs.rmSync(app.getPath('userData'), { recursive: true, force: true }); } catch (e) { /* left for the system to clean */ }
    app.exit(code);
  };
  setTimeout(() => end(1, 'the window did not load within 45 seconds'), 45000);
  win.webContents.on('did-fail-load', (ev, code, text) => end(1, 'the window could not load (' + text + ')'));
  win.webContents.on('render-process-gone', () => end(1, 'the window stopped'));
  win.webContents.on('did-finish-load', async () => {
    try {
      const problems = await win.webContents.executeJavaScript(`(async () => {
        const out = [];
        await document.fonts.ready;
        if (!document.fonts.check('13px "Fragment Mono"')) out.push('the typeface did not load');
        if (document.querySelector('h1').textContent !== 'LEVER_TAG') out.push('the name line is missing');
        const st = await api.state();
        if (!st.ok || !st.state.version) out.push('the bridge to the main process did not answer');
        const v = await api.getVocab();
        if (!v.ok || !v.vocab.genres.length) out.push('the word lists did not load');
        if (!document.querySelector('#btn-add')) out.push('the window did not draw');
        return out;
      })()`);
      end(problems.length ? 1 : 0, problems.join('; '));
    } catch (e) { end(1, String((e && e.message) || e)); }
  });
}

if (!SELF_TEST && !app.requestSingleInstanceLock()) {
  app.quit();
} else {
  app.on('second-instance', () => { if (win) { if (win.isMinimized()) win.restore(); win.focus(); } });
  app.whenReady().then(() => {
    library = createLibrary(path.join(app.getPath('userData'), 'library.json'));
    library.load();
    if (!Array.isArray(library.data.list)) library.data.list = [];
    keystore = createKeystore({ dir: app.getPath('userData'), safeStorage, platform: process.platform });
    vocab = tagger.loadVocab(path.join(__dirname, 'vocab'));
    names = tagger.displayNames(vocab);
    quietNetwork();
    buildMenu();
    createWindow();
    if (SELF_TEST) runSelfTest();
    app.on('activate', () => { if (!win) createWindow(); });
  });
  app.on('window-all-closed', () => app.quit());
  app.on('before-quit', () => {
    try { if (library && library.pending()) library.saveNow(); } catch (e) { /* nothing more to do */ }
    try { fs.rmSync(tempDir, { recursive: true, force: true }); } catch (e) { /* temp folder is cleaned by the system */ }
  });
}

/* ---------- IPC: state and the list ---------- */

ipcMain.handle('app:state', () => ({ ok: true, state: publicState() }));

/*
 * Adding is two steps when a folder is involved. First the folder is
 * looked through and the window shows what was found, so the person can
 * leave out stems, premasters or anything else by their own words. Then
 * the chosen files go on the list. Files picked one by one go straight on.
 */
let found = null; // what the last look found: { files: [{ path, rel }], other }

function addFiles(list, extra) {
  const have = new Set(library.data.list);
  let added = 0;
  for (const f of list) if (!have.has(f)) { library.data.list.push(f); have.add(f); added++; }
  if (added) library.save();
  return Object.assign({ ok: true, added, already: list.length - added, tracks: refreshList() }, extra);
}

function look(paths) {
  const res = files.collectAudio(paths.filter(p => typeof p === 'string' && path.isAbsolute(p)));
  if (!res.folders) return addFiles(res.files.map(f => f.path), { other: res.other, leftOut: 0 });
  found = res;
  return { ok: true, ask: true, count: res.files.length, other: res.other, words: library.data.settings.leaveOut || '' };
}

/* How many of the found files the given words would leave out, with a few names. */
function sift(text) {
  const words = files.parseWords(text);
  const keep = [], out = [];
  for (const f of found.files) (files.leftOutBy(f.rel, words) ? out : keep).push(f);
  return { keep, out };
}

ipcMain.handle('list:pick', async (ev, what) => {
  try {
    const folder = what === 'folder';
    const res = await dialog.showOpenDialog(win, folder
      ? { title: 'Add a folder of tracks', properties: ['openDirectory', 'multiSelections'] }
      : { title: 'Add tracks', properties: ['openFile', 'multiSelections'],
          filters: [{ name: 'Audio', extensions: [...files.AUDIO_EXTS].map(e => e.slice(1)) }] });
    if (res.canceled || !res.filePaths.length) return { ok: true, added: null };
    return look(res.filePaths);
  } catch (e) { return fail(e); }
});

/* Files and folders dropped on the window. */
ipcMain.handle('list:drop', (ev, paths) => {
  try { return look(Array.isArray(paths) ? paths : []); } catch (e) { return fail(e); }
});

ipcMain.handle('list:sift', (ev, text) => {
  try {
    if (!found) throw new Error('Nothing is waiting to be added.');
    const { keep, out } = sift(text);
    return { ok: true, keep: keep.length, out: out.length, examples: out.slice(0, 6).map(f => f.rel) };
  } catch (e) { return fail(e); }
});

/* Put what was found on the list, without what the words leave out.
   The words are remembered for next time. */
ipcMain.handle('list:addFound', (ev, text) => {
  try {
    if (!found) throw new Error('Nothing is waiting to be added.');
    const { keep, out } = sift(text);
    library.data.settings.leaveOut = String(text || '').trim().slice(0, 300);
    library.save();
    const other = found.other;
    found = null;
    return addFiles(keep.map(f => f.path), { other, leftOut: out.length });
  } catch (e) { return fail(e); }
});

/* Take tracks off the list. Their files are not touched. Tags already made
   are kept, so adding a track again brings them back. */
ipcMain.handle('list:remove', (ev, paths) => {
  const gone = new Set(Array.isArray(paths) ? paths : []);
  library.data.list = library.data.list.filter(p => !gone.has(p));
  library.save();
  return { ok: true, tracks: refreshList() };
});

ipcMain.handle('list:refresh', () => ({ ok: true, tracks: refreshList() }));

ipcMain.handle('shell:show', (ev, p) => {
  try {
    shell.showItemInFolder(knownFile(p));
    return { ok: true };
  } catch (e) { return fail(e); }
});

/* ---------- IPC: audio ---------- */

/* The file's bytes for decoding in the window. AIFF arrives as WAV. */
ipcMain.handle('audio:read', async (ev, p) => {
  try {
    // Decoding holds the whole file in memory several times over.
    if (known.get(knownFile(p)).size > MAX_DECODE_BYTES) throw new Error('This file is too large to tag (over 600 MB).');
    const buf = await fs.promises.readFile(p);
    const out = isAiff(p) ? aiffToWav(buf) : buf;
    return { ok: true, data: new Uint8Array(out.buffer, out.byteOffset, out.length) };
  } catch (e) { return fail(e); }
});

/* A URL the player can stream. AIFF is converted once to a temp WAV. */
ipcMain.handle('audio:url', async (ev, p) => {
  try {
    knownFile(p);
    if (!isAiff(p)) return { ok: true, url: pathToFileURL(p).href };
    const st = known.get(p);
    const name = crypto.createHash('sha1').update(p + '|' + st.key).digest('hex') + '.wav';
    const dest = path.join(tempDir, name);
    if (!fs.existsSync(dest)) {
      await fs.promises.mkdir(tempDir, { recursive: true });
      await fs.promises.writeFile(dest, aiffToWav(await fs.promises.readFile(p)));
    }
    return { ok: true, url: pathToFileURL(dest).href };
  } catch (e) { return fail(e); }
});

/* ---------- IPC: tagging ---------- */

/*
 * Store the measurements for one file (tempo, key, length) and, when a
 * prepared upload is included, ask the AI to describe it. A failed AI
 * call still keeps the measurements; the reason is returned and stored.
 */
ipcMain.handle('analysis:save', async (ev, { path: p, dsp, upload }) => {
  try {
    const st = known.get(knownFile(p));
    const rec = recordFor(p, st.key);
    let llm = rec.analysis ? rec.analysis.descriptive : null; // measuring again keeps existing tags
    let llmFlags = llm && rec.analysis ? rec.analysis.flags.filter(f => f === 'vocab_rejection') : [];
    let aiError = null;

    if (upload) {
      const apiKey = keystore.get();
      if (!apiKey) return { ok: false, error: 'no-key' };
      const model = library.data.settings.aiModel || tagger.DEFAULT_MODEL;
      try {
        const raw = await tagger.geminiTag({
          apiKey, model, vocab,
          audio: upload.data, mime: upload.mime, windowNote: upload.windowNote || null,
          titleHint: tagger.titleHintFromFilename(path.basename(p)), durationS: dsp.duration
        });
        const v = tagger.validate(raw, vocab, model);
        llm = v.result; llmFlags = v.flags;
      } catch (e) {
        aiError = String(e.message || e);
      }
    }

    // A tempo written in the file name or its folder is the composer's word.
    const filenameBpm = files.extractBpm(path.basename(p)) || files.extractBpm(path.basename(path.dirname(p)));
    rec.analysis = tagger.merge({ dsp, llm, llmFlags, llmError: aiError, filenameBpm });
    delete rec.written; // the tags changed, so what is inside the file is no longer the latest
    library.data.files[p] = rec;
    library.save();
    return { ok: true, record: rec, aiError };
  } catch (e) { return fail(e); }
});

ipcMain.handle('vocab:get', () => ({ ok: true, vocab: tagger.vocabForEditor(vocab) }));

/* Tags corrected or entered by hand. The file must have been measured first. */
ipcMain.handle('tags:save', (ev, { path: p, tags }) => {
  try {
    const st = known.get(knownFile(p));
    const rec = recordFor(p, st.key);
    if (!rec.analysis) throw new Error('This track has not been measured yet.');
    rec.analysis = tagger.applyManualTags(rec.analysis, tagger.validateManual(tags, vocab));
    delete rec.written;
    library.data.files[p] = rec;
    library.save();
    return { ok: true, record: rec };
  } catch (e) { return fail(e); }
});

ipcMain.handle('ai:getConfig', () => ({ ok: true, hasKey: keystore.has(), model: library.data.settings.aiModel || tagger.DEFAULT_MODEL }));

ipcMain.handle('ai:setConfig', (ev, { key, model, clearKey }) => {
  try {
    if (clearKey) keystore.remove();
    else if (key && !keystore.set(key)) throw new Error('The key could not be saved.');
    if (typeof model === 'string') library.data.settings.aiModel = model.trim();
    library.save();
    return { ok: true, hasKey: keystore.has(), model: library.data.settings.aiModel || tagger.DEFAULT_MODEL };
  } catch (e) { return fail(e); }
});

/* Tests a key (the one typed, or the stored one) and lists its models. */
ipcMain.handle('ai:listModels', async (ev, typedKey) => {
  try {
    const apiKey = (typedKey || '').trim() || keystore.get();
    if (!apiKey) return { ok: false, error: 'no-key' };
    return { ok: true, models: await tagger.geminiListModels(apiKey) };
  } catch (e) { return fail(e); }
});

/* ---------- IPC: saving the tags ---------- */

/* The current tags of a listed track, if its file has not changed since. */
function currentAnalysis(p) {
  const st = known.get(p);
  const rec = st && library.data.files[p];
  return rec && rec.key === st.key ? rec.analysis : undefined;
}

ipcMain.handle('export:save', async (ev, { format, paths }) => {
  try {
    refreshList();
    const rows = paths.filter(p => known.has(p)).map(p => ({ title: files.titleOf(p), path: p, analysis: currentAnalysis(p) }));
    const isJson = format === 'json';
    const res = await dialog.showSaveDialog(win, {
      title: 'Save the table',
      defaultPath: 'lever-tag-tags.' + (isJson ? 'json' : 'csv'),
      filters: [isJson ? { name: 'JSON', extensions: ['json'] } : { name: 'CSV', extensions: ['csv'] }]
    });
    if (res.canceled || !res.filePath) return { ok: true, saved: null };
    // The byte-order mark makes Excel read accented names correctly.
    await fs.promises.writeFile(res.filePath, isJson ? exporter.toJson(rows, names) : '\ufeff' + exporter.toCsv(rows, names));
    return { ok: true, saved: res.filePath, count: rows.length };
  } catch (e) { return fail(e); }
});

ipcMain.handle('tags:pickFolder', async () => {
  try {
    const res = await dialog.showOpenDialog(win, { title: 'Where the tagged copies go', properties: ['openDirectory', 'createDirectory'] });
    return { ok: true, folder: res.canceled || !res.filePaths.length ? null : res.filePaths[0] };
  } catch (e) { return fail(e); }
});

let writeStop = false;
ipcMain.handle('tags:stopWriting', () => { writeStop = true; return { ok: true }; });

/* Why a write did not happen, in plain words. */
function writeReason(e) {
  if (e instanceof tagwrite.Refused) return e.message;
  const code = e && e.code;
  if (code === 'ENOSPC') return 'the disk is full';
  if (code === 'EACCES' || code === 'EPERM' || code === 'EROFS') return 'this computer did not allow writing there';
  if (code === 'ENOENT') return 'the file is no longer where it was';
  if (code === 'EEXIST') return 'a file with that name is already there';
  return String((e && e.message) || e);
}

/*
 * Put the tags inside audio files.
 *   where: "copies"    -> a tagged copy of each track goes into `folder`.
 *                         The originals are only read. A name already in
 *                         that folder is never overwritten.
 *   where: "originals" -> each file is replaced by a tagged version of
 *                         itself. The new version is written beside it
 *                         first and checked (same sound, byte for byte);
 *                         only then does it take the original's place.
 * Returns one result per track: { path, ok, dest? , error? }.
 */
ipcMain.handle('tags:write', async (ev, { where, paths, folder }) => {
  try {
    if (where !== 'copies' && where !== 'originals') throw new Error('unknown destination');
    if (where === 'copies' && (typeof folder !== 'string' || !fs.statSync(folder).isDirectory())) throw new Error('That folder could not be found.');
    refreshList();
    writeStop = false;
    const results = [];
    const report = () => { if (win && !win.isDestroyed()) win.webContents.send('tags:progress', { done: results.length, total: paths.length }); };
    for (const p of paths) {
      if (writeStop) break;
      const name = path.basename(p);
      let temp = null;
      try {
        const st = known.get(knownFile(p));
        const fields = exporter.fileFields(currentAnalysis(p), names);
        if (!fields) throw new tagwrite.Refused('it has no tags yet');
        if (where === 'copies') {
          const dest = path.join(folder, name);
          if (path.resolve(dest) === path.resolve(p)) throw new tagwrite.Refused('that folder is where the original is. Pick another folder, or write into the originals instead');
          if (fs.existsSync(dest)) throw new tagwrite.Refused('a file with that name is already in that folder, and it was left as it is');
          tagwrite.write(p, dest, fields);
          results.push({ path: p, ok: true, dest });
        } else {
          temp = path.join(path.dirname(p), '.' + name + '.lever-tag-' + process.pid + '.tmp');
          try { fs.unlinkSync(temp); } catch (e) { /* no leftover from an earlier run */ }
          tagwrite.write(p, temp, fields);
          // The original must be exactly as it was when the new version was made.
          if (statKey(p).key !== st.key) throw new tagwrite.Refused('it changed on disk while being written, so it was left as it is');
          try { fs.chmodSync(temp, fs.statSync(p).mode); } catch (e) { /* permissions stay at the default */ }
          fs.renameSync(temp, p);
          temp = null;
          // The file is new on disk; what is known about it moves with it.
          const now = statKey(p);
          known.set(p, now);
          const rec = library.data.files[p];
          if (rec) { rec.key = now.key; rec.written = true; }
          results.push({ path: p, ok: true, key: now.key });
        }
      } catch (e) {
        if (temp) { try { fs.unlinkSync(temp); } catch (e2) { /* nothing was left behind */ } }
        results.push({ path: p, ok: false, error: writeReason(e) });
      }
      report();
      await new Promise(r => setImmediate(r)); // let the window draw and a Stop arrive
    }
    library.save();
    return { ok: true, results, stopped: writeStop && results.length < paths.length, tracks: refreshList(), files: library.data.files };
  } catch (e) { return fail(e); }
});
