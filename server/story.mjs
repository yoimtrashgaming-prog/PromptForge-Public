// A video story in parts: the plan, and what each part is told about the rest.
//
// Continue story (12 Oct 2026) gave the next part only how the last one opened
// and ended, so by part 3 the idea itself was gone and, left alone, the model
// invented filler. Since 21 Dec 2026 a story is planned first: one line per
// part, editable on the page, and every part is written knowing all of them.

export const MAX_PARTS = 12;
const line = (value, max = 600) => String(value ?? '').replace(/\s+/g, ' ').trim().slice(0, max);

/** The plan prompt: what the parts are for, then the ones already fixed. */
export function planMessages({ idea, count, seconds, beats = [], written = '' }) {
  const kept = beats.map((b) => line(b)).filter(Boolean).slice(0, count - 1);
  const system =
    `You plan short videos. The person has an idea, and it will be filmed as ${count} clips of about ${seconds} seconds, ` +
    'played one after another as one story. Write one line for each clip: who does what, where, and what is different when it ends. ' +
    'Give each clip one main action that fits its length. Something new happens in every clip, each follows from the one before, ' +
    'and the last one finishes the story. It is the person\'s own story: use the people, objects and places the idea names, called the same thing throughout, ' +
    'and fill in only the steps needed to tell it. ' +
    `Answer with ${count} numbered lines and nothing else.`;
  let user = `The idea: ${String(idea).trim()}`;
  if (written) user += `\n\nClip 1 is already made. This is its prompt:\n${String(written).trim().slice(0, 4000)}\n\nLine 1 says what that clip shows. The other clips carry on from where it ends. Call the people what a viewer would call them, such as the older man, not S1 or S2.`;
  else if (kept.length) user += `\n\nThe first ${kept.length === 1 ? 'clip is' : `${kept.length} clips are`} decided. Keep ${kept.length === 1 ? 'it' : 'them'} as written:\n${kept.map((b, i) => `${i + 1}. ${b}`).join('\n')}`;
  return { system, messages: [{ role: 'user', content: user }], kept };
}

/**
 * Continue story: read what is written and say what happens next. One line for
 * each clip already made, so a later part knows the whole story, and one more
 * for the next. A clip whose line is known is sent as that line; the last one
 * always goes in full, since the next starts from its final moment.
 */
export function nextMessages({ idea = '', beats = [], parts, seconds, next = '' }) {
  const n = parts.length;
  const system =
    `A video story is being made one clip at a time. ${n === 1 ? 'One clip is' : `${n} clips are`} written, and the next one runs about ${seconds} seconds. ` +
    `Read the story and answer with ${n + 1} numbered lines: for each written clip, one line saying what it shows; then line ${n + 1}, what happens next. ` +
    'The next clip is the natural next step of the story the person is telling. It starts from the final moment of the last clip, ' +
    'uses the people, objects and place already there, and moves toward whatever they are trying to do. One main action that fits the length. ' +
    'Call people what a viewer would call them, such as the older man, not S1 or S2. Answer with the numbered lines and nothing else.';
  const told = parts.map((text, i) => {
    const known = line(beats[i]);
    return `Clip ${i + 1}:\n${known && i < n - 1 ? known : String(text).trim().slice(0, 4000)}`;
  });
  const user = [
    String(idea).trim() ? `The person's idea: ${String(idea).trim()}` : '',
    ...told,
    line(next) ? `What happens next, decided by the person: ${line(next)}` : '',
  ].filter(Boolean).join('\n\n');
  return { system, messages: [{ role: 'user', content: user }] };
}

/** Numbered lines back out of the answer; anything else is not a plan. */
export function parsePlan(text, count) {
  const out = [];
  for (const raw of String(text ?? '').split('\n')) {
    const m = /^\s*(?:\*\*)?(?:clip\s*)?(\d{1,2})\s*[.):\-]\s*(.+)$/i.exec(raw);
    if (m && Number(m[1]) === out.length + 1) out.push(line(m[2].replace(/\*\*/g, '')));
  }
  return out.slice(0, count);
}

