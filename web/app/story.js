// A video story in parts: the plan under the output, and writing the parts.
//
// Continue story (beside Refine) reads the parts so far, works out one line for
// what happens next, or takes the person's own, and writes that part. The
// Storyboard is the same lines laid out first and edited before writing.
//
// The plan is one editable line per part. Part 1 is an ordinary generation
// told which line it is; every later part goes through /api/revise with the
// whole plan beside it (server/app/story.mjs). lastResult is always the part
// on screen, so Copy, Save, Refine and Undo act on that one.
import { collectControls, setupFolds } from './builder.js';
import {
  $, $$, copyText, currentModel, generating, lastResult, setHistory, setLastResult, setStory, story, toast,
} from './core.js';
import { generate, showResult, updateActionButtons } from './generate.js';
import { clearRenderResult } from './render.js';

export const MAX_PARTS = 12;
let writePart = null;   // start.js: (at) => true when part `at` was written
let busy = '';          // what is running, said on the panel
let stopping = false;

const idea = () => $('[data-bind="brief"]', $('#builder-mount'))?.value.trim() ?? '';
const promptText = (result) => {
  if (result?.simple) return result.simple;
  const meta = new Set(currentModel?.meta_segments ?? []);
  const segs = (result?.segments ?? []).filter((s) => s.body && !meta.has(s.label));
  return segs.length === 1 ? segs[0].body : segs.map((s) => `${s.label}:\n${s.body}`).join('\n\n');
};
const written = () => (story?.parts ?? []).filter(Boolean).length;
/** A part can be written once the one before it is: it starts where that ended. */
const ready = (at) => Boolean(story?.beats[at]?.trim()) && (at === 0 || Boolean(story.parts[at - 1]));

/** Put part `at` on screen. */
export function showPart(at) {
  if (!story?.parts[at]) return;
  story.at = at;
  setHistory([]);
  setLastResult(story.parts[at]);
  clearRenderResult();
  showResult(lastResult);
  updateActionButtons();
}

export function paintStoryPanel() {
  const panel = $('#story-panel');
  if (!panel) return;
  // The LTX Director has a timeline of its own, which is already a story.
  const timeline = Boolean($('[data-bind="director_duration"]', $('#builder-mount'))?.offsetParent);
  panel.hidden = currentModel?.type !== 'video' || timeline;
  const cont = $('#btn-continue');
  // Only where there is a Continue story button to type for.
  $('#refine-input').placeholder = currentModel?.type === 'audio'
    ? 'Refine — e.g. make the chorus bigger'
    : panel.hidden
    ? 'Refine — e.g. make the lighting colder'
    : 'Refine — e.g. make the lighting colder · or what happens next, for Continue story';
  cont.hidden = panel.hidden;
  if (panel.hidden) return;
  cont.disabled = !lastResult?.segments?.length || Boolean(busy) || generating || written() >= MAX_PARTS;
  $('#story-summary').textContent = story ? `${written()} of ${story.beats.length} parts written` : 'Plan the parts first';
  const locked = Boolean(busy) || generating;
  $('#story-start').hidden = Boolean(story);
  $('#story-plan').hidden = !story;
  $('#btn-story-plan').disabled = locked;
  $('#btn-story-plan').textContent = busy === 'plan' ? 'Planning…' : 'Plan story';
  if (!story) return;
  const list = $('#story-list');
  while (list.children.length > story.beats.length) list.lastChild.remove();
  while (list.children.length < story.beats.length) list.append(rowEl());
  $$('.story-row', list).forEach((row, i) => {
    const made = Boolean(story.parts[i]);
    row.classList.toggle('on', made && story.at === i);
    const num = $('.story-num', row);
    num.textContent = String(i + 1);
    num.disabled = !made || locked;
    num.title = made ? `Show part ${i + 1}` : 'Not written yet';
    num.classList.toggle('made', made);
    const text = $('textarea', row);
    if (text !== document.activeElement && text.value !== story.beats[i]) text.value = story.beats[i];
    text.disabled = locked;
    const write = $('.story-write', row);
    write.textContent = busy === String(i) ? 'Writing…' : made ? 'Rewrite' : 'Write';
    write.disabled = locked || !ready(i);
    $('.story-remove', row).disabled = locked || made || story.beats.length < 2;
  });
  const left = story.beats.length - written();
  const all = $('#btn-story-all');
  all.hidden = !left && !busy;
  all.textContent = busy ? (stopping ? 'Stopping after this part…' : 'Stop after this part') : written() ? `Write the other ${left}` : `Write all ${left}`;
  all.disabled = busy ? stopping : generating;
  $('#btn-story-add').disabled = locked || story.beats.length >= MAX_PARTS;
  $('#btn-story-copy').disabled = !written();
  $('#btn-story-clear').disabled = locked;
}

function rowEl() {
  const row = document.createElement('li');
  row.className = 'story-row';
  row.innerHTML =
    '<button type="button" class="story-num"></button>' +
    '<textarea rows="2" aria-label="What happens in this part" placeholder="What happens in this part"></textarea>' +
    '<button type="button" class="ghost story-write"></button>' +
    '<button type="button" class="story-remove" aria-label="Remove this part" title="Remove this part">&times;</button>';
  const at = () => [...row.parentElement.children].indexOf(row);
  $('.story-num', row).addEventListener('click', () => showPart(at()));
  $('textarea', row).addEventListener('input', (e) => { story.beats[at()] = e.target.value; paintStoryPanel(); });
  $('.story-write', row).addEventListener('click', () => write(at()));
  $('.story-remove', row).addEventListener('click', () => {
    const i = at();
    story.beats.splice(i, 1);
    story.parts.splice(i, 1);
    if (story.at > i) story.at -= 1;
    row.remove();
    paintStoryPanel();
  });
  return row;
}

