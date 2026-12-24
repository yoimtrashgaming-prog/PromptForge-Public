// Chat's write_prompt tool: the definition, the arguments, the reply text,
// and the GPU architecture names chat is told.
//
//   node scripts/test-chat-prompt-tool.mjs
//
// No server, no model.

import { promptToolFor, promptToolArgs, promptReply, renderToolFor, renderToolArgs, renderSizeArgs, renderReply, chatLanguageLine, pastedFormat, namedFormats, stepDetail, relativeDetail, detailAskedIn, withForcedModel, chatModesOf, guideToolFor, guideToolModel } from '../server/chat-prompt-tool.mjs';
import { resolveAutoMode } from '../server/references.mjs';
import { architectureOf } from '../server/sysmon.mjs';

let passed = 0;
const failures = [];
function check(what, ok, detail) {
  if (ok) passed += 1;
  else failures.push(`${what}${detail ? ` — ${detail}` : ''}`);
}

const MODELS = [
  { key: 'krea2', name: 'Krea2', format_label: 'Natural language format', meta_segments: ['What changed'] },
  { key: 'wan', name: 'Wan 2.2', format_label: 'Four-layer natural language', meta_segments: ['Layer breakdown', 'Reasoning'] },
];

// ── the definition ───────────────────────────────────────────
const def = promptToolFor(MODELS);
check('named write_prompt', def.function.name === 'write_prompt');
check('every model is offered by key', JSON.stringify(def.function.parameters.properties.model.enum) === '["krea2","wan"]');
check('the description names each model and its format', /krea2 = Krea2 \(Natural language format\)/.test(def.function.description));
check('only the brief is required: no model means the app asks', JSON.stringify(def.function.parameters.required) === '["brief"]');
check('no models, no tool', promptToolFor([]) === null);

// ── the arguments ────────────────────────────────────────────
check('JSON-string arguments are read', promptToolArgs('{"model":"krea2","brief":"a sailor"}', MODELS).model?.key === 'krea2');
check('object arguments are read', promptToolArgs({ model: 'wan', brief: 'a car' }, MODELS).model?.key === 'wan');
check('the model may be given by name', promptToolArgs({ model: 'Krea2', brief: 'x' }, MODELS).model?.key === 'krea2');
check('an unknown model asks which one, naming them', promptToolArgs({ model: 'sunset', brief: 'x' }, MODELS).error === 'Which model should this prompt be for? I can write one for Krea2, Wan 2.2.');
check('a missing model asks too', /^Which model/.test(promptToolArgs({ brief: 'x' }, MODELS).error ?? ''));
check('an empty brief is an error', /No description/.test(promptToolArgs({ model: 'krea2', brief: ' ' }, MODELS).error ?? ''));
check('unreadable JSON is an error, not a throw', /not readable/.test(promptToolArgs('{oops', MODELS).error ?? ''));

// ── the reply ────────────────────────────────────────────────
const one = promptReply(MODELS[0], [{ label: 'Enhanced prompt', body: 'A sailor in a storm.' }, { label: 'What changed', body: 'notes' }]);
check('a single segment is shown bare, as written', one.includes('\n\nA sailor in a storm.\n\n'), one);
check('meta segments stay out', !one.includes('notes'), one);
check('it says which writer wrote it', one.startsWith('Krea2 prompt, written by the Krea2 prompt writer:'), one);
check('it points at the tab', /open the Krea2 tab/.test(one));
const two = promptReply(MODELS[1], [{ label: 'Positive prompt', body: 'A car drifts.' }, { label: 'Negative prompt', body: 'blur' }, { label: 'Reasoning', body: 'why' }]);
check('several segments are labelled', two.includes('Positive prompt:\nA car drifts.') && two.includes('Negative prompt:\nblur'), two);
check('N/A segments are left out', !promptReply(MODELS[1], [{ label: 'Positive prompt', body: 'x' }, { label: 'Negative prompt', body: 'N/A' }]).includes('Negative'));
check('what the chat model said first comes first', promptReply(MODELS[0], [{ label: 'Enhanced prompt', body: 'p' }], 'Here you go.').startsWith('Here you go.\n\nKrea2 prompt'));

