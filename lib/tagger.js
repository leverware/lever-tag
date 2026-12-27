/*
 * tagger.js — descriptive tagging with an audio-capable AI model.
 *
 * The model listens to the track and describes it, but it never gets to
 * invent the vocabulary: it must choose from the lists in vocab/, and its
 * answer is checked and coerced here before anything is kept. The measured
 * tempo and key are deliberately NOT shown to the model, so its own
 * estimates stay independent and can be used to cross-check the measurements.
 *
 * Network: one request per track to the Gemini API, with the user's own key.
 * What is sent: the prompt below and a mono 16 kHz copy of the audio.
 */
const fs = require('fs');
const path = require('path');

const PROMPT_VERSION = 4;
const TAXONOMY_VERSION = 1;
const API_BASE = 'https://generativelanguage.googleapis.com/v1beta/models';
const DEFAULT_MODEL = 'gemini-flash-latest';
const MAX_ATTEMPTS = 3;

const KEY_ROOTS = ['C', 'C#', 'D', 'D#', 'E', 'F', 'F#', 'G', 'G#', 'A', 'A#', 'B'];
const ENERGY_LEVELS = ['very-low', 'low', 'medium', 'high', 'very-high'];
const TEMPO_FEELS = ['slow', 'laid-back', 'mid', 'driving', 'frantic'];
const VOCALS = ['instrumental', 'female-lead', 'male-lead', 'duet', 'choir', 'oohs-aahs', 'spoken-word', 'vocal-samples'];
const DYNAMICS = ['builds', 'drops', 'stinger-ending', 'loopable', 'sparse', 'dense', 'crescendo', 'breakdown'];

/* ---------- controlled vocabularies ---------- */

function normalize(s) {
  return String(s).trim().toLowerCase().replace(/[^a-z0-9]+/g, '-').replace(/^-+|-+$/g, '');
}

function makeVocab(file) {
  const lookup = new Map();
  const ids = [];
  for (const e of file.entries) {
    ids.push(e.id);
    lookup.set(normalize(e.id), e.id);
    lookup.set(normalize(e.name), e.id);
    for (const a of e.aliases || []) lookup.set(normalize(a), e.id);
  }
  const coerce = (value) => lookup.get(normalize(value)) || null;
  /* Dedupe, drop unknowns (returned separately), clamp length. */
  const coerceList = (values, max) => {
    const ok = [], rejected = [];
    for (const v of values || []) {
      const id = coerce(v);
      if (!id) rejected.push(v);
      else if (!ok.includes(id)) ok.push(id);
    }
    return { ok: ok.slice(0, max), rejected };
  };
  const entries = file.entries.map(e => ({ id: e.id, name: e.name }));
  return { kind: file.kind, version: file.version, ids, entries, coerce, coerceList };
}

function loadVocab(dir) {
  const load = (name) => makeVocab(JSON.parse(fs.readFileSync(path.join(dir, name), 'utf8')));
  return {
    genres: load('genres.json'), subgenres: load('subgenres.json'), moods: load('moods.json'),
    emotions: load('emotions.json'), instruments: load('instruments.json'), useCases: load('use_cases.json')
  };
}

/* ---------- prompt ---------- */

/* The static instruction block: identical for every track and sent FIRST,
   so providers with implicit prompt caching bill the repeated prefix at a
   discount across a batch. Bump PROMPT_VERSION on any change. */
