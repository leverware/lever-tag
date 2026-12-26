/* Runs the measurements off the window's thread, so the app never freezes. */
importScripts('../lib/dsp.js');

self.onmessage = (ev) => {
  const { id, channels, rate } = ev.data;
  try {
    self.postMessage({ id, ok: true, result: self.LeverDsp.analyze(channels, rate) });
  } catch (e) {
    self.postMessage({ id, ok: false, error: String(e.message || e) });
  }
};
