/*
 * LEVER_TAG — main process.
 *
 * Everything that touches the disk or the network happens here, behind one
 * ipcMain.handle per action. The window (renderer/) only draws and decodes
 * audio. Handlers return { ok: true, ... } or { ok: false, error } and
 * never throw across the bridge.
 *
 * Audio folders are READ-ONLY to this app. The only files it writes are its
 * own library and settings (in the app's data folder), short-lived WAV
 * copies of AIFFs for playback (in the system temp folder), and the exports
 * the user saves through a save dialog.
 */
const { app, BrowserWindow, ipcMain, dialog, shell, safeStorage, Menu } = require('electron');
const { fork } = require('child_process');
const crypto = require('crypto');
const fs = require('fs');
const path = require('path');
const { pathToFileURL } = require('url');

const scan = require('./lib/scan');
const tagger = require('./lib/tagger');
const { aiffToWav } = require('./lib/audioconv');
const { createKeystore } = require('./lib/keystore');
const { createLibrary } = require('./lib/library');
const { findDuplicateGroups } = require('./lib/duplicates');
const exporter = require('./lib/export');

// "--self-test": start fully, load the window, ask nothing, and quit with
// exit code 0 if everything loaded, or 1 if not. Builds use it to prove
// that a download really starts.
const SELF_TEST = process.argv.includes('--self-test');

// Everything the program keeps goes into one folder, Leverware/lever-tag,
// in the standard per-user place of the system. A self-test uses a
// throwaway folder so it never touches a real library. Tests can point
// LEVER_TAG_DATA_DIR somewhere else.
if (SELF_TEST) app.setPath('userData', fs.mkdtempSync(path.join(app.getPath('temp'), 'lever-tag-self-test-')));
else if (process.env.LEVER_TAG_DATA_DIR) app.setPath('userData', process.env.LEVER_TAG_DATA_DIR);
else app.setPath('userData', path.join(app.getPath('appData'), 'Leverware', 'lever-tag'));

let win = null;
let library = null;
let keystore = null;
let vocab = null;
let lastScan = { tracks: [], files: new Map() }; // files: path -> { size, mtimeMs, key }
const tempDir = path.join(app.getPath('temp'), 'lever-tag-' + process.pid);

const MAX_DECODE_BYTES = 600 * 1024 * 1024;
const isAiff = (p) => /\.aiff?$/i.test(p);
const fail = (e) => ({ ok: false, error: String((e && e.message) || e) });

/* Only files found by a scan can be read, played or revealed. */
function knownFile(p) {
  if (typeof p !== 'string' || !lastScan.files.has(p)) throw new Error('That file is not in a scanned folder.');
  return p;
}

function statKey(p) {
  const st = fs.statSync(p);
  return { size: st.size, mtimeMs: st.mtimeMs, key: st.size + ':' + Math.round(st.mtimeMs) };
}