// ── render_picture ───────────────────────────────────────────
const rdef = renderToolFor(MODELS.slice(0, 1));
check('render_picture is named and offers only the models given', rdef.function.name === 'render_picture' && JSON.stringify(rdef.function.parameters.properties.model.enum) === '["krea2"]');
check('...says the app asks when the model is left out', /model left out, the app asks/.test(rdef.function.description));
check('...as a fact, with no order in it (12 Nov 2026)', !/Never|Call it whenever|instead of/.test(rdef.function.description + def.function.description));
check('write_prompt says the writer rewrites what it is given', /rewritten, not kept/.test(def.function.description));
check('no renderable models, no tool', renderToolFor([]) === null);
check('same_prompt is read as a boolean', renderToolArgs({ model: 'krea2', brief: 'x', same_prompt: true }, MODELS).same === true);
check('...and as the string a backend may send', renderToolArgs('{"model":"krea2","brief":"x","same_prompt":"true"}', MODELS).same === true);
check('...off when absent', renderToolArgs({ model: 'krea2', brief: 'x' }, MODELS).same === false);
check('an unknown model asks which to render with', /render with Krea2/.test(renderToolArgs({ model: 'nope', brief: 'x' }, MODELS).error ?? ''));
const rr = renderReply(MODELS[0], [{ label: 'Enhanced prompt', body: 'A sailor.' }], { settings: { steps: 8, width: 832, height: 1216, seed: 5, model_file: 'krea2_turbo.safetensors' }, ms: 16800 }, 'Here it is.');
check('the render reply carries the prompt that was drawn', rr.includes('A sailor.'), rr);
check('...and how it was made', rr.endsWith('Rendered with Krea2 · krea2_turbo · 8 steps · 832×1216 · seed 5 · 16.8 s'), rr);
check('...not the "open the tab" line meant for a prompt alone', !/open the Krea2 tab/.test(rr));
check('...after what the chat model said', rr.startsWith('Here it is.'));

// ── render size (5 Oct: "1:1 at around 1080p" drew 832x1216) ──
const T = [480, 720, 1080, 1440];
const sz = (a) => JSON.stringify(renderSizeArgs(a, T));
check('the tool offers aspect and resolution', 'aspect' in rdef.function.parameters.properties && 'resolution' in rdef.function.parameters.properties);
check('renderToolArgs passes them through', renderToolArgs('{"model":"krea2","brief":"x","aspect":"1:1","resolution":"1080p"}', MODELS).aspect === '1:1');
check('1:1 at 1080p', sz({ aspect: '1:1', resolution: '1080p' }) === '{"aspect":"1:1","tier":1080}', sz({ aspect: '1:1', resolution: '1080p' }));
check('square is 1:1', sz({ aspect: 'square' }) === '{"aspect":"1:1","tier":null}');
check('1x1 is 1:1', sz({ aspect: '1x1' }) === '{"aspect":"1:1","tier":null}');
check('a pixel size gives ratio and short side', sz({ resolution: '1920x1080' }) === '{"aspect":"1920:1080","tier":1080}', sz({ resolution: '1920x1080' }));
check('a named aspect beats a pixel size', sz({ aspect: '1:1', resolution: '1920x1080' }) === '{"aspect":"1:1","tier":1080}');
check('a tier snaps to the nearest offered', sz({ resolution: '1024' }) === '{"aspect":null,"tier":1080}');
check('4k snaps to the top tier', sz({ resolution: '4K' }) === '{"aspect":null,"tier":1440}');
check('nothing asked, nothing set', sz({}) === '{"aspect":null,"tier":null}');

