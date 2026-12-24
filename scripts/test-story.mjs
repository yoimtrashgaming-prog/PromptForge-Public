// A video story in parts: the plan, what each part is told, and the clean-up.
import { cutBackReferences, cutStrayFields, liftFields, nextMessages, parsePlan, planMessages, readStory, storyBrief } from '../server/story.mjs';

let failed = 0;
const check = (name, ok, got) => { if (!ok) failed++; console.log(`${ok ? '  ok  ' : '  FAIL'} ${name}${ok ? '' : ` - ${JSON.stringify(got)}`}`); };

const plan = parsePlan('Here is the plan:\n1. One.\n**2.** Two.\nClip 3: Three.\n\nEnjoy!', 4);
check('numbered lines come back, chatter does not', plan.join('|') === 'One.|Two.|Three.', plan);
check('never more parts than asked for', parsePlan('1. a\n2. b\n3. c', 2).length === 2);
check('a prose answer is no plan', parsePlan('A courier rides at 10. Then stops.', 3).length === 0);

const fresh = planMessages({ idea: 'A fox', count: 4, seconds: 10 });
check('the plan is asked for with its count and length', /4 clips of about 10 seconds/.test(fresh.system) && fresh.messages[0].content === 'The idea: A fox', fresh);
check('a written first clip is shown to the planner', planMessages({ idea: 'x', count: 3, seconds: 5, written: 'SHOT' }).messages[0].content.includes('SHOT'));

const story = { idea: 'A fox crosses a frozen lake', beats: ['It steps on.', 'The ice cracks.', 'It reaches the shore.'] };
const mid = storyBrief({ ...story, at: 1, opened: 'A red fox.', ended: 'It looks down.', hadShots: true });
check('a middle part knows the idea, every line and the last ending',
  [story.idea, ...story.beats, 'A red fox.', 'It looks down.', 'Write part 2', 'before part 3', '00:00'].every((s) => mid.includes(s)), mid);
const last = storyBrief({ ...story, at: 2, opened: '', ended: 'x', hadShots: false });
check('the last part is told to finish, and no shot times for a one-paragraph model', /finishes the story/.test(last) && !/00:00/.test(last), last);

check('no story, or a part off the end, is refused',
  readStory(undefined) === null && readStory({ beats: ['a', 'b'], at: 2 }) === null && readStory({ beats: ['a', 'b'], at: 0 }) === null && readStory({ beats: ['a', ''], at: 1 }) === null);
check('a story comes through', readStory({ idea: 'i', beats: ['a', 'b'], at: 1 })?.at === 1);

const fields = { Shots: 'detailed_description', Sound: 'overall_soundscape' };
const cut = cutStrayFields([{ label: 'Shots', body: 'A fox.\n\noverall_soundscape: Wind.' }, { label: 'Sound', body: 'Wind.' }], fields);
check('a field repeated inside another segment is cut', cut[0].body === 'A fox.' && cut[1].body === 'Wind.', cut);
const keep = cutStrayFields([{ label: 'Shots', body: 'A fox.\n\noverall_soundscape: Wind.' }, { label: 'Sound', body: '' }], fields);
check('but never the only copy of it', keep[0].body.includes('Wind.'), keep);

check('a mention of the previous scene comes out, the sentence stays',
  cutBackReferences('A shot frames the beach at sunset, continuing directly from the previous moment. The men run.') === 'A shot frames the beach at sunset. The men run.'
  && cutBackReferences('a high-angle medium shot continues from the previous scene, showing the courier') === 'a high-angle medium shot shows the courier');
const plain = 'Smoke continues to rise from the crater as the last shot of the day fades.';
check('ordinary sentences are untouched', cutBackReferences(plain) === plain);

const cont = nextMessages({ idea: 'A fox', parts: ['FULL ONE', 'FULL TWO'], beats: ['It steps on.'], seconds: 5, next: 'The ice cracks.' });
const said = cont.messages[0].content;
check('continuing sends the known line for an early part, and the last part in full', said.includes('It steps on.') && !said.includes('FULL ONE') && said.includes('FULL TWO'), said);
check('and what the person said happens next', said.includes('The ice cracks.') && /3 numbered lines/.test(cont.system));
const more = storyBrief({ ...story, at: 2, opened: '', ended: 'x', hadShots: false, open: true });
check('a continued story is not told to finish', !/finishes the story/.test(more), more);

const lifted = liftFields('===SEGMENT: Shots===\nA fox.\n\noverall_soundscape: Wind.', fields);
check('a segment written as a bare field gets its heading', lifted.includes('===SEGMENT: Sound===\nWind.') && !lifted.includes('overall_soundscape'), lifted);
const proper = '===SEGMENT: Shots===\nA fox.\n===SEGMENT: Sound===\nWind.';
check('an answer with its headings is left alone', liftFields(proper, fields) === proper);

console.log(failed ? `\n${failed} FAILED` : '\nALL PASSED');
process.exit(failed ? 1 : 0);
