// Exercise the actual request builder without starting a server or loading
// ONNX/Jimp. Unrelated prompt controls are disabled in this focused fixture.
import assert from 'node:assert/strict';
import { fileURLToPath } from 'node:url';
import vm from 'node:vm';
import { serverSource } from './lib/sources.mjs';
import { formatReferences } from '../server/references.mjs';
import { pictureHintLines } from '../server/reference-hints.mjs';

const source = serverSource(fileURLToPath(new URL('..', import.meta.url)));
const start = source.indexOf('function buildUserMessage(');
const end = source.indexOf('\n}\n', start) + 2;
assert.ok(start > 0 && end > start);
const context = vm.createContext({
  console, formatReferences, pictureHintLines, CONTROL_LABELS: {}, registry: { defaults: {} },
  usesLabels: (controls) => Boolean(controls.picture_labels),
  givenCast: (controls) => new Map(Object.entries(controls.cast ?? {}).map(([key, value]) => [/^\d+$/.test(key) ? Number(key) : key, value])),
  pastedStyle: () => null, layoutLines: () => [], creativityFor: () => null,
  detailFor: () => null, lightingFor: () => null, lengthFor: () => null,
  cameraPicks: () => [], directorLines: () => [], directorKeyframes: () => [], keyframeLines: () => [],
});
vm.runInContext(`${source.slice(start, end)}\nglobalThis.build = buildUserMessage;`, context);
const references = [
  { kind: 'image', role: 'subject', subject_group: 'label-character-1', picture_kinds: ['character'], who: [1] },
  { kind: 'image', role: 'subject', subject_group: 'label-character-1', picture_kinds: ['character'], who: [1] },
  { kind: 'image', role: 'general', picture_kinds: ['general'], keep: 'The first frame after the cut in Shot 2.' },
];
const controls = { picture_labels: true, mode: 'REF2VA', references, cast: { 1: 'The adult woman with black hair.' } };
const brief = 'Character 1 walks toward the station in picture 3.';
// No explicit hints: this is the revision/continuation fallback path.
const revision = context.build({ type: 'video' }, brief, controls, '', '', '', [], { carriesImage: true, attachedLabels: ['<Picture 1>', '<Picture 2>', '<Picture 3>'] });
assert.ok(revision.startsWith(`Brief: "${brief}"`));
assert.ok(revision.includes(references[2].keep));
assert.ok(revision.includes('User description of Character 1: The adult woman with black hair.'));
assert.ok(revision.includes('- <Picture 1>') && revision.includes('- <Picture 2>') && revision.includes('- <Picture 3>'));
assert.ok(!/<Subject|ONE subject|no standalone|define a|give it its own line|fully_preserved/.test(revision));
// Generation supplies observations in addition to the same hints.
const hints = pictureHintLines(references, { readings: new Map([['<Picture 3>', 'A station platform.']]) });
const generation = context.build({ type: 'video' }, brief, controls, '', '', '', [], { labelledLines: hints });
assert.ok(generation.startsWith(`Brief: "${brief}"`));
assert.ok(generation.includes('Image-reader observation: A station platform.'));
assert.ok(!/<Subject|ONE subject|no standalone|define a/.test(generation));
// The unlabelled reference path is deliberately preserved.
const unlabelled = context.build({ type: 'video' }, brief, { ...controls, picture_labels: false });
assert.ok(unlabelled.includes('ONE subject'));
console.log('Reference message integration: 9 assertions passed.');