function publicState() {
  const d = library.data;
  return {
    folders: d.folders, files: d.files, settings: d.settings,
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
    width: size(saved.width, 900, 1320), height: size(saved.height, 560, 860), minWidth: 900, minHeight: 560,
    backgroundColor: '#1D2430', // the dark of the program's pair (see renderer/style.css), so the window never flashes white
    title: 'LEVER_TAG',
    icon: path.join(__dirname, 'renderer', 'icon.png'), // used on Windows and Linux; a built Mac app takes build/icon.png
    webPreferences: {
      preload: path.join(__dirname, 'preload.js'),
      contextIsolation: true, nodeIntegration: false, sandbox: true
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
    keystore = createKeystore({ dir: app.getPath('userData'), safeStorage, platform: process.platform });
    vocab = tagger.loadVocab(path.join(__dirname, 'vocab'));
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

/* ---------- helper processes ---------- */

/* Long work (fingerprinting) runs in a separate process so the app stays
   responsive however large the folder is. */
function runHelper(script, payload, { timeoutMs, onProgress }) {
  return new Promise((resolve) => {
    let settled = false, child = null, timer = null;
    const finish = (v) => {
      if (settled) return;
      settled = true;
      clearTimeout(timer);
      try { if (child) child.kill(); } catch (e) { /* already gone */ }
      resolve(v);
    };
    try {
      child = fork(path.join(__dirname, 'lib', script), [],
        { env: Object.assign({}, process.env, { ELECTRON_RUN_AS_NODE: '1' }), stdio: 'ignore' });
    } catch (e) { return finish(fail(e)); }
    timer = setTimeout(() => finish({ ok: false, error: 'timed out' }), timeoutMs);
    child.on('message', (msg) => {
      if (!msg) return;
      if (msg.progress !== undefined && onProgress) onProgress(msg.progress);
      if (msg.done) finish({ ok: true, results: msg.results });
    });
    child.on('error', (e) => finish(fail(e)));
    child.on('exit', (code) => finish({ ok: false, error: 'helper stopped unexpectedly (code ' + code + ')' }));
    try { child.send(payload); } catch (e) { finish(fail(e)); }
  });
}

/* ---------- IPC: state, folders, scanning ---------- */

ipcMain.handle('app:state', () => ({ ok: true, state: publicState() }));

/* The window's own switches, remembered between runs. Only known names
   with the right kind of value are kept. */
ipcMain.handle('settings:set', (ev, { name, value }) => {
  if (name !== 'sameLoudness' || typeof value !== 'boolean') return { ok: false, error: 'unknown setting' };
  library.data.settings[name] = value;
  library.save();
  return { ok: true };
});

ipcMain.handle('folder:add', async () => {
  try {
    const res = await dialog.showOpenDialog(win, { title: 'Add a music folder', properties: ['openDirectory'] });
    if (res.canceled || !res.filePaths.length) return { ok: true, added: null };
    const dir = res.filePaths[0];
    if (!library.data.folders.includes(dir)) { library.data.folders.push(dir); library.save(); }
    return { ok: true, added: dir, folders: library.data.folders };
  } catch (e) { return fail(e); }
});

ipcMain.handle('folder:remove', (ev, dir) => {
  library.data.folders = library.data.folders.filter(f => f !== dir);
  library.save();
  return { ok: true, folders: library.data.folders };
});

ipcMain.handle('scan:run', () => {
  try {
    const tracks = [];
    const files = new Map();
    const missing = [];
    for (const root of library.data.folders) {
      if (!fs.existsSync(root)) { missing.push(root); continue; }
      for (const t of scan.scanFolder(root).tracks) {
        const audioPath = t.masterPath || t.premasterPath || '';
        for (const f of t.files) {
          try { files.set(f, statKey(f)); } catch (e) { /* vanished between listing and stat */ }
        }
        tracks.push(Object.assign(t, {
          id: audioPath || t.stemsPath, root, audioPath,
          audioKey: audioPath && files.has(audioPath) ? files.get(audioPath).key : ''
        }));
      }
    }
    lastScan = { tracks, files };
    const fileKeys = {};
    files.forEach((st, p) => { fileKeys[p] = st.key; });
    return { ok: true, tracks, missing, fileKeys };
  } catch (e) { return fail(e); }
});

ipcMain.handle('shell:show', (ev, p) => {
  try {
    // A track's stems folder may be revealed too.
    if (!lastScan.files.has(p) && !lastScan.tracks.some(t => t.stemsPath === p)) throw new Error('That path is not in a scanned folder.');
    shell.showItemInFolder(p);
    return { ok: true };
  } catch (e) { return fail(e); }
});

/* ---------- IPC: audio ---------- */

/* The file's bytes for decoding in the window. AIFF arrives as WAV. */
ipcMain.handle('audio:read', async (ev, p) => {
  try {
    // Decoding holds the whole file in memory several times over.
    if (lastScan.files.get(knownFile(p)).size > MAX_DECODE_BYTES) throw new Error('This file is too large to measure (over 600 MB).');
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
    const st = lastScan.files.get(p);
    const name = crypto.createHash('sha1').update(p + '|' + st.key).digest('hex') + '.wav';
    const dest = path.join(tempDir, name);
    if (!fs.existsSync(dest)) {
      await fs.promises.mkdir(tempDir, { recursive: true });
      await fs.promises.writeFile(dest, aiffToWav(await fs.promises.readFile(p)));
    }
    return { ok: true, url: pathToFileURL(dest).href };
  } catch (e) { return fail(e); }
});

/* ---------- IPC: analysis and tagging ---------- */

/*
 * Store the measurements for one file and, when a prepared upload is
 * included, ask the AI to describe it. A failed AI call still keeps the
 * measurements; the reason is returned and stored with the record.
 */
ipcMain.handle('analysis:save', async (ev, { path: p, dsp, upload }) => {
  try {
    const st = lastScan.files.get(knownFile(p));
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
    const filenameBpm = scan.extractBpm(path.basename(p)) || scan.extractBpm(path.basename(path.dirname(p)));
    rec.analysis = tagger.merge({ dsp, llm, llmFlags, llmError: aiError, filenameBpm });
    library.data.files[p] = rec;
    library.save();
    return { ok: true, record: rec, aiError };
  } catch (e) { return fail(e); }
});

ipcMain.handle('vocab:get', () => ({ ok: true, vocab: tagger.vocabForEditor(vocab) }));

/* Tags entered by hand. The file must have been measured first. */
ipcMain.handle('tags:save', (ev, { path: p, tags }) => {
  try {
    const st = lastScan.files.get(knownFile(p));
    const rec = recordFor(p, st.key);
    if (!rec.analysis) throw new Error('Measure this track first.');
    rec.analysis = tagger.applyManualTags(rec.analysis, tagger.validateManual(tags, vocab));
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

/* ---------- IPC: duplicates ---------- */

let dupStop = false;
ipcMain.handle('dup:stop', () => { dupStop = true; return { ok: true }; });

ipcMain.handle('dup:find', async () => {
  try {
    dupStop = false;
    const need = [];
    for (const [p, st] of lastScan.files) {
      const rec = library.data.files[p];
      if (!(rec && rec.key === st.key && rec.hash)) need.push({ path: p, key: st.key });
    }
    const errors = [];
    const report = (done) => { if (win && !win.isDestroyed()) win.webContents.send('dup:progress', { done, total: need.length }); };
    // Batches of 40: results are saved as each batch lands, so an
    // interruption costs at most one batch, never the whole run.
    for (let start = 0; start < need.length && !dupStop; start += 40) {
      const chunk = need.slice(start, start + 40);
      const res = await runHelper('fingerprint-worker.js', { items: chunk },
        { timeoutMs: 30000 * chunk.length + 30000, onProgress: (n) => report(start + n) });
      if (!res.ok) throw new Error(res.error);
      for (const r of res.results) {
        if (!r.ok) { errors.push(path.basename(r.path) + ': ' + r.error); continue; }
        const rec = recordFor(r.path, r.key);
        rec.hash = r.hash;
        if (r.seconds) rec.seconds = Math.round(r.seconds * 10) / 10;
        library.data.files[r.path] = rec;
      }
      library.save();
    }
    const trackOf = new Map();
    lastScan.tracks.forEach(t => (t.files || []).forEach(f => trackOf.set(f, t.id)));
    const items = [];
    for (const [p, st] of lastScan.files) {
      const rec = library.data.files[p];
      if (!rec || rec.key !== st.key || !rec.hash) continue;
      const a = rec.analysis || {};
      items.push({
        path: p, name: path.basename(p), hash: rec.hash, size: st.size, track: trackOf.get(p) || '',
        duration: a.duration || rec.seconds || 0,
        bpm: a.bpm || scan.extractBpm(path.basename(p)) || 0
      });
    }
    return { ok: true, groups: findDuplicateGroups(items, library.data.notDuplicates), checked: items.length, errors, stopped: dupStop };
  } catch (e) { return fail(e); }
});

ipcMain.handle('dup:dismiss', (ev, paths) => {
  for (let i = 0; i < paths.length; i++) for (let j = i + 1; j < paths.length; j++) library.data.notDuplicates.push([paths[i], paths[j]]);
  library.save();
  return { ok: true };
});

/* ---------- IPC: export ---------- */

ipcMain.handle('export:save', async (ev, format) => {
  try {
    const rows = lastScan.tracks.filter(t => t.audioPath).map(t => {
      const rec = library.data.files[t.audioPath];
      return { title: t.title, path: t.audioPath, analysis: rec && rec.key === t.audioKey ? rec.analysis : undefined };
    });
    const isJson = format === 'json';
    const res = await dialog.showSaveDialog(win, {
      title: 'Export tags',
      defaultPath: 'lever-tag-export.' + (isJson ? 'json' : 'csv'),
      filters: [isJson ? { name: 'JSON', extensions: ['json'] } : { name: 'CSV', extensions: ['csv'] }]
    });
    if (res.canceled || !res.filePath) return { ok: true, saved: null };
    // The byte-order mark makes Excel read accented names correctly.
    await fs.promises.writeFile(res.filePath, isJson ? exporter.toJson(rows) : '\ufeff' + exporter.toCsv(rows));
    return { ok: true, saved: res.filePath, count: rows.length };
  } catch (e) { return fail(e); }
});