/** Continue story: the next part, from everything written so far. */
async function continueStory() {
  if (busy || generating || !lastResult?.segments?.length) return;
  const box = $('#refine-input');
  const next = box.value.trim();
  const model = currentModel;
  const from = lastResult;
  const mine = story;
  // Up to the first part not written yet; a storyboard may have lines past it.
  const parts = mine ? mine.parts.slice(0, mine.parts.includes(null) ? mine.parts.indexOf(null) : undefined) : [from];
  if (!parts.length) return;
  const at = parts.length;
  busy = 'next';
  updateActionButtons();
  const note = document.createElement('p');
  note.className = 'stream-note';
  note.textContent = 'Reading the story so far…';
  $('#output-mount').append(note);
  try {
    // A storyboard line waiting there is what happens next, unless one was typed.
    let beats = !next && mine?.beats[at]?.trim() ? mine.beats : null;
    if (!beats) {
      const res = await fetch('/api/story/next', {
        method: 'POST',
        headers: { 'content-type': 'application/json' },
        body: JSON.stringify({
          model: model.key, idea: mine?.idea ?? idea(), next, parts: parts.map(promptText),
          beats: mine?.beats.slice(0, at) ?? [], seconds: Number(collectControls().duration) || undefined,
        }),
      });
      const body = await res.json().catch(() => ({}));
      if (!res.ok) return toast(body.message ?? 'Continuing failed');
      if (currentModel !== model || story !== mine || (!mine && lastResult !== from)) return;
      beats = [...body.beats, ...(mine?.beats.slice(at + 1) ?? [])];
    }
    const more = beats.length - at - 1;
    if (mine) Object.assign(mine, { beats, parts: [...parts, ...Array(more + 1).fill(null)], open: mine.open || at >= mine.beats.length });
    else setStory({ idea: idea(), beats, parts: [from, null], at: 0, open: true });
    note.remove();
    busy = '';
    if (await write(at)) box.value = '';
  } catch (err) {
    toast(`Continuing failed: ${err.message}`);
  } finally {
    note.remove();
    busy = '';
    updateActionButtons();
  }
}

async function plan() {
  const count = Number($('#story-count').value) || 4;
  if (!idea()) return toast('Write your idea in the brief first');
  const model = currentModel;
  const first = lastResult?.segments?.length ? lastResult : null;
  busy = 'plan';
  paintStoryPanel();
  try {
    const res = await fetch('/api/story/plan', {
      method: 'POST',
      headers: { 'content-type': 'application/json' },
      body: JSON.stringify({
        model: model.key, idea: idea(), count, seconds: Number(collectControls().duration) || undefined,
        ...(first ? { written: promptText(first) } : {}),
      }),
    });
    const body = await res.json().catch(() => ({}));
    if (!res.ok) return toast(body.message ?? 'Planning failed');
    // The model or the output changed while it was planning: not this one's plan.
    if (currentModel !== model || (first && lastResult !== first)) return;
    setStory({ idea: idea(), beats: body.beats, parts: body.beats.map((_, i) => (i === 0 ? first : null)), at: 0 });
  } catch (err) {
    toast(`Planning failed: ${err.message}`);
  } finally {
    busy = '';
    updateActionButtons();
  }
}

/** Write one part. True when it was written. */
async function write(at) {
  if (!ready(at) || (busy && busy !== 'all') || generating) return false;
  const outer = busy;
  const was = story.parts[at];
  const mine = story;
  busy = String(at);
  paintStoryPanel();
  try {
    if (at > 0) return await writePart(at);
    // The one on screen may be a later part, which must not be taken for part 1.
    if (was) showPart(0);
    story.at = 0;
    const n = story.beats.length;
    await generate({ storyBrief: n > 1
      ? `${story.idea}\n\nThis is part 1 of ${n} and shows only this: ${story.beats[0].trim()}`
      : story.beats[0] });
    setHistory([]);
    return story === mine && Boolean(story.parts[0]) && story.parts[0] !== was;
  } finally {
    busy = outer;
    updateActionButtons();
  }
}

async function writeAll() {
  if (busy) { stopping = true; return paintStoryPanel(); }
  const mine = story;
  stopping = false;
  for (let i = 0; i < mine.beats.length; i++) {
    if (mine.parts[i]) continue;
    busy = 'all';
    const ok = await write(i);
    if (!ok || stopping || story !== mine) break;
  }
  busy = '';
  stopping = false;
  paintStoryPanel();
}

export function wireStory(writer) {
  writePart = writer;
  setupFolds($('#story-panel'));
  $('#btn-continue').addEventListener('click', continueStory);
  $('#btn-story-plan').addEventListener('click', plan);
  $('#btn-story-all').addEventListener('click', writeAll);
  $('#btn-story-add').addEventListener('click', () => {
    story.beats.push('');
    story.parts.push(null);
    paintStoryPanel();
    $('#story-list').lastChild.querySelector('textarea').focus();
  });
  $('#btn-story-copy').addEventListener('click', () => copyText(
    story.parts.map((p, i) => (p ? `Part ${i + 1}\n\n${promptText(p)}` : '')).filter(Boolean).join('\n\n\n')));
  $('#btn-story-clear').addEventListener('click', () => {
    setStory(null);
    updateActionButtons();
  });
  $('#builder-mount').addEventListener('change', () => setTimeout(paintStoryPanel, 0));
}