// ── format, detail, language (11 Nov 2026) ──────────────────
const MOSS = { key: 'moss', name: 'MOSS', modes: ['Natural language', 'Hybrid', 'Layout JSON'] };
const H3 = { key: 'h3', name: 'MiniMax H3', modes: ['REF2VA', 'Auto detect', 'T2VA', 'I2VA'] };
const withModes = promptToolFor([...MODELS, MOSS, H3]).function.parameters.properties;
check('format lists each model with its formats', /MOSS: Natural language, Hybrid, Layout JSON/.test(withModes.format?.description ?? ''));
check('detail is offered, 1 to 10', withModes.detail?.minimum === 1 && withModes.detail?.maximum === 10);
check('no model with formats, no format argument', !('format' in promptToolFor(MODELS).function.parameters.properties));
check('render_picture takes them too', 'format' in renderToolFor([MOSS]).function.parameters.properties);
check('a format is matched case-blind', promptToolArgs({ model: 'moss', brief: 'x', format: 'layout json' }, [MOSS]).mode === 'Layout JSON');
check('an unknown format is an error naming the real ones', /Natural language, Hybrid, Layout JSON/.test(promptToolArgs({ model: 'moss', brief: 'x', format: 'tags' }, [MOSS]).error ?? ''));
check('no format, no mode', promptToolArgs({ model: 'moss', brief: 'x' }, [MOSS]).mode === null);
check('a format on a model without formats is ignored', promptToolArgs({ model: 'krea2', brief: 'x', format: 'Hybrid' }, MODELS).mode === null);
check('detail is read', promptToolArgs({ model: 'krea2', brief: 'x', detail: 3 }, MODELS).detail === 3);
check('detail as a string is read', promptToolArgs('{"model":"krea2","brief":"x","detail":"9"}', MODELS).detail === 9);
check('detail is clamped', promptToolArgs({ model: 'krea2', brief: 'x', detail: 40 }, MODELS).detail === 10);
check('no detail, null', promptToolArgs({ model: 'krea2', brief: 'x' }, MODELS).detail === null);
check('English adds no language line', chatLanguageLine('en') === '');
check('French asks for French', /in French/.test(chatLanguageLine('fr')));

