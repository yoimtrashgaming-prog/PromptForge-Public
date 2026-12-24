// The mode the page says Auto detect will pick is the one the server picks.
import { autoModeOf, guessedKind, AUTO_SAYS } from '../web/app/auto-mode.js';
import { applyPictureLabels } from '../server/picture-labels.mjs';
import { resolveAutoControls } from '../server/references.mjs';

let failed = 0;
const check = (name, ok, detail = '') => {
  if (!ok) failed += 1;
  console.log(`  ${ok ? 'ok  ' : 'FAIL'} ${name}${ok ? '' : `\n       ${detail}`}`);
};

const KINDS = [['character'], ['place'], ['style'], ['first-frame'], ['last-frame'], ['pose'], ['general'],
  ['character', 'first-frame'], ['place', 'last-frame'], ['first-frame', 'last-frame']];
const picture = (kinds) => ({ kind: 'image', role: 'subject', kinds });
const FILES = [...KINDS.map(picture), { kind: 'video', role: 'motion' }, { kind: 'video', role: 'subject' }, { kind: 'audio', role: 'voice' }];

// What the page sends for a picture, as collectControls builds it.
const sent = ({ kinds, ...f }) => (kinds
  ? { ...f, picture_label: kinds[0] === 'character' ? 'character-1' : kinds[0], picture_kinds: kinds, who: kinds.includes('character') ? [1] : [] }
  : f);
const server = (files) => resolveAutoControls(applyPictureLabels({
  mode: 'Auto detect', picture_labels: true, references: files.map(sent),
})).mode;

const sets = [[]];
for (const a of FILES) {
  sets.push([a]);
  for (const b of FILES) {
    sets.push([a, b]);
    for (const c of FILES) sets.push([a, b, c]);
  }
}
const wrong = sets.filter((s) => autoModeOf(s) !== server(s));
check(`page and server agree on all ${sets.length} mixes of up to three files`, !wrong.length,
  wrong.slice(0, 4).map((s) => `${JSON.stringify(s)} page ${autoModeOf(s)} server ${server(s)}`).join('\n       '));
check('every mode has its words', sets.every((s) => AUTO_SAYS[autoModeOf(s)]));

const guess = (files) => files.map((f) => (f.kind === 'image' ? picture([guessedKind(files)]) : f));
const img = { kind: 'image' };
const audio = { kind: 'audio', role: 'voice' };
const video = { kind: 'video', role: 'motion' };
check('one unlabelled picture is I2VA', server(guess([img])) === 'I2VA');
check('two unlabelled pictures are REF2VA', server(guess([img, img])) === 'REF2VA');
check('a picture beside a voice or a clip is a character',
  guessedKind([img, audio]) === 'character' && guessedKind([video, img]) === 'character');

console.log(failed ? `\n${failed} FAILED` : '\nALL PASSED');
process.exit(failed ? 1 : 0);
