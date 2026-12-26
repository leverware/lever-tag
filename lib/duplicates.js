/*
 * duplicates.js — group audio files that are the same recording.
 *
 * "identical": the same fingerprint, so the same audio whatever the file is
 *   called and whether it sits in a WAV or an AIFF.
 * "similar": not identical, but the same length (within 0.75 s), a
 *   compatible tempo and some resemblance in name, e.g. a re-export.
 *
 *   Versions of one track (its master and its premaster) are meant to be
 *   alike, so they are never listed as "similar" to each other.
 *
 * items: [{ path, name, hash, duration, bpm, track }], where `track` says
 *   which track the scanner filed it under.
 * dismissed: [[pathA, pathB], ...] pairs the user marked "not duplicates".
 */

/* Dice similarity on letter pairs: 1 = same string, 0 = nothing shared. */
function diceSim(a, b) {
  if (a === b) return 1;
  if (a.length < 4 || b.length < 4) return 0;
  const grams = (s) => {
    const g = new Map();
    for (let i = 0; i < s.length - 1; i++) { const k = s.slice(i, i + 2); g.set(k, (g.get(k) || 0) + 1); }
    return g;
  };
  const ga = grams(a), gb = grams(b);
  let hits = 0;
  ga.forEach((n, k) => { if (gb.has(k)) hits += Math.min(n, gb.get(k)); });
  return (2 * hits) / (a.length - 1 + b.length - 1);
}

const nameKey = (name) => String(name).toLowerCase().replace(/\.[^.]+$/, '').replace(/[^\p{L}\p{N}]+/gu, '');

function findDuplicateGroups(items, dismissed) {
  const pairKey = (a, b) => (a < b ? a + '\n' + b : b + '\n' + a);
  const dismissedSet = new Set((dismissed || []).map(p => pairKey(p[0], p[1])));
  const isDismissed = (a, b) => dismissedSet.has(pairKey(a, b));

  const groups = [];
  const grouped = new Set();

  const byHash = new Map();
  items.filter(it => it.hash).forEach(it => {
    if (!byHash.has(it.hash)) byHash.set(it.hash, []);
    byHash.get(it.hash).push(it);
  });
  byHash.forEach(list => {
    if (list.length < 2) return;
    let allDismissed = true;
    for (let i = 0; i < list.length && allDismissed; i++) {
      for (let j = i + 1; j < list.length; j++) if (!isDismissed(list[i].path, list[j].path)) { allDismissed = false; break; }
    }
    if (allDismissed) return;
    groups.push({ kind: 'identical', items: list });
    list.forEach(it => grouped.add(it.path));
  });

  const cands = items.filter(it => !grouped.has(it.path) && Number(it.duration) > 3)
    .sort((a, b) => Number(a.duration) - Number(b.duration));
  const parent = new Map(cands.map(it => [it.path, it.path]));
  const find = (x) => { while (parent.get(x) !== x) { parent.set(x, parent.get(parent.get(x))); x = parent.get(x); } return x; };
  for (let i = 0; i < cands.length; i++) {
    for (let j = i + 1; j < cands.length; j++) {
      const a = cands[i], b = cands[j];
      if (Number(b.duration) - Number(a.duration) > 0.75) break;
      const ba = Number(a.bpm), bb = Number(b.bpm);
      if (ba && bb && Math.abs(ba - bb) > 1) continue;
      // Length alone is not enough: the names must resemble each other, or
      // both tempos must be known and agree.
      if (diceSim(nameKey(a.name), nameKey(b.name)) < 0.3 && !(ba && bb)) continue;
      if (isDismissed(a.path, b.path)) continue;
      // A master and a premaster of the same track are versions, not duplicates.
      if (a.track && a.track === b.track) continue;
      const ra = find(a.path), rb = find(b.path);
      if (ra !== rb) parent.set(ra, rb);
    }
  }
  const sets = new Map();
  cands.forEach(it => { const r = find(it.path); if (!sets.has(r)) sets.set(r, []); sets.get(r).push(it); });
  sets.forEach(list => { if (list.length > 1) groups.push({ kind: 'similar', items: list }); });
  return groups;
}

module.exports = { findDuplicateGroups, diceSim, nameKey };