// ── the format a pasted prompt is in (12 Nov 2026) ──────────
const H3FULL = {
  ...H3,
  modes: ['REF2VA', 'Auto detect', 'T2VA', 'I2VA', 'FL2VA', 'L2VA'],
  segments: ['Subject definitions', 'Summary', 'Retention analysis', 'Detailed description', 'Soundscape', 'Music', 'Reasoning'],
  segments_by_mode: { T2VA: ['Detailed description', 'Soundscape', 'Music', 'Reasoning'], I2VA: ['Detailed description', 'Soundscape', 'Music', 'Reasoning'], 'REF2VA labelled': ['Subject definitions', 'Summary', 'Detailed description', 'Soundscape', 'Music', 'Reasoning'] },
};
const BASE = 'Detailed description:\n[Shot 1] x\n\nSoundscape:\nwind\n\nMusic:\npiano';
check('a base prompt with no picture is T2VA', pastedFormat(H3FULL, BASE, resolveAutoMode) === 'T2VA');
check('a base prompt with <Picture 1> is I2VA, not REF2VA', pastedFormat(H3FULL, BASE.replace('x', '<Picture 1> opens'), resolveAutoMode) === 'I2VA');
check('two pictures in a base prompt is FL2VA', pastedFormat(H3FULL, BASE.replace('x', '<Picture 1> to <Picture 2>'), resolveAutoMode) === 'FL2VA');
check('Subject definitions make it REF2VA', pastedFormat(H3FULL, `Subject definitions:\n<Subject 1>\n\n${BASE}`, resolveAutoMode) === 'REF2VA');
check('segment markers are read too', pastedFormat(H3FULL, '===SEGMENT: Detailed description===\n<Picture 1> a', resolveAutoMode) === 'I2VA');
check('no pasted prompt, no format', pastedFormat(H3FULL, 'a woman on a roof', resolveAutoMode) === null);
check('a model without Auto detect is left alone', pastedFormat(MOSS, 'Enhanced prompt:\nx', resolveAutoMode) === null);
check('a format the person named is found', JSON.stringify(namedFormats(H3FULL, ['voici mon prompt i2va'])) === '["I2VA"]');
check('...two named are both returned', namedFormats(H3FULL, ['passe ce I2VA en REF2VA']).length === 2);
check('...Auto detect never counts as named', namedFormats(H3FULL, ['auto detect']).length === 0);
// ── detail steps from the last prompt (13 Nov 2026) ─────────
check('no earlier prompt: the level chat asked for', stepDetail(9, NaN) === 9);
check('...and nothing asked stays nothing', stepDetail(null, undefined) === null);
check('nothing asked keeps the last level', stepDetail(null, 7) === 7);
check('a small change goes through', stepDetail(6, 4) === 6);
check('"a bit more detailed" from 3 to 10 lands on 5', stepDetail(10, 3) === 5);
check('"too much" from 10 to 2 lands on 8', stepDetail(2, 10) === 8);
check('a number the person typed is theirs', stepDetail(10, 3, 'make it detail 10') === 10);
check('...but not when it is part of another number', stepDetail(1, 7, 'about 10 lines') === 5);
check('"a bit more detailed" reads as more', detailAskedIn('Can you make it a bit more detailed?') === 1);
check('"too much, make it shorter" reads as less', detailAskedIn("That's too much, make it shorter.") === -1);
check('"replace the train" reads as neither', detailAskedIn('Replace the train with a tram.') === 0);
check('more asked, no number sent: two steps up', relativeDetail(null, 3, 'make it more detailed') === 5);
check('less asked, chat sent a bigger number: two steps down', relativeDetail(7, 5, 'too long') === 3);
check('a number chat sent in the asked direction is kept', relativeDetail(9, 5, 'longer please') === 9);
check('...and then held to two steps', stepDetail(relativeDetail(9, 5, 'longer please'), 5, 'longer please') === 7);
check('never past 10', relativeDetail(null, 9, 'longer') === 10);
// ── the model picked in the chat settings (13 Nov 2026) ─────
check('no model in the call: the picked one', withForcedModel('{"brief":"x"}', MODELS, 'krea2').model === 'krea2');
check('a model the call names is overridden by the forced one', withForcedModel({ model: MODELS[1].key, brief: 'x' }, MODELS, 'krea2').model === 'krea2');
check('Auto: a model the call names is kept', withForcedModel({ model: MODELS[1].key, brief: 'x' }, MODELS, '').model === MODELS[1].key);
check('a model that is none of ours: the picked one', withForcedModel({ model: 'sunset', brief: 'x' }, MODELS, 'krea2').model === 'krea2');
check('nothing picked: the call as it came', withForcedModel('{"brief":"x"}', MODELS, '') === '{"brief":"x"}');
check('a picked model that no longer exists is ignored', withForcedModel('{"brief":"x"}', MODELS, 'gone') === '{"brief":"x"}');
check('...and then the app still asks which model', /^Which model/.test(promptToolArgs(withForcedModel('{"brief":"x"}', MODELS, ''), MODELS).error ?? ''));

// ── formats chat may write (chat_modes, 13 Nov 2026) ────────
const LTXISH = { key: 'ltxish', name: 'LTX-ish', modes: ['Paragraph', 'Director'], chat_modes: ['Paragraph'] };
check('chat_modes narrows what chat writes', JSON.stringify(chatModesOf(LTXISH)) === '["Paragraph"]');
check('no chat_modes: every mode', chatModesOf({ modes: ['A', 'B'] }).length === 2);
check('a chat_mode the model lacks is ignored', JSON.stringify(chatModesOf({ modes: ['A', 'B'], chat_modes: ['Z'] })) === '["A","B"]');
check('a model left with one chat format gets no format argument', !promptToolFor([LTXISH]).function.parameters.properties.format);