function buildStaticPrompt(vocab) {
  return `You are a professional music metadata analyst tagging tracks for sync licensing libraries. Analyze the attached audio and return ONLY a JSON object with the exact fields specified below.

Judging rubric:
- Choose tags a music supervisor would actually type into a library search, not poetic synonyms.
- Be specific: "hybrid-trailer" beats "cinematic" as a subgenre when it applies.
- 3 to 8 moods; only what the track clearly evidences.
- Base every judgment on the audio itself, not the title.
- Instruments: list ONLY what you clearly and confidently hear. 3-6 accurate entries beat a long guessy list. Omit anything you are unsure of; never pad the list. If a sound is ambiguous between two instruments, choose the more general one or leave it out.
- energy_level calibration: very-low = beatless/ambient/hushed · low = soft groove or sparse pulse · medium = steady groove, moderate intensity · high = driving, dense, loud · very-high = relentless peak intensity. Judge the overall perceived intensity of the busiest sustained section, not the loudest single hit.
- The description is 1-2 sentences, written for a human supervisor: instrumentation, feel, arc, use.
- Estimate the tempo (bpm_estimate) and musical key (key_estimate) yourself, from the audio alone. For tempo, report the rate of the perceived main beat; if the groove is genuinely half-time, report the felt tempo, not the subdivision.

Allowed values — you MUST pick from these lists exactly (ids, kebab-case):
genre (pick 1): ${vocab.genres.ids.join(', ')}
subgenres (0-3): ${vocab.subgenres.ids.join(', ')}
moods (3-8): ${vocab.moods.ids.join(', ')}
emotions (1-4): ${vocab.emotions.ids.join(', ')}
instruments (3-6 clearly heard, most prominent first): ${vocab.instruments.ids.join(', ')}
use_cases (2-6): ${vocab.useCases.ids.join(', ')}
energy_level (pick 1): ${ENERGY_LEVELS.join(', ')}
tempo_feel (pick 1): ${TEMPO_FEELS.join(', ')}
vocals (pick 1): ${VOCALS.join(', ')}
dynamics (0-4): ${DYNAMICS.join(', ')}

Return JSON with exactly these keys:
{"genre": str, "subgenres": [str], "moods": [str], "emotions": [str], "energy_level": str, "tempo_feel": str, "instruments": [str], "lead_instrument": str|null, "vocals": str, "dynamics": [str], "use_cases": [str], "scene_keywords": [str, 3-10 short lowercase phrases like "night-drive", "slow-motion"], "description": str, "bpm_estimate": number, "key_estimate": str like "F# minor"}`;
}

/* The small per-track trailer, sent AFTER the audio so the prefix above
   stays byte-identical across a batch. */
function buildTrackContext({ titleHint, durationS, windowNote }) {
  let out = 'Track context:\n';
  if (titleHint) out += `- Title (from filename, may be unreliable): ${titleHint}\n`;
  out += `- Duration: ${Math.round(durationS)} seconds.\n`;
  if (windowNote) {
    out += `- IMPORTANT: the audio provided is EXCERPTS of a longer track (${windowNote}), joined with brief silences. ` +
      'Judge the whole track from these excerpts; do NOT treat the splice points as musical events ' +
      '(they are not drops, stops or stinger endings).\n';
  }
  return out + 'Now analyze the audio and return the JSON object.';
}

/* Filename hints that look like bounce leftovers rather than titles are
   not passed to the model at all. */
function titleHintFromFilename(filename) {
  const stem = filename.replace(/\.[^.]+$/, '');
  const lower = stem.toLowerCase();
  if (['bounce', 'final', 'master', 'mixdown', 'export', 'untitled', 'v1', 'v2', 'v3'].some(g => lower.includes(g))) return null;
  const cleaned = stem.replace(/[_-]/g, ' ').trim();
  if (cleaned.length < 3 || (cleaned.match(/\p{L}/gu) || []).length < 3) return null;
  return cleaned;
}

/* ---------- validation ---------- */

const kebab = (s) => String(s || '').trim().toLowerCase().replace(/[ _]/g, '-');
const pickEnum = (value, allowed) => { const k = kebab(value); return allowed.includes(k) ? k : null; };

/* Validate and coerce raw model output into the taxonomy. Never invents
   values: anything outside the vocabularies is dropped and flagged. */
