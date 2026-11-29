import assert from 'node:assert/strict';
import { pictureHintLines, pictureHintUnits, pictureObservationMessage } from '../server/reference-hints.mjs';

const image = (picture_kinds, extra = {}) => ({ kind: 'image', picture_kinds, ...extra });
const refs = [
  image(['character', 'first-frame'], { who: [1], who_hints: { 1: 'the woman with black hair' }, keep: 'Use her face from this picture.', boxes: [{ n: 1, box: [0, 0, 0.5, 1] }] }),
  { kind: 'video', role: 'motion' },
  image(['general'], { who: [2], keep: 'This is the frame immediately after the cut in Shot 2.', drop: 'The sign reading "Station".' }),
  { kind: 'audio', role: 'voice' },
  image(['pose'], { who: [1, 2], who_axis: 'z' }),
  image(['place', 'style', 'last-frame']),
];
const cards = new Map([[1, 'Black hair, red coat.'], ['general@2', 'A hand beside a blue suitcase.']]);
const readings = new Map([['<Picture 2>', 'A blue suitcase in a station.']]);
const output = pictureHintLines(refs, { cards, readings }).join('\n');
assert.deepEqual(pictureHintUnits(refs).map((unit) => unit.tag), ['<Picture 1>', '<Picture 2>', '<Picture 3>', '<Picture 4>']);
assert.ok(output.includes('User-selected role: Character, First frame'));
assert.ok(output.includes('User identification of Character 1: the woman with black hair'));
assert.ok(output.includes('User description of Character 1: Black hair, red coat.'));
assert.ok(output.includes('normalized x1, y1, x2, y2): 0, 0, 0.5, 1'));
const general = output.split('- <Picture 2>')[1].split('- <Picture 3>')[0];
assert.ok(general.includes(refs[2].keep) && general.includes(refs[2].drop));
assert.ok(general.includes(cards.get('general@2')) && general.includes(readings.get('<Picture 2>')));
assert.ok(!/User-selected role|User-identified characters|Subject|not as a character/.test(general));
assert.ok(output.includes('User-selected characters for this pose: Character 1, Character 2'));
assert.ok(output.includes('User-selected order: front to back'));
assert.ok(output.includes('User-selected role: Place, Style, Last frame'));
assert.ok(!/<Subject|fully_preserved|partially_preserved|define a|must|never|only the stance|opens on it exactly|the shots happen here/i.test(output));
const unit = pictureHintUnits([image(['general']), image(['general'], { keep: 'Compare with <Picture 1>.' })])[1];
const observation = pictureObservationMessage(unit, 'Character 1 walks past <Picture 1>.');
assert.ok(observation.includes('- <Picture 2>'));
assert.ok(observation.includes('Compare with <Picture 1>.'));
assert.ok(observation.includes('Character 1 walks past <Picture 1>.'));
assert.equal(pictureHintUnits([]).length, 0);
console.log('Reference hints: 16 assertions passed.');
