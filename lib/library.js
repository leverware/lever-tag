/*
 * library.js — what LEVER_TAG remembers between runs.
 *
 * One JSON file in the app's private data folder: the folders you added,
 * what was measured and tagged for each audio file, and the pairs you
 * marked "not duplicates". Nothing is ever written next to your audio.
 *
 * Results are keyed by file path and carry the file's size and modified
 * time, so a file that changed on disk is measured again.
 */
const fs = require('fs');
const path = require('path');

const EMPTY = () => ({ version: 1, folders: [], files: {}, notDuplicates: [], settings: {} });

function createLibrary(file) {
  let data = EMPTY();
  let timer = null;

  function load() {
    try {
      const parsed = JSON.parse(fs.readFileSync(file, 'utf8'));
      data = Object.assign(EMPTY(), parsed);
    } catch (e) {
      // A missing file is a first run. An unreadable one is kept aside
      // rather than silently overwritten.
      if (e.code !== 'ENOENT') {
        try { fs.renameSync(file, file + '.unreadable-' + Date.now()); } catch (e2) { /* leave it */ }
      }
      data = EMPTY();
    }
    return data;
  }

  /* Write to a temporary file, then rename: a crash mid-save can never
     leave a half-written library behind. */
  function saveNow() {
    clearTimeout(timer);
    timer = null;
    fs.mkdirSync(path.dirname(file), { recursive: true });
    const tmp = file + '.tmp';
    fs.writeFileSync(tmp, JSON.stringify(data));
    fs.renameSync(tmp, file);
  }

  function save() {
    if (timer) return;
    timer = setTimeout(saveNow, 400);
  }

  return {
    load, save, saveNow,
    get data() { return data; },
    pending: () => !!timer
  };
}

module.exports = { createLibrary };