function validate(raw, vocab, modelId) {
  if (!raw || typeof raw !== 'object') throw new Error('the model did not return an object');
  let rejection = false;
  let genre = vocab.genres.coerce(raw.genre || '');
  if (!genre) { rejection = true; genre = 'electronic'; } // a genre is required; flagged below
  const take = (list, v, max) => {
    const r = v.coerceList(Array.isArray(list) ? list : [], max);
    if (r.rejected.length) rejection = true;
    return r.ok;
  };
  const energyLevel = pickEnum(raw.energy_level, ENERGY_LEVELS);
  const tempoFeel = pickEnum(raw.tempo_feel, TEMPO_FEELS);
  const vocals = pickEnum(raw.vocals, VOCALS);
  if (!energyLevel) throw new Error('bad energy_level: ' + raw.energy_level);
  if (!tempoFeel) throw new Error('bad tempo_feel: ' + raw.tempo_feel);
  if (!vocals) throw new Error('bad vocals: ' + raw.vocals);

  const sceneKeywords = [];
  for (const kw of Array.isArray(raw.scene_keywords) ? raw.scene_keywords : []) {
    const k = String(kw).trim().toLowerCase().replace(/ /g, '-');
    if (k && !sceneKeywords.includes(k)) sceneKeywords.push(k);
  }
  const description = String(raw.description || '').trim();
  if (!description) throw new Error('empty description');

  const bpmEstimate = Number(raw.bpm_estimate);
  return {
    result: {
      genre,
      subgenres: take(raw.subgenres, vocab.subgenres, 3),
      moods: take(raw.moods, vocab.moods, 8),
      emotions: take(raw.emotions, vocab.emotions, 4),
      energyLevel, tempoFeel,
      instruments: take(raw.instruments, vocab.instruments, 10),
      leadInstrument: raw.lead_instrument ? vocab.instruments.coerce(raw.lead_instrument) : null,
      vocals,
      dynamics: (Array.isArray(raw.dynamics) ? raw.dynamics : []).map(d => pickEnum(d, DYNAMICS)).filter(Boolean),
      useCases: take(raw.use_cases, vocab.useCases, 6),
      sceneKeywords: sceneKeywords.slice(0, 10),
      description,
      bpmEstimate: isFinite(bpmEstimate) && bpmEstimate > 0 ? bpmEstimate : null,
      keyEstimate: raw.key_estimate ? String(raw.key_estimate) : null,
      modelId
    },
    flags: rejection ? ['vocab_rejection'] : []
  };
}

/* Tags entered by hand go through the same vocabularies and the same caps
   as the AI's, so a hand-tagged track and an AI-tagged one use the same
   words. Every field is optional; returns null when nothing was entered. */
const MANUAL_MODEL_ID = 'manual';
function validateManual(input, vocab) {
  input = input || {};
  const take = (list, v, max) => v.coerceList(Array.isArray(list) ? list : [], max).ok;
  const sceneKeywords = [];
  for (const kw of Array.isArray(input.sceneKeywords) ? input.sceneKeywords : []) {
    const k = String(kw).trim().toLowerCase().replace(/\s+/g, '-');
    if (k && !sceneKeywords.includes(k)) sceneKeywords.push(k);
  }
  const result = {
    genre: vocab.genres.coerce(input.genre || '') || '',
    subgenres: take(input.subgenres, vocab.subgenres, 3),
    moods: take(input.moods, vocab.moods, 8),
    emotions: take(input.emotions, vocab.emotions, 4),
    energyLevel: pickEnum(input.energyLevel, ENERGY_LEVELS),
    tempoFeel: pickEnum(input.tempoFeel, TEMPO_FEELS),
    instruments: take(input.instruments, vocab.instruments, 10),
    leadInstrument: input.leadInstrument ? vocab.instruments.coerce(input.leadInstrument) : null,
    vocals: pickEnum(input.vocals, VOCALS),
    dynamics: [...new Set((Array.isArray(input.dynamics) ? input.dynamics : []).map(d => pickEnum(d, DYNAMICS)).filter(Boolean))].slice(0, 4),
    useCases: take(input.useCases, vocab.useCases, 6),
    sceneKeywords: sceneKeywords.slice(0, 10),
    description: String(input.description || '').trim().slice(0, 1000),
    bpmEstimate: null, keyEstimate: null,
    modelId: MANUAL_MODEL_ID
  };
  const empty = !result.genre && !result.description && !result.energyLevel && !result.tempoFeel && !result.vocals && !result.leadInstrument &&
    ['subgenres', 'moods', 'emotions', 'instruments', 'dynamics', 'useCases', 'sceneKeywords'].every(k => !result[k].length);
  return empty ? null : result;
}

/* Replace the descriptive part of a stored analysis with hand-entered tags
   (or remove it, when `descriptive` is null). Measurements are untouched. */
function applyManualTags(analysis, descriptive) {
  const aiFlags = ['vocab_rejection', 'ai_unavailable', 'octave_disagreement', 'relative_key_disagreement', 'mode_disagreement', 'energy_disagreement'];
  return Object.assign({}, analysis, {
    descriptive,
    tags: deriveTags(descriptive, analysis.bpm, analysis.keyRoot, analysis.keyMode),
    flags: analysis.flags.filter(f => !aiFlags.includes(f)),
    aiError: null
  });
}

