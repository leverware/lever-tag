/*
 * keystore.js — where the user's AI key is kept.
 *
 * The key is stored in one file inside the app's private data folder,
 * readable only by the user's own account.
 *
 *  - On Windows the content is additionally encrypted with the operating
 *    system's per-user protection (Electron safeStorage → DPAPI), which
 *    works silently.
 *  - On macOS it is NOT put in the Keychain: Keychain access is granted per
 *    code signature, and an unsigned or self-built app is a stranger to it
 *    on every rebuild, which means a password prompt every time. An
 *    owner-only file is the honest trade-off for an app people build
 *    themselves.
 *
 * What this protects against: the key leaking through a shared folder, a
 * project folder or an export. What it does not: another program already
 * running as the same user.
 */
const fs = require('fs');
const path = require('path');

function createKeystore({ dir, safeStorage, platform }) {
  const file = path.join(dir, 'ai-key');
  const encrypt = () => platform === 'win32' && safeStorage && safeStorage.isEncryptionAvailable();

  function get() {
    let raw;
    try { raw = fs.readFileSync(file); } catch (e) { return ''; }
    try {
      if (raw.subarray(0, 4).toString('ascii') === 'enc:') return safeStorage.decryptString(raw.subarray(4));
      return raw.toString('utf8').trim();
    } catch (e) { return ''; }
  }

  function set(key) {
    key = String(key || '').trim();
    if (!key) return false;
    fs.mkdirSync(dir, { recursive: true });
    const data = encrypt() ? Buffer.concat([Buffer.from('enc:'), safeStorage.encryptString(key)]) : Buffer.from(key, 'utf8');
    fs.writeFileSync(file, data, { mode: 0o600 });
    try { fs.chmodSync(file, 0o600); } catch (e) { /* not supported on this file system */ }
    return get() === key;
  }

  function remove() {
    try { fs.unlinkSync(file); } catch (e) { /* nothing stored */ }
  }

  return { get, set, remove, has: () => !!get() };
}

module.exports = { createKeystore };