/** What a part is told: the idea, the whole plan, and where the last one left off. */
export function storyBrief({ idea, beats, at, opened, ended, hadShots, open = false }) {
  const list = beats.map((b, i) => `${i + 1}. ${line(b)}${i === at ? '  <- this part' : ''}`).join('\n');
  const next = at < beats.length - 1;
  return (
    `One part of a video story.${String(idea).trim() ? ` The whole idea: ${String(idea).trim()}` : ''}\n\nThe parts:\n${list}\n\n` +
    (opened ? `Part 1 opened like this, which is how the people and the look are described:\n${opened}\n\n` : '') +
    (ended ? `Part ${at} ended like this:\n${ended}\n\n` : '') +
    `Write part ${at + 1}: ${line(beats[at])}\n` +
    (ended ? `It starts from where part ${at} ended, already underway, with the same people and the same look. ` : '') +
    'The video model is given this part and nothing else, so it says who is there, where they are and how it looks in full, ' +
    'and tells only what is on screen now. ' +
    (next ? `It stops before part ${at + 2} begins.` : open ? 'The story goes on after it.' : 'It is the last part, and it finishes the story.') +
    (hadShots ? '\n\nThis part is its own clip: its shots number from 1 and its time starts at 00:00.' : '')
  );
}

/** The story a request carries, checked. Null when it carries none. */
export function readStory(raw) {
  const beats = Array.isArray(raw?.beats) ? raw.beats.slice(0, MAX_PARTS).map((b) => line(b)) : [];
  const at = Number(raw?.at);
  if (!beats.length || !Number.isInteger(at) || at < 1 || at >= beats.length || !beats[at]) return null;
  return { idea: String(raw.idea ?? '').slice(0, 8000), beats, at, open: raw.open === true, first: Array.isArray(raw.first) ? raw.first : [] };
}

/**
 * "..., continuing directly from the previous scene": true of the story, and
 * nothing a video model given one clip can act on. Asking for a part that
 * stands alone still brought it back on H3, so it is taken out here.
 */
export function cutBackReferences(text) {
  const before = '(?:the )?(?:previous|preceding|last|prior|earlier) (?:scene|moment|shot|part|clip|segment|sequence)';
  return String(text ?? '')
    .replace(new RegExp(`,? (?:continuing|picking up|following on|carrying on)(?: directly| immediately| straight| right)?(?: on)? from (?:where )?${before}(?: (?:ended|left off))?`, 'gi'), '')
    .replace(new RegExp(` continues(?: directly| immediately)? from ${before}, showing `, 'gi'), ' shows ');
}

/**
 * A segment written as its field (`overall_soundscape: rain`) at the end of
 * the one before, with no heading of its own: given the heading, so the answer
 * parses. Continued H3 parts were thrown away whole over this.
 */
export function liftFields(text, fields = {}) {
  let out = String(text ?? '');
  for (const [label, field] of Object.entries(fields)) {
    const headed = new RegExp(`===\\s*SEGMENT:\\s*(?:${label}|${field})\\s*===`, 'i');
    if (headed.test(out)) continue;
    out = out.replace(new RegExp(`\\n[ \\t]*(?:\\*\\*)?${field}(?:\\*\\*)?[ \\t]*:[ \\t]*(?:\\*\\*)?`), () => `\n===SEGMENT: ${label}===\n`);
  }
  return out;
}

/**
 * Another segment's field written again at the end of this one. H3 has fields
 * (`overall_soundscape:`) as well as headings, and a part of a story came back
 * with both: the shots ending in the sound notes, then the sound notes again
 * under their own heading. Cut only where that other segment has its text.
 */
export function cutStrayFields(segments, fields = {}) {
  const has = (label) => segments.some((s) => s.label === label && String(s.body ?? '').trim());
  return segments.map((seg) => {
    let body = String(seg.body ?? '');
    for (const [label, field] of Object.entries(fields)) {
      if (label === seg.label || !has(label)) continue;
      const at = body.search(new RegExp(`\\n\\s*${field}\\s*:`));
      if (at > 0) body = body.slice(0, at).trimEnd();
    }
    return body === seg.body ? seg : { ...seg, body };
  });
}
