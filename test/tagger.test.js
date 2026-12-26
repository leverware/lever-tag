const test = require('node:test');
const assert = require('node:assert');
const path = require('path');
const tagger = require('../lib/tagger');

const vocab = tagger.loadVocab(path.join(__dirname, '..', 'vocab'));

const RAW = {
  genre: 'Neo Classical', subgenres: ['minimalism'], moods: ['MELANCHOLY', 'uplifting', 'Optimistic', 'hopeful', 'made-up-mood'],
  emotions: [], energy_level: 'Very Low', tempo_feel: 'laid_back', instruments: ['piano', 'cello'], lead_instrument: 'piano',
  vocals: 'instrumental', dynamics: ['builds', 'explodes'], use_cases: ['documentary'],
  scene_keywords: ['Night Drive', 'night-drive', 'slow motion'], description: ' A quiet piano piece. ',
  bpm_estimate: 60, key_estimate: 'A minor'
};
const DSP = { duration: 120, bpm: 120, bpmAlt: 60, bpmConfidence: 0.6, keyRoot: 'C', keyMode: 'major', keyConfidence: 0.9, lufs: -14, truePeak: -1, energyProxy: 0.2 };

test('vocabulary: aliases and names map to canonical ids; unknowns are refused', () => {
  assert.strictEqual(vocab.genres.coerce('neoclassical'), 'neo-classical');
  assert.strictEqual(vocab.genres.coerce('Hip Hop'), 'hip-hop');
  assert.strictEqual(vocab.moods.coerce('MELANCHOLY'), 'melancholic');
  assert.strictEqual(vocab.genres.coerce('polka-dubstep-fusion'), null);
});

test('the prompt lists every vocabulary and never mentions the measurements', () => {
  const p = tagger.buildStaticPrompt(vocab);
  for (const v of Object.values(vocab)) assert.ok(p.includes(v.ids.join(', ')));
  assert.strictEqual(p, tagger.buildStaticPrompt(vocab), 'identical for every track');
  const ctx = tagger.buildTrackContext({ titleHint: 'Sunset Drive', durationS: 421.6, windowNote: 'first 150s + middle 120s + last 60s of a 422s track' });
  assert.ok(ctx.includes('Sunset Drive') && ctx.includes('422 seconds') && ctx.includes('EXCERPTS'));
  assert.ok(!tagger.buildTrackContext({ titleHint: null, durationS: 10 }).includes('Title'));
});

test('file names that are bounce leftovers are not offered as title hints', () => {
  assert.strictEqual(tagger.titleHintFromFilename('Sunset_Drive.wav'), 'Sunset Drive');
  assert.strictEqual(tagger.titleHintFromFilename('final mix v2.wav'), null);
  assert.strictEqual(tagger.titleHintFromFilename('01.wav'), null);
});

test('validation coerces into the taxonomy and flags what it dropped', () => {
  const { result, flags } = tagger.validate(RAW, vocab, 'test-model');
  assert.strictEqual(result.genre, 'neo-classical');
  assert.deepStrictEqual(result.moods, ['melancholic', 'uplifting', 'hopeful']);
  assert.strictEqual(result.energyLevel, 'very-low');
  assert.strictEqual(result.tempoFeel, 'laid-back');
  assert.deepStrictEqual(result.dynamics, ['builds']);
  assert.deepStrictEqual(result.sceneKeywords, ['night-drive', 'slow-motion']);
  assert.strictEqual(result.description, 'A quiet piano piece.');
  assert.deepStrictEqual(flags, ['vocab_rejection']);
});

test('validation refuses answers it cannot defend', () => {
  assert.throws(() => tagger.validate(Object.assign({}, RAW, { energy_level: 'loud' }), vocab, 'm'), /energy_level/);
  assert.throws(() => tagger.validate(Object.assign({}, RAW, { description: ' ' }), vocab, 'm'), /description/);
  assert.throws(() => tagger.validate('nope', vocab, 'm'));
});

test('key parsing', () => {
  assert.deepStrictEqual(tagger.parseKey('F# minor'), { root: 'F#', mode: 'minor' });
  assert.deepStrictEqual(tagger.parseKey('f#m'), { root: 'F#', mode: 'minor' });
  assert.deepStrictEqual(tagger.parseKey('Bb major'), { root: 'A#', mode: 'major' });
  assert.deepStrictEqual(tagger.parseKey('Cb'), { root: 'B', mode: 'major' });
  assert.deepStrictEqual(tagger.parseKey('A min'), { root: 'A', mode: 'minor' });
  assert.strictEqual(tagger.parseKey('H major'), null);
});

test('merge: measurements only', () => {
  const a = tagger.merge({ dsp: DSP, llm: null });
  assert.strictEqual(a.bpm, 120);
  assert.strictEqual(a.key, 'C major');
  assert.strictEqual(a.camelot, '8B');
  assert.deepStrictEqual(a.tags, ['120bpm', 'c-major']);
  assert.deepStrictEqual(a.flags, []);
});