/* The lists a tag editor offers. */
function vocabForEditor(vocab) {
  const out = { energyLevels: ENERGY_LEVELS, tempoFeels: TEMPO_FEELS, vocals: VOCALS, dynamics: DYNAMICS };
  for (const k of Object.keys(vocab)) out[k] = vocab[k].entries;
  return out;
}

/* Every id's word as a person writes it: { genres: { 'hip-hop': 'Hip Hop' }, ... }. */
function displayNames(vocab) {
  const out = {};
  for (const k of Object.keys(vocab)) {
    out[k] = {};
    vocab[k].entries.forEach(e => { out[k][e.id] = e.name; });
  }
  return out;
}

/* ---------- merge: measurements + the model's read ---------- */

const OCTAVE_TOLERANCE = 0.08; // ±8% around 0.5× / 2×
const KEY_CONF_LLM_WINS = 0.55;
const round2 = (v) => Math.round(v * 100) / 100;

/* "F# minor", "f#m", "Bb major", "A min" → { root, mode }. Flats become the
   sharp spelling used everywhere else. */
function parseKey(s) {
  const t = String(s).trim().toLowerCase().replace(/♯/g, '#').replace(/♭/g, 'b');
  const m = /^([a-g])([#b]?)\s*-?\s*(.*)$/.exec(t);
  if (!m) return null;
  let idx = KEY_ROOTS.indexOf(m[1].toUpperCase());
  if (m[2] === '#') idx = (idx + 1) % 12;
  else if (m[2] === 'b') idx = (idx + 11) % 12;
  const rest = m[3].trim();
  let mode;
  if (rest.startsWith('min') || rest === 'm') mode = 'minor';
  else if (rest.startsWith('maj') || rest === '') mode = 'major';
  else return null;
  return { root: KEY_ROOTS[idx], mode };
}

function isRelativeOrFifth(rootA, modeA, rootB, modeB) {
  const interval = ((KEY_ROOTS.indexOf(rootB) - KEY_ROOTS.indexOf(rootA)) % 12 + 12) % 12;
  if (modeA === 'minor' && modeB === 'major') return interval === 3;
  if (modeA === 'major' && modeB === 'minor') return interval === 9;
  return interval === 7 || interval === 5;
}

function camelot(root, mode) {
  const idx = KEY_ROOTS.indexOf(root);
  if (idx < 0) return '';
  const mod = (v) => ((v % 12) + 12) % 12;
  let code = mode === 'minor' ? mod(mod(idx - 9) * 7) + 8 : mod(idx * 7) + 8;
  code = ((code - 1) % 12) + 1;
  return code + (mode === 'minor' ? 'A' : 'B');
}

/* Flattened search tags: genre + subgenres + moods + instruments + use
   cases + scene keywords + tempo + key, deduped, capped at 25. */
function deriveTags(llm, bpm, keyRoot, keyMode) {
  const tags = [];
  const push = (t) => { if (t && !tags.includes(t) && tags.length < 25) tags.push(t); };
  if (llm) {
    push(llm.genre);
    [llm.subgenres, llm.moods, llm.instruments, llm.useCases, llm.sceneKeywords].forEach(list => list.forEach(push));
  }
  if (bpm > 0) push(Math.round(bpm) + 'bpm');
  push(keyRoot.toLowerCase().replace('#', 'sharp') + '-' + keyMode);
  return tags;
}

/*
 * dsp: the object from dsp.analyze(). llm: validated result or null.
 * filenameBpm: a tempo written in the file or folder name, which is the
 * composer's own statement and beats any detector.
 */
function merge({ dsp, llm, llmFlags, llmError, filenameBpm }) {
  const flags = [...(llmFlags || [])];
  let bpm = dsp.bpm, bpmAlt = dsp.bpmAlt, bpmSource = 'measured', bpmConfidence = dsp.bpmConfidence;
  let keyRoot = dsp.keyRoot, keyMode = dsp.keyMode, keySource = 'measured';

  if (filenameBpm) {
    const close = (a, b) => b > 0 && Math.abs(a / b - 1) < 0.04;
    if (dsp.bpm > 0 && !close(dsp.bpm, filenameBpm) && !close(dsp.bpm, filenameBpm * 2) && !close(dsp.bpm, filenameBpm / 2)) {
      flags.push('filename_bpm_mismatch');
    }
    bpmAlt = close(dsp.bpm, filenameBpm)
      ? (filenameBpm * 2 <= 300 ? round2(filenameBpm * 2) : round2(filenameBpm / 2))
      : round2(dsp.bpm);
    bpm = filenameBpm;
    bpmSource = 'filename';
    bpmConfidence = 0.95;
  } else if (dsp.bpmConfidence < 0.25) {
    flags.push('low_confidence_bpm');
  }
  if (dsp.keyConfidence < 0.35) flags.push('low_confidence_key');

  if (llm) {
    // Tempo: did the model hear the other "octave"? Then make the alternate
    // exactly that reading, so review is one glance.
    if (llm.bpmEstimate && bpm > 0) {
      const ratio = llm.bpmEstimate / bpm;
      const near = (target) => Math.abs(ratio / target - 1) < OCTAVE_TOLERANCE;
      if (near(0.5) || near(2)) {
        flags.push('octave_disagreement');
        bpmAlt = round2(near(2) ? bpm * 2 : bpm / 2);
      }
    }
    // Key: the model wins only where the measurement is genuinely weak.
    const est = llm.keyEstimate ? parseKey(llm.keyEstimate) : null;
    if (est && !(est.root === keyRoot && est.mode === keyMode)) {
      if (est.root === keyRoot) flags.push('mode_disagreement');
      else if (isRelativeOrFifth(keyRoot, keyMode, est.root, est.mode)) flags.push('relative_key_disagreement');
      if (dsp.keyConfidence < KEY_CONF_LLM_WINS) {
        keyRoot = est.root; keyMode = est.mode; keySource = 'ai';
      }
    }
    // Only the AI's judgment is second-guessed; hand-entered tags stand as they are.
    const energyNorm = { 'very-low': 0.1, low: 0.3, medium: 0.5, high: 0.7, 'very-high': 0.9 }[llm.energyLevel];
    if (llm.modelId !== MANUAL_MODEL_ID && Math.abs(energyNorm - dsp.energyProxy) > 0.45) flags.push('energy_disagreement');
  }
  if (llmError) flags.push('ai_unavailable');

  return {
    duration: dsp.duration,
    bpm, bpmAlt, bpmConfidence, bpmSource,
    keyRoot, keyMode, key: keyRoot + ' ' + keyMode, camelot: camelot(keyRoot, keyMode),
    keyConfidence: dsp.keyConfidence, keySource,
    energyProxy: dsp.energyProxy,
    descriptive: llm || null,
    tags: deriveTags(llm, bpm, keyRoot, keyMode),
    flags: [...new Set(flags)],
    aiError: llmError || null,
    promptVersion: PROMPT_VERSION, taxonomyVersion: TAXONOMY_VERSION,
    analyzedAt: new Date().toISOString()
  };
}

/* ---------- Gemini ---------- */

const truncate = (s, n) => (s.length <= n ? s : s.slice(0, n) + '…');
const sleep = (ms) => new Promise(r => setTimeout(r, ms));

/* The schema is enforced by the API as well, so the model cannot return
   nested or renamed shapes whatever its family. */
function responseSchema() {
  const arr = (description) => ({ type: 'ARRAY', items: { type: 'STRING' }, description });
  return {
    type: 'OBJECT',
    properties: {
      genre: { type: 'STRING' },
      subgenres: arr('0-3 subgenre ids'),
      moods: arr('3-8 mood ids'),
      emotions: arr('1-4 emotion ids'),
      energy_level: { type: 'STRING' },
      tempo_feel: { type: 'STRING' },
      instruments: arr('3-6 clearly heard instrument ids'),
      lead_instrument: { type: 'STRING', nullable: true },
      vocals: { type: 'STRING' },
      dynamics: arr('0-4 dynamics ids'),
      use_cases: arr('2-6 use case ids'),
      scene_keywords: arr('3-10 short lowercase phrases'),
      description: { type: 'STRING' },
      bpm_estimate: { type: 'NUMBER' },
      key_estimate: { type: 'STRING' }
    },
    required: ['genre', 'moods', 'energy_level', 'tempo_feel', 'instruments', 'vocals', 'use_cases', 'description', 'bpm_estimate', 'key_estimate']
  };
}

/* Pull the JSON object out of a generateContent response. Thinking models
   can emit several parts; the answer is the last non-thought text. */
function parseGeminiResponse(resp) {
  const parts = (resp && resp.candidates && resp.candidates[0] && resp.candidates[0].content && resp.candidates[0].content.parts) || [];
  const texts = parts.filter(p => !p.thought && typeof p.text === 'string' && p.text.trim());
  if (!texts.length) throw new Error('unexpected response shape: ' + truncate(JSON.stringify(resp), 300));
  const cleaned = texts[texts.length - 1].text.trim().replace(/^```(?:json)?/, '').replace(/```$/, '').trim();
  let value;
  try { value = JSON.parse(cleaned); } catch (e) { throw new Error('the model did not return valid JSON: ' + truncate(cleaned, 200)); }
  // Tolerate a single wrapper: [ {...} ] or { "analysis": {...} }.
  if (Array.isArray(value) && value.length === 1) value = value[0];
  if (value && typeof value === 'object' && !Array.isArray(value)) {
    const vals = Object.values(value);
    if (vals.length === 1 && vals[0] && typeof vals[0] === 'object' && !Array.isArray(vals[0])) value = vals[0];
  }
  return value;
}

/* The key travels in a header, never in the URL. */
async function geminiFetch(url, apiKey, init, fetchImpl) {
  const doFetch = fetchImpl || fetch;
  const res = await doFetch(url, Object.assign({}, init, {
    headers: Object.assign({ 'x-goog-api-key': apiKey }, (init && init.headers) || {}),
    signal: AbortSignal.timeout(180000)
  }));
  return res;
}

async function geminiTag({ apiKey, model, vocab, audio, mime, titleHint, durationS, windowNote, fetchImpl }) {
  const body = JSON.stringify({
    contents: [{
      parts: [
        { text: buildStaticPrompt(vocab) },
        { inline_data: { mime_type: mime, data: Buffer.from(audio).toString('base64') } },
        { text: buildTrackContext({ titleHint, durationS, windowNote }) }
      ]
    }],
    generationConfig: { temperature: 0, response_mime_type: 'application/json', response_schema: responseSchema() }
  });
  const url = `${API_BASE}/${encodeURIComponent(model)}:generateContent`;
  let lastErr = '';
  for (let attempt = 0; attempt < MAX_ATTEMPTS; attempt++) {
    if (attempt > 0) await sleep(1000 * Math.pow(2, attempt));
    let res;
    try {
      res = await geminiFetch(url, apiKey, { method: 'POST', headers: { 'content-type': 'application/json' }, body }, fetchImpl);
    } catch (e) {
      lastErr = 'network error: ' + String(e.message || e);
      continue;
    }
    if (res.ok) return parseGeminiResponse(await res.json());
    const text = await res.text().catch(() => '');
    lastErr = `the AI service answered ${res.status}: ${truncate(text, 300)}`;
    if (res.status < 500 && res.status !== 429) break; // only rate limits and server errors are worth retrying
  }
  throw new Error(lastErr);
}

/* The models THIS key can use for tagging. Also the cheapest way to test a
   key: it spends no tokens. */
async function geminiListModels(apiKey, fetchImpl) {
  const res = await geminiFetch(`${API_BASE}?pageSize=200`, apiKey, { method: 'GET' }, fetchImpl);
  if (!res.ok) {
    const text = await res.text().catch(() => '');
    throw new Error(res.status === 400 || res.status === 403 ? 'the key was not accepted' : `the AI service answered ${res.status}: ${truncate(text, 200)}`);
  }
  const data = await res.json();
  const skip = ['embedding', 'image', 'imagen', 'veo', 'tts', 'live', 'audio-dialog'];
  return (data.models || [])
    .filter(m => (m.supportedGenerationMethods || []).includes('generateContent'))
    .map(m => String(m.name || '').replace(/^models\//, ''))
    .filter(n => n && !skip.some(bad => n.includes(bad)))
    .sort();
}

module.exports = {
  PROMPT_VERSION, TAXONOMY_VERSION, DEFAULT_MODEL,
  loadVocab, makeVocab, normalize, displayNames, buildStaticPrompt, buildTrackContext, titleHintFromFilename,
  validate, validateManual, applyManualTags, vocabForEditor, MANUAL_MODEL_ID, parseKey, camelot, deriveTags, merge, parseGeminiResponse, geminiTag, geminiListModels
};