check('the write_prompt detail says how it steps', /at most 2 steps/.test(def.function.parameters.properties.detail.description));

check('French reply labels', promptReply(MODELS[0], [{ label: 'Enhanced prompt', body: 'p' }], '', 'fr').includes('Prompt Krea2, écrit par'));
check('French error', /^Pour quel modèle/.test(promptToolArgs({ model: 'nope', brief: 'x' }, MODELS, 'fr').error ?? ''));
check('French render question', /^Avec quel modèle/.test(renderToolArgs({ model: 'nope', brief: 'x' }, MODELS, 'fr').error ?? ''));
check('an unknown language falls back to English', promptReply(MODELS[0], [{ label: 'Enhanced prompt', body: 'p' }], '', 'xx').includes('Krea2 prompt, written by'));

// ── architecture names ───────────────────────────────────────
check('7.0 is Volta (this box\'s V100)', architectureOf('7.0') === 'Volta');
check('6.1 is Pascal (the P40)', architectureOf('6.1') === 'Pascal');
check('8.6 is Ampere (a 3080 Ti)', architectureOf('8.6') === 'Ampere');
check('8.9 is Ada Lovelace', architectureOf('8.9') === 'Ada Lovelace');
check('12.0 is Blackwell', architectureOf('12.0') === 'Blackwell');
check('nothing known, no name', architectureOf(undefined) === null && architectureOf('[N/A]') === null);

// ── read_guide, 17 Nov 2026 ───────────────────────────────────
// With the prompt tool off, chat opens a model's guide instead of guessing.
{
  const guides = new Map([['MiniMax H3', ['a.md']], ['Illustrious XL', ['b.md']]]);
  const def = guideToolFor(guides);
  check('read_guide lists every model with a guide', def?.function.name === 'read_guide' && def.function.parameters.properties.model.enum.join('|') === 'MiniMax H3|Illustrious XL', JSON.stringify(def));
  check('no guides, no tool', guideToolFor(new Map()) === null);
  check('a model named exactly', guideToolModel('{"model":"MiniMax H3"}', guides) === 'MiniMax H3');
  check('a model named loosely', guideToolModel({ model: 'h3' }, guides) === 'MiniMax H3' && guideToolModel({ model: 'illustrious' }, guides) === 'Illustrious XL');
  check('nothing that matches, null', guideToolModel({ model: 'Sora' }, guides) === null && guideToolModel('not json', guides) === null);
}

// ── longer and shorter: the prompt, or something in it (24 Dec 2026) ──
for (const said of ['make her hair shorter', 'the skirt is too long', 'give her longer hair', 'too much red', 'make his coat a bit longer', 'add more depth of field']) {
  check(`"${said}" is about the picture`, detailAskedIn(said) === 0, String(detailAskedIn(said)));
}
for (const said of ['it should be longer', 'the prompt should be longer', 'make it longer with a castle', 'make it 2x longer', 'give me a longer anima prompt', 'a bit longer pls', 'can we go longer']) {
  check(`"${said}" asks for more`, detailAskedIn(said) === 1, String(detailAskedIn(said)));
}
for (const said of ['shorter, like 4 lines', 'the result is too long', 'thats too long', "that's too much", 'make it shorter (max 50 words)', 'bit shorter, and make her hair red', 'too long for me', 'make them shorter', 'the last one was too long']) {
  check(`"${said}" asks for less`, detailAskedIn(said) === -1, String(detailAskedIn(said)));
}

for (const [said, way] of [['make the whole thing shorter', -1], ['a much longer version', 1], ['make it a tad shorter', -1], ['the response is too long', -1], ['the negative is too long', -1]]) {
  check(`"${said}" is about the prompt`, detailAskedIn(said) === way, String(detailAskedIn(said)));
}

if (failures.length) {
  console.log(`\n${failures.length} FAILED:`);
  for (const f of failures) console.log(`  ${f}`);
  process.exit(1);
}
console.log(`ALL PASSED (${passed})`);