test('merge: the AI hearing half time is flagged; a confident key measurement stands', () => {
  const llm = tagger.validate(RAW, vocab, 'm').result;
  const a = tagger.merge({ dsp: DSP, llm, llmFlags: [] });
  assert.ok(a.flags.includes('octave_disagreement'));
  assert.strictEqual(a.bpmAlt, 60);
  assert.ok(a.flags.includes('relative_key_disagreement'));
  assert.strictEqual(a.key, 'C major');
  assert.strictEqual(a.keySource, 'measured');
  assert.strictEqual(a.tags[0], 'neo-classical');
  assert.ok(a.tags.includes('piano') && a.tags.includes('night-drive') && a.tags.includes('120bpm'));
});

test('merge: a weak key measurement yields to the AI', () => {
  const llm = tagger.validate(RAW, vocab, 'm').result;
  const a = tagger.merge({ dsp: Object.assign({}, DSP, { keyConfidence: 0.3 }), llm });
  assert.strictEqual(a.key, 'A minor');
  assert.strictEqual(a.camelot, '8A');
  assert.strictEqual(a.keySource, 'ai');
  assert.ok(a.flags.includes('low_confidence_key'));
});

test('merge: a tempo in the file name wins, and a clash with the detector is flagged', () => {
  const agree = tagger.merge({ dsp: DSP, llm: null, filenameBpm: 120 });
  assert.strictEqual(agree.bpmSource, 'filename');
  assert.deepStrictEqual(agree.flags, []);
  const half = tagger.merge({ dsp: DSP, llm: null, filenameBpm: 60 });
  assert.strictEqual(half.bpm, 60);
  assert.strictEqual(half.bpmAlt, 120);
  assert.deepStrictEqual(half.flags, []);
  const clash = tagger.merge({ dsp: DSP, llm: null, filenameBpm: 97 });
  assert.strictEqual(clash.bpm, 97);
  assert.ok(clash.flags.includes('filename_bpm_mismatch'));
});

test('merge: an AI failure is recorded, not hidden', () => {
  const a = tagger.merge({ dsp: DSP, llm: null, llmError: 'the AI service answered 503' });
  assert.ok(a.flags.includes('ai_unavailable'));
  assert.strictEqual(a.aiError, 'the AI service answered 503');
});

test('tags entered by hand use the same vocabulary and caps, and every field is optional', () => {
  assert.strictEqual(tagger.validateManual({}, vocab), null);
  assert.strictEqual(tagger.validateManual({ genre: 'no-such-genre', moods: ['made-up'], sceneKeywords: [' '] }, vocab), null);
  const d = tagger.validateManual({
    genre: 'Hip Hop', moods: ['MELANCHOLY', 'made-up', 'hopeful'], subgenres: vocab.subgenres.ids.slice(0, 5),
    energyLevel: 'high', vocals: 'nonsense', dynamics: ['builds', 'builds', 'explodes'], sceneKeywords: ['Night  Drive', 'night drive'], description: '  Mine. '
  }, vocab);
  assert.strictEqual(d.genre, 'hip-hop');
  assert.deepStrictEqual(d.moods, ['melancholic', 'hopeful']);
  assert.strictEqual(d.subgenres.length, 3);
  assert.deepStrictEqual([d.energyLevel, d.tempoFeel, d.vocals], ['high', null, null]);
  assert.deepStrictEqual(d.dynamics, ['builds']);
  assert.deepStrictEqual(d.sceneKeywords, ['night-drive']);
  assert.strictEqual(d.description, 'Mine.');
  assert.strictEqual(d.modelId, 'manual');
});

test('hand tags replace the AI part of a record and leave the measurements alone', () => {
  const ai = tagger.merge({ dsp: Object.assign({}, DSP, { keyConfidence: 0.3 }), llm: tagger.validate(RAW, vocab, 'm').result, llmFlags: ['vocab_rejection'] });
  const mine = tagger.validateManual({ genre: 'pop', moods: ['fun'], energyLevel: 'very-high' }, vocab);
  const a = tagger.applyManualTags(ai, mine);
  assert.deepStrictEqual([a.bpm, a.key, a.lufs], [ai.bpm, ai.key, ai.lufs]);
  assert.deepStrictEqual(a.tags, ['pop', 'fun', '120bpm', 'a-minor']);
  assert.deepStrictEqual(a.flags, ['low_confidence_key']);
  const cleared = tagger.applyManualTags(a, null);
  assert.strictEqual(cleared.descriptive, null);
  assert.deepStrictEqual(cleared.tags, ['120bpm', 'a-minor']);
  // Measuring again keeps hand tags and does not second-guess them.
  const again = tagger.merge({ dsp: DSP, llm: mine, llmFlags: [] });
  assert.deepStrictEqual(again.flags, []);
  assert.strictEqual(again.descriptive.genre, 'pop');
});

test('the editor is offered every list', () => {
  const v = tagger.vocabForEditor(vocab);
  assert.deepStrictEqual(v.genres[0], { id: vocab.genres.ids[0], name: v.genres[0].name });
  ['genres', 'subgenres', 'moods', 'emotions', 'instruments', 'useCases', 'energyLevels', 'tempoFeels', 'vocals', 'dynamics'].forEach(k => assert.ok(v[k].length > 3, k));
});

test('reading the model answer: thoughts, code fences and wrappers are tolerated', () => {
  const wrap = (text) => ({ candidates: [{ content: { parts: [{ text: 'thinking…', thought: true }, { text }] } }] });
  assert.deepStrictEqual(tagger.parseGeminiResponse(wrap('{"genre":"pop"}')), { genre: 'pop' });
  assert.deepStrictEqual(tagger.parseGeminiResponse(wrap('```json\n{"genre":"pop"}\n```')), { genre: 'pop' });
  assert.deepStrictEqual(tagger.parseGeminiResponse(wrap('{"analysis":{"genre":"pop"}}')), { genre: 'pop' });
  assert.deepStrictEqual(tagger.parseGeminiResponse(wrap('[{"genre":"pop","moods":[]}]')), { genre: 'pop', moods: [] });
  assert.throws(() => tagger.parseGeminiResponse(wrap('sorry, no')), /valid JSON/);
  assert.throws(() => tagger.parseGeminiResponse({}), /unexpected/);
});

function fakeFetch(responses, calls) {
  return async (url, init) => {
    calls.push({ url, init });
    const r = responses.shift();
    if (r instanceof Error) throw r;
    return { ok: r.status === 200, status: r.status, json: async () => r.body, text: async () => JSON.stringify(r.body || '') };
  };
}
const answer = { candidates: [{ content: { parts: [{ text: JSON.stringify(RAW) }] } }] };

test('the request: key in a header, never in the URL; prompt first, then audio, then context', async () => {
  const calls = [];
  const raw = await tagger.geminiTag({
    apiKey: 'SECRET-KEY', model: 'gemini-test', vocab, audio: new Uint8Array([1, 2, 3]), mime: 'audio/wav',
    titleHint: 'Sunset Drive', durationS: 100, windowNote: null, fetchImpl: fakeFetch([{ status: 200, body: answer }], calls)
  });
  assert.strictEqual(raw.genre, 'Neo Classical');
  assert.strictEqual(calls.length, 1);
  assert.ok(!calls[0].url.includes('SECRET-KEY'));
  assert.ok(calls[0].url.endsWith('/gemini-test:generateContent'));
  assert.strictEqual(calls[0].init.headers['x-goog-api-key'], 'SECRET-KEY');
  const body = JSON.parse(calls[0].init.body);
  const parts = body.contents[0].parts;
  assert.strictEqual(parts[0].text, tagger.buildStaticPrompt(vocab));
  assert.deepStrictEqual(parts[1].inline_data, { mime_type: 'audio/wav', data: 'AQID' });
  assert.ok(parts[2].text.includes('Sunset Drive'));
  assert.strictEqual(body.generationConfig.temperature, 0);
});

test('the request: a refused key fails at once with no retry, and the key stays out of the error', async () => {
  const calls = [];
  await assert.rejects(
    tagger.geminiTag({ apiKey: 'SECRET-KEY', model: 'm', vocab, audio: new Uint8Array(1), mime: 'audio/wav', durationS: 1,
      fetchImpl: fakeFetch([{ status: 403, body: { error: 'denied' } }], calls) }),
    (e) => /403/.test(e.message) && !e.message.includes('SECRET-KEY'));
  assert.strictEqual(calls.length, 1);
});

test('the request: a busy service is retried', { timeout: 20000 }, async () => {
  const calls = [];
  const raw = await tagger.geminiTag({ apiKey: 'k', model: 'm', vocab, audio: new Uint8Array(1), mime: 'audio/wav', durationS: 1,
    fetchImpl: fakeFetch([{ status: 503, body: {} }, { status: 200, body: answer }], calls) });
  assert.strictEqual(raw.vocals, 'instrumental');
  assert.strictEqual(calls.length, 2);
});

test('listing models keeps only those that can tag', async () => {
  const calls = [];
  const models = await tagger.geminiListModels('k', fakeFetch([{ status: 200, body: { models: [
    { name: 'models/gemini-b', supportedGenerationMethods: ['generateContent'] },
    { name: 'models/gemini-a', supportedGenerationMethods: ['generateContent'] },
    { name: 'models/text-embedding-1', supportedGenerationMethods: ['embedContent'] },
    { name: 'models/gemini-tts', supportedGenerationMethods: ['generateContent'] }
  ] } }], calls));
  assert.deepStrictEqual(models, ['gemini-a', 'gemini-b']);
  await assert.rejects(tagger.geminiListModels('bad', fakeFetch([{ status: 400, body: {} }], [])), /not accepted/);
});
