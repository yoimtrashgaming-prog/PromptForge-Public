// The Output panel, session history, progress, and generating over SSE.
import { fillBriefForSend, hasVariables } from '../brief-vars.js';
import { referenceReadEl } from './analysis.js';
import { collectControls, readShotBriefs } from './builder.js';
import {
  $, $$, currentModel, generating, history, lastResult, promptStyle, REGISTRY, setGenerating,
  setLastResult, setStory, story, toast,
} from './core.js';
import { applyLayoutToStudio, layoutStudio, syncFromStudio, wantsLayout } from './frames-and-layout.js';
import { finishAway, isReplacing, isWriting, saveSoon, setRunning } from './keep.js';
import {
  historyList, loadLibraryEntry, paintHistory, renderError, segmentEl, USER_HEADER,
} from './library.js';
import {
  closeReadingCard, currentPictureTiles, placeReading, repaintSegments, SECOND_PASS_AVAILABLE,
  setTileReading, shownSegments,
} from './references.js';
import {
  clearAudioRender, clearRenderResult, lastRender, paintAudioRender, paintRender, setLastRender, showRenderResult,
} from './render.js';
import { CAN_RENDER, refreshStatus, setGenerateEnabled } from './status.js';
import { paintStoryPanel } from './story.js';

// ── output panel ─────────────────────────────────────────────
/** `keepJob`: a model switch, which leaves a running render going (render.js). */
export function clearOutput(message, { keepJob = false } = {}) {
  $('#output-mount').innerHTML = `
    <div class="empty-state">
      <strong>${message ?? 'No prompt yet'}</strong>
      Write a brief on the left and press generate.<br>
      Output appears here in the format this model expects.
    </div>`;
  setLastResult(null);
  setStory(null);
  // The picture goes with the prompt it was made from.
  clearRenderResult({ keepJob });
  clearAudioRender({ keepJob });
  updateActionButtons();
}

export function updateActionButtons() {
  // While a new prompt is written the old one is off the screen, so nothing
  // here may act on it: Copy all would copy a prompt nobody can see.
  const has = Boolean(lastResult?.segments?.length) && !isReplacing();
  for (const id of ['#btn-send-comfy', '#btn-copy-all', '#btn-save', '#btn-download', '#btn-clear', '#btn-refine', '#refine-input']) {
    const el = $(id);
    if (el) el.disabled = !has;
  }
  $('#btn-undo').disabled = history.length === 0 || isWriting();
  // Both would take the progress line and its Stop with them.
  if (isWriting()) $('#btn-clear').disabled = true;
  // One prompt at a time, whichever model it is for: Generate waits too.
  if (generating) $('#btn-refine').disabled = true;
  // Needs both a result to revise and a server that can revise it. Hidden
  // rather than disabled when the instruction file is missing: a permanently
  // dead button invites clicking, where an absent one asks no questions.
  const second = $('#btn-second-pass');
  if (second) {
    second.hidden = !SECOND_PASS_AVAILABLE;
    second.disabled = !has || generating;
  }
  paintStory();
  // Render is disabled until a prompt exists, same as the buttons above.
  paintRender();
  paintAudioRender();
  saveSoon();
}

/**
 * The story arrows and the Continue button. Also where a Refine, Second pass
 * or Undo on a part lands in the story: all three replace lastResult and then
 * call updateActionButtons, so this is the one place that sees every change.
 */
function paintStory() {
  if (story && lastResult && story.parts[story.at] !== lastResult) story.parts[story.at] = lastResult;
  const many = Boolean(story && story.parts.filter(Boolean).length > 1);
  $('#story-nav').hidden = !many;
  if (many) {
    $('#story-part').textContent = `Part ${story.at + 1} of ${story.parts.length}`;
    $('#btn-part-prev').disabled = isWriting() || story.at === 0;
    $('#btn-part-next').disabled = isWriting() || !story.parts[story.at + 1];
  }
  paintStoryPanel();
}

/** Put a result on screen, the same way every replacement of the output does. */
export function showResult(result) {
  const mount = $('#output-mount');
  mount.innerHTML = '';
  for (const seg of shownSegments(result, currentModel, promptStyle)) {
    mount.appendChild(segmentEl(currentModel, seg));
  }
  if (result.referenceRead) mount.prepend(referenceReadEl(result.referenceRead));
  stampElapsed(mount, result.ms);
}

// ── session prompt history ───────────────────────────────────
//
// Every prompt generated since this tab opened, newest first. Asked for on
// 25 Aug 2026 as something that "deletes when the user logs off or closes
// out the app", which is the exact contract sessionStorage already has:
// it survives a refresh, it dies with the tab, and it is per-origin per-tab
// rather than shared.
//
// Deliberately NOT the server-side library. That one is the "keep this"
// path - it lives on disk under an account and is meant to outlast the
// session. This is the scratch list, and it never touches disk at all,
// which is what makes it safe on a box five people share: nothing to leak
// between users, nothing to clean up, no per-user directory to get wrong.
const SESSION_HISTORY_KEY = 'promptforge:session-history';
const SESSION_HISTORY_MAX = 30;

/** Read the list. Storage can throw - quota, or a browser with it disabled - */
/** and a broken history must never take the app down with it. */
export function readSessionHistory() {
  try {
    const raw = sessionStorage.getItem(SESSION_HISTORY_KEY);
    const parsed = raw ? JSON.parse(raw) : [];
    return Array.isArray(parsed) ? parsed : [];
  } catch {
    return [];
  }
}

export function writeSessionHistory(entries) {
  try {
    sessionStorage.setItem(SESSION_HISTORY_KEY, JSON.stringify(entries));
  } catch {
    // Full, or disabled. The in-memory render already happened; losing the
    // persistence across a refresh is not worth an error the person cannot
    // act on.
  }
}

export function clearSessionHistory() {
  try { sessionStorage.removeItem(SESSION_HISTORY_KEY); } catch { /* nothing to do */ }
  // Renders live on the server for a day; clearing the history they belong
  // to deletes them now (agreed 3 Oct 2026).
  if (CAN_RENDER) fetch('/api/render', { method: 'DELETE', headers: USER_HEADER }).catch(() => {});
  renderSessionHistory();
}

/**
 * Record one finished generation. Called from the `done` handler, so what
 * lands here is the CLEANED payload rather than the raw stream - same reason
 * the panel repaints from `done`.
 */
export function recordSessionPrompt({ model, brief, segments, simple = null }) {
  if (!Array.isArray(segments) || !segments.length) return null;
  const entries = readSessionHistory();
  const id = `s${Date.now()}${Math.random().toString(36).slice(2, 7)}`;
  entries.unshift({
    id,
    model,
    brief: String(brief ?? ''),
    segments,
    simple,
    at: Date.now(),
  });
  writeSessionHistory(entries.slice(0, SESSION_HISTORY_MAX));
  renderSessionHistory();
  // Returned so a render of this prompt can join the same entry.
  return id;
}

/** First line of the brief, trimmed - enough to recognise a prompt by. */
export function sessionTitle(brief) {
  const line = String(brief ?? '').split('\n').find((l) => l.trim()) ?? '';
  const clean = line.trim();
  if (!clean) return 'Untitled prompt';
  return clean.length > 52 ? `${clean.slice(0, 52)}…` : clean;
}

export function renderSessionHistory() {
  const host = $('#session-list');
  if (!host) return;
  const entries = readSessionHistory();
  const clear = $('#btn-session-clear');
  if (clear) clear.hidden = entries.length === 0 || historyList !== 'session';
  paintHistory();

  if (!entries.length) {
    host.innerHTML =
      '<div class="empty-state"><strong>Nothing yet this session</strong>' +
      'Prompts you generate appear here until you close the tab.</div>';
    return;
  }

  host.innerHTML = '';
  for (const e of entries) {
    const row = document.createElement('div');
    row.className = 'lib-row';

    const meta = document.createElement('div');
    meta.className = 'lib-meta';
    const model = REGISTRY.models.find((m) => m.key === e.model);

    // The brief is typed by the person and round-trips through storage, so
    // it is built as a text node for the same reason the library titles are.
    const title = document.createElement('span');
    title.className = 'lib-title';
    title.textContent = sessionTitle(e.brief);
    const sub = document.createElement('span');
    sub.className = 'lib-sub';
    sub.textContent = `${model?.label ?? e.model} · ${new Date(e.at).toLocaleTimeString()}`;
    meta.append(title, sub);

    const actions = document.createElement('div');
    actions.className = 'lib-actions';
    const load = document.createElement('button');
    load.className = 'ghost';
    load.textContent = 'Load';
    // Same loader as the library: it switches to the entry's model first, so
    // the template and controls are the ones the prompt was written against.
    load.addEventListener('click', () => loadLibraryEntry({
      model: e.model,
      brief: e.brief,
      segments: e.segments,
      title: sessionTitle(e.brief),
      sessionId: e.id,
      render: e.render ?? null,
    }));
    actions.append(load);

    // The picture sits with its prompt. A thumbnail, because sessionStorage
    // cannot hold the PNG; it opens the full one while the server keeps it.
    if (e.render?.thumb) {
      const link = document.createElement('a');
      link.href = e.render.url;
      link.target = '_blank';
      link.rel = 'noopener';
      const img = document.createElement('img');
      img.className = 'render-thumb';
      img.src = e.render.thumb;
      img.alt = 'Render';
      link.append(img);
      row.append(link);
      meta.style.flex = '1';
    }
    row.append(meta, actions);
    host.appendChild(row);
  }
}

// ── how long it took ─────────────────────────────────────────
//
// One formatter for both places a duration is shown — the live counter in the
// progress bar and the stamp left on the output afterwards. Shared so the
// number cannot change shape when the bar disappears and the stamp replaces
// it: whatever it said at the last tick is what stays on screen.
export function formatElapsed(ms) {
  const s = Math.round(ms / 1000);
  return s < 60 ? `${s}s` : `${Math.floor(s / 60)}m ${String(s % 60).padStart(2, '0')}s`;
}

// The bar is gone the moment the answer lands, and with it the only record of
// what the wait actually was. Asked for 5 Sep 2026 after a run that felt much
// longer than it was: the tool rounds show no progress at all (the segment
// parser is fed in one push at the end on a tool run, so the bar sits at
// "0 of 3" for the whole generation), and without a number afterwards there is
// nothing to compare one setting against another with.
//
// **Wall clock, from pressing Generate to the last segment.** Not the model's
// own timing — queue wait and the character lookup are part of what the
// person waited through, and a number that excluded them would disagree with
// the counter they had just been watching.
//
// Stamped on the positive prompt because that is the segment people read
// first and the one at the top of the panel. It is the whole generation's
// time, not that segment's — no segment has a time of its own, they all come
// out of one call.
export function stampElapsed(mount, ms) {
  if (!mount || !Number.isFinite(ms)) return;
  const cards = [...mount.querySelectorAll('.segment:not(.empty)')];
  // The positive prompt by name, falling back to whatever came first. Prose
  // models do not all label a segment "Positive prompt", and the top card is
  // the right place in either case.
  const card =
    cards.find((c) => /positive/i.test(c.dataset.label ?? '')) ?? cards[0];
  const head = card?.querySelector('.segment-head');
  if (!head) return;

  head.querySelector('.segment-time')?.remove();
  const span = document.createElement('span');
  span.className = 'segment-time';
  // Same rule as the segment label beside it: a duration is a measurement,
  // not chrome, and half a translated header reads as a rendering fault.
  span.dataset.noI18n = '';
  span.textContent = formatElapsed(ms);
  span.title = 'Time from pressing Generate to the finished prompt';
  head.querySelector('.segment-label')?.after(span);
}

// ── generation progress ──────────────────────────────────────
//
// The bar tracks SEGMENTS COMPLETED against the segment list the registry
// says this model emits - not elapsed time, and not an invented percentage.
// That list is already authoritative: registry.mjs validates it against the
// "Segments to emit" heading in the model's own prompt file at boot, and the
// parser drives its output contract from it. So "3 of 5" here is a fact.
//
// Deliberately NOT a time estimate. h3 on the 27B ranges from ~19s with
// thinking off to ~240s with it on, and the first generation after a model
// switch pays an ~33s load on top. A bar that pretended to know how long
// that would take would be lying most of the time.
//
// Stop is real, not cosmetic: server.mjs does req.on('close', () => abort())
// on the generate route, so dropping the connection aborts the upstream LLM
// call and gives the VRAM back rather than leaving it running unwatched.
export function createGenProgress(model, onStop) {
  // The registry's list until the server says otherwise. A request's contract
  // can be shorter than the model's - h3's base modes ask for three segments,
  // REF2VA for seven - and only the server knows which mode Auto detect
  // resolved to, so it sends the real list as a `contract` event.
  let expected = Array.isArray(model?.segments) ? model.segments : [];

  const el = document.createElement('div');
  el.className = 'genbar';

  const head = document.createElement('div');
  head.className = 'genbar-head';
  const phase = document.createElement('strong');
  phase.textContent = 'Generating…';
  const time = document.createElement('span');
  time.className = 'genbar-time';
  time.textContent = '0s';
  const stop = document.createElement('button');
  stop.type = 'button';
  stop.className = 'ghost genbar-stop';
  stop.textContent = 'Stop';
  stop.addEventListener('click', () => { stop.disabled = true; onStop(); });
  head.append(phase, time, stop);
  el.appendChild(head);

  const track = document.createElement('div');
  track.className = 'genbar-track';
  const fill = document.createElement('div');
  fill.className = 'genbar-fill';
  track.appendChild(fill);
  el.appendChild(track);

  const hint = document.createElement('p');
  hint.className = 'genbar-hint';
  el.appendChild(hint);

  const started = Date.now();
  const timer = setInterval(() => {
    time.textContent = formatElapsed(Date.now() - started);
  }, 1000);

  let done = 0;

  const paint = () => {
    if (!expected.length) {
      // A model with no declared segments cannot have a meaningful bar. Show
      // the indeterminate state and say nothing false about progress.
      el.classList.add('indeterminate');
      hint.textContent = 'This model does not declare its segments, so there is nothing to count.';
      return;
    }
    // Before the first segment lands, sit at a visible sliver rather than 0 -
    // an empty bar next to a spinner reads as "stuck".
    const pct = done === 0 ? 4 : Math.round((done / expected.length) * 100);
    fill.style.width = pct + '%';
    el.classList.toggle('indeterminate', done === 0);
    hint.textContent = done >= expected.length
      ? 'Finishing up.'
      : done + ' of ' + expected.length + ' segments · next: ' + expected[done];
  };
  paint();

  return {
    el,
    /** A backend state - queued, model loading - rather than segment progress. */
    say(text) { phase.textContent = text; },
    /** The segments this request will actually return, from the server. */
    expect(list) {
      if (!Array.isArray(list) || !list.length) return;
      expected = list;
      paint();
    },
    /** One segment finished. The label keeps the count honest. */
    segment(label) {
      if (expected.length && !expected.includes(label)) return;
      done = Math.min(done + 1, expected.length || done + 1);
      phase.textContent = done >= expected.length
        ? 'Finishing…'
        : 'Writing: ' + expected[done];
      paint();
    },
    /**
     * Milliseconds since the bar went up, which is the number it has been
     * showing. Readable after remove() — only the interval is cleared, the
     * start time lives in this closure — so the done handler can take it
     * without having to keep a second clock of its own.
     */
    elapsed() { return Date.now() - started; },
    remove() { clearInterval(timer); el.remove(); },
  };
}

// ── generation over SSE ──────────────────────────────────────
// ── Tab title, for when the answer lands and nobody is looking ───────────
//
// A generation runs about 100 seconds on the P40 and the queue is concurrency
// 1, so somebody who starts one and switches tab can be waiting several
// minutes on other people's jobs before their own even begins. They tab away.
// They miss it.
//
// **There is no browser notification to send them.** The Notification API
// needs a secure context, and this app is served over plain HTTP on the
// tailnet — so requestPermission() is refused for everybody except whoever is
// sitting at the box itself on localhost. Testing it locally would pass and
// then fail for all four of them, which is the worst way to find out. The
// title is the one channel that always works and asks nobody for permission.
//
// **Only while the tab is hidden.** If they are looking at the page then the
// output is already on screen, and relabelling the tab of a page somebody is
// reading tells them nothing they cannot see.
// Read on first use, not at module load. scripts/test-app.mjs imports this
// file into Node to exercise the pure helpers, and there is no `document`
// there — a top-level document.title threw on import and took the whole suite
// with it, which is exactly what that suite is for.
let baseTitle = null;
let titleFlag = null;
const hasDom = () => typeof document !== 'undefined';

/** @param {'done'|'error'} state */
export function flagTab(state) {
  if (!hasDom() || !document.hidden) return;
  baseTitle ??= document.title;
  titleFlag = state;
  document.title = state === 'error' ? `Failed - ${baseTitle}` : `Done - ${baseTitle}`;
}

function clearTabFlag() {
  if (!titleFlag || !hasDom()) return;
  titleFlag = null;
  document.title = baseTitle ?? document.title;
}

// Cleared on returning to the tab rather than after a timer: the flag means
// "something finished while you were away", and coming back is what makes that
// no longer true.
if (hasDom()) {
  document.addEventListener('visibilitychange', () => {
    if (!document.hidden) clearTabFlag();
  });
}

// The Layout JSON step the last run was, so Retry repeats that one.
export let lastLayoutStep = null;

export async function generate({ layoutStep = null, storyBrief = null } = {}) {
  if (generating || !currentModel) return;
  // The model this prompt is for. The person may switch while it is written:
  // it keeps streaming into its own element, off screen, and finishes under
  // its own model (keep.js) instead of under whichever one is showing.
  const target = currentModel;
  const away = () => currentModel !== target;
  lastLayoutStep = layoutStep;
  // MOSS Layout JSON goes in two steps (setupLayoutStudio). 'prompt': the
  // brief, written as Natural language writes it, into the Global prompt; the
  // boxes are not touched. 'json': the Global prompt, or the brief while that
  // is empty, into the boxes, and the Global prompt stays as written.
  const layoutOnly = wantsLayout(target);
  let typed = storyBrief ?? $('[data-bind="brief"]')?.value ?? '';
  // The filled text is what the line under the brief showed, and a brief that
  // could not be filled stops here: raw $names must not reach the writer.
  if (target.type === 'image' && hasVariables(typed)) {
    setGenerating(true);
    try {
      typed = await fillBriefForSend();
    } catch (err) {
      return toast(err.message);
    } finally {
      setGenerating(false);
    }
    if (away()) return;
  }
  const globalPrompt = layoutOnly ? layoutStudio()?.getProject().caption ?? '' : '';
  const keepGlobal = layoutStep === 'json' && globalPrompt.trim() ? globalPrompt : null;
  const brief = keepGlobal ?? (layoutOnly && layoutStep !== 'prompt' && !typed.trim() ? globalPrompt : typed);
  if (!brief.trim() && !readShotBriefs().some((row) => row.trim())) {
    return toast(layoutStep === 'prompt' ? 'Write a brief first' : layoutOnly ? 'Write a brief, or a Global prompt' : 'Write a brief first');
  }

  clearTabFlag();
  setGenerating(true);
  setGenerateEnabled(false);

  // Layout JSON has no Output panel: progress, errors and the negative prompt
  // go under Generate, and the JSON goes onto the studio (applyLayoutToStudio).
  const panel = (layoutOnly && $('#builder-mount [data-bind="layout_status"]')) || $('#output-mount');
  const mount = document.createElement('div');
  mount.style.display = 'contents';   // laid out as if its cards sat in the panel itself
  // The prose of the prompt step goes into the Global prompt, not under it.
  const shown = (label) => !(layoutOnly && (label === 'Layout JSON' || (layoutStep === 'prompt' && label === 'Enhanced prompt')));
  panel.replaceChildren(mount);
  if (!layoutOnly) {
    setRunning({ key: target.key, el: mount });
    // Not to another story part meanwhile: the new one would land on it.
    for (const id of ['#btn-part-prev', '#btn-part-next']) $(id).disabled = true;
  }
  const tale = storyBrief ? story : null;
  const before = story;
  // A new prompt starts a new story; part 1 of a planned one does not.
  if (!storyBrief) setStory(null);
  paintStoryPanel();
  // A new prompt is coming; the last picture belonged to the old one.
  const picture = lastRender;
  clearRenderResult();
  updateActionButtons();

  // Aborting the fetch closes the SSE connection, which the server treats as
  // a cancellation of the upstream call - see server.mjs:543. Stopping is
  // therefore free of a half-finished generation still burning the GPU.
  const controller = new AbortController();
  let stopped = false;
  const note = createGenProgress(target, () => {
    stopped = true;
    controller.abort();
  });
  mount.appendChild(note.el);
  // Generate stays at the bottom of the window however far up you are, and in
  // Layout JSON everything it says goes under it: bring that into view.
  const bringStatusUp = () => { if (layoutOnly && !away()) panel.scrollIntoView({ block: 'end', behavior: 'smooth' }); };
  bringStatusUp();

  const seen = new Map();
  let finished = false;
  let failed = false;
  // The role-isolated read of the reference pictures, when one happened. Kept
  // with the result rather than only shown, because the second pass needs it:
  // that call gets the reading instead of the pictures, so it judges the
  // draft against exactly what the draft was written from.
  let referenceRead = '';

  // h3's picture tiles, numbered as the server will number them. Their
  // descriptions go with the request (collectControls) and are used as they
  // are; the server scans only the pictures that have none.
  const pictureTiles = currentPictureTiles();
  closeReadingCard();

  // Kept: a MOSS layout goes back onto the canvas it was sent with.
  const sentControls = collectControls();
  // The prompt step is a Natural language run: the same writer, canon lookup
  // and controls, with no canvas sent.
  if (layoutStep === 'prompt') {
    sentControls.mode = 'Natural language';
    delete sentControls.layout;
  }
  try {
    const res = await fetch('/api/generate', {
      method: 'POST',
      headers: { 'content-type': 'application/json' },
      signal: controller.signal,
      body: JSON.stringify({
        model: target.key,
        brief,
        controls: sentControls,
      }),
    });

    if (!res.ok) {
      const err = await res.json().catch(() => ({ message: `HTTP ${res.status}` }));
      note.remove();
      mount.appendChild(renderError({ code: err.error ?? 'error', message: err.message }));
      return;
    }

    const reader = res.body.getReader();
    const dec = new TextDecoder();
    let buf = '';

    for (;;) {
      const { done, value } = await reader.read();
      if (done) break;
      buf += dec.decode(value, { stream: true });

      let i;
      while ((i = buf.indexOf('\n\n')) !== -1) {
        const frame = buf.slice(0, i);
        buf = buf.slice(i + 2);
        const ev = /^event: (.+)$/m.exec(frame);
        const da = /^data: (.+)$/m.exec(frame);
        if (!ev || !da) continue;
        const data = JSON.parse(da[1]);

        if (ev[1] === 'queued') {
          note.say(`Waiting — ${data.position || 0} ahead of you`);
        } else if (ev[1] === 'status') {
          // A backend still loading the model is a wait, not a failure — the
          // request is being retried behind this, so say what is happening
          // rather than leaving "Generating…" up for a minute.
          //
          // `character_lookup` is the same idea for a shorter pause: the
          // server is reading canon off danbooru before the first token, and
          // an unexplained second — or fifteen, on a cold cache — reads as a
          // stall. See characterCanon in server.mjs.
          const PHASES = {
            model_loading: 'Loading the model — after a quiet spell this can take a few minutes…',
            character_lookup: 'Looking up character…',
            // The second pass, which is a whole extra generation. Without a
            // label this is the longest unexplained pause in the app.
            revising: 'Re-reading and revising…',
            // The look-first half of the reference pipeline: a whole call
            // that produces no prompt, so without a label it is a minute of
            // "Generating…" with nothing to show for it.
            reading_references: 'Looking at your references…',
            // A prompt written in passes (MOSS at Detail 10): the plan first.
            planning: 'Planning what goes where in the picture…',
          };
          // The Director's keyframes, counted. Unlike every phase above there
          // are N of these and each is a whole vision call, so a static label
          // would sit unchanged for minutes on an eight-segment timeline and
          // read as a hang. The count is the only thing that says it is
          // moving.
          if (data.state === 'reading_keyframes') {
            const total = Number(data.total) || 0;
            const done = Number(data.done) || 0;
            note.say(
              total > 1
                ? `Looking at keyframe ${done + 1} of ${total}…`
                : 'Looking at your keyframe…'
            );
          } else if (data.state === 'writing_part') {
            // The same for a prompt written in passes: one call per part.
            note.say(`Writing part ${(Number(data.done) || 0) + 1} of ${Number(data.total) || 0}…`);
          } else note.say(PHASES[data.state] ?? 'Generating…');
        } else if (ev[1] === 'warning') {
          // Server-side warnings had nowhere to land until 8 Sep 2026 — the
          // generate route has sent these since reference pictures shipped
          // and this branch did not exist, so "that model cannot see images"
          // was written to a stream nothing read. Prepended, like the
          // over-limit note below: the segments own the rest of the panel.
          const w = document.createElement('p');
          w.className = 'warning';
          w.textContent = data.message;
          mount.prepend(w);
        } else if (ev[1] === 'reference_analysis') {
          // What the model actually saw in the pictures, before it wrote a
          // word of the prompt. On screen because it is the only way to tell
          // a bad reading from a bad prompt written off a good one.
          referenceRead = data.text ?? '';
          if (referenceRead) mount.prepend(referenceReadEl(referenceRead));
        } else if (ev[1] === 'keyframe_readings') {
          // The same thing for the Director's timeline: what was seen in each
          // keyframe, before a word of the prompt was written. Folded shut
          // like the reference read, because on an eight-segment timeline
          // this is eight paragraphs and the prompt is what the panel is for.
          //
          // Prepended in REVERSE, which is what puts them in order. Each
          // prepend goes above the last, so walking the list forwards leaves
          // segment 1 at the bottom and the highest-numbered one on top —
          // shipped that way and spotted on a three-segment run, where the
          // panel read "segment 3" then "segment 1". Timeline order is the
          // only order these mean anything in.
          for (const r of [...(data.readings ?? [])].reverse()) {
            if (r?.text) mount.prepend(referenceReadEl(r.text, `What the model saw in segment ${r.index}'s keyframe`));
          }
        } else if (ev[1] === 'picture_readings') {
          // h3: what was seen in each reference picture. Onto the tiles, behind
          // their eye buttons, rather than into the output panel.
          for (const r of data.readings ?? []) placeReading(pictureTiles, r?.labels, r?.text);
        } else if (ev[1] === 'clip_readings') {
          // h3: what was seen in each video reference's frames, onto its tile
          // behind the eye button. <Video N> counts the videos whose picture
          // is referenced, in order, as the server does.
          const videoTiles = $$('#builder-mount [data-bind="reference_list"] .mmd-tile')
            .filter((t) => !t.hidden && t.dataset.kind === 'video' && (t.dataset.stream || 'video') !== 'audio');
          for (const r of data.readings ?? []) {
            const tile = videoTiles[Number(r?.video) - 1];
            if (tile && r?.text) setTileReading(tile, r.labels, r.text);
          }
        } else if (ev[1] === 'tool') {
          // The model looked something up. Named, with what it searched for,
          // for the same reason the web search says what it is searching:
          // several tool rounds on a 27B is minutes of a progress bar that
          // would otherwise say "Generating…" the whole way through, and a
          // person watching has no way to tell work from a hang.
          const what = (data.queries ?? []).join(', ');
          note.say(what ? `Checking tags: ${what}…` : 'Checking tags…');
        } else if (ev[1] === 'contract') {
          // The segment list this request will return, which can be shorter
          // than the registry's. Without it an h3 T2VA bar would sit at
          // "3 of 7" and then jump to done.
          note.expect(data.labels);
        } else if (ev[1] === 'segment') {
          // Progressive render: each segment appears as it completes.
          if (!seen.has(data.label)) {
            const el = segmentEl(target, data);
            seen.set(data.label, el);
            if (shown(data.label)) mount.appendChild(el);
            note.segment(data.label);
          }
        } else if (ev[1] === 'done') {
          // Read before remove(), so the stamp is the same number the counter
          // was showing rather than one measured a tick later.
          const took = note.elapsed();
          finished = true;
          note.remove();
          flagTab('done');
          // `ms` travels with the result, so undoing back to this one brings
          // its time back with it rather than showing the newer run's.
          const result = {
            segments: data.segments,
            model: target.key,
            ms: took,
            simple: data.simple_prompt ?? null,
            // Undo carries it too, so a second pass run after undoing back to
            // an older draft still gets that draft's own reading.
            referenceRead: data.reference_analysis ?? referenceRead ?? '',
            // Which pictures that reading was made from; a revision reuses
            // the reading only while they are still the ones selected.
            referenceIdentity: data.reference_analysis_identity ?? '',
          };
          if (away()) {
            result.sessionId = recordSessionPrompt({
              model: target.key, brief, segments: data.segments, simple: result.simple,
            });
            finishAway(target.key, result, { story: tale, undo: !tale });
            toast(`Your ${target.label} prompt is ready`, 4000);
            continue;
          }
          if (lastResult) history.push(lastResult);
          setLastResult(result);
          if (sentControls.layout) applyLayoutToStudio(data.segments, sentControls.layout);
          // The Global prompt it was written from stays the person's own; the
          // prompt step's prose becomes it.
          const prose = layoutStep === 'prompt'
            ? (data.segments ?? []).find((s) => s.label === 'Enhanced prompt')?.body
            : keepGlobal;
          if (prose) {
            layoutStudio()?.setScene({ caption: prose });
            syncFromStudio();
          }
          // Into the session list. After lastResult so a failure here cannot
          // cost the person the output that is already on screen.
          lastResult.sessionId = recordSessionPrompt({
            model: target.key,
            brief,
            segments: data.segments,
            simple: data.simple_prompt ?? null,
          });
          // The server cleans two things after the last token: tags leaking
          // out of the aspect control, and the negative-prompt defects
          // server/negative.mjs handles. Segments were rendered as they
          // streamed, so without this the panel keeps SHOWING the raw text
          // while Copy, Save and Download all give the cleaned version - and
          // a panel that disagrees with its own copy button is worse than
          // either answer alone. Found 22 Aug while testing the aspect strip;
          // the negative cleanup had the same gap since it shipped.
          //
          // The segment's own Copy button reads wrap.dataset.body, not the
          // text on screen, so that is swapped too. Until 15 Sep 2026 only the
          // screen was, and Copy handed back the raw stream - on Anima v5 that
          // is the `Core tags:` / `Description:` lines the third pass joins
          // away, pasted into ComfyUI with the labels still in.
          // A segment the server wrote after the stream (h3 picture labels'
          // Retention analysis) never streamed in, so it is added here, in
          // the place the registry orders it.
          const order = target.segments ?? [];
          for (const seg of data.segments ?? []) {
            if (seen.has(seg.label) || !seg.body || !shown(seg.label)) continue;
            const el = segmentEl(target, seg);
            const at = order.indexOf(seg.label);
            const before = [...seen].find(([label]) => at >= 0 && order.indexOf(label) > at)?.[1];
            if (before) before.before(el);
            else mount.appendChild(el);
            seen.set(seg.label, el);
          }
          for (const seg of data.segments ?? []) {
            const wrap = seen.get(seg.label);
            // Emptied by the server after it streamed: the short N/A row, not
            // a full card with a Copy button on it.
            if (wrap && /^n\/a$/i.test(String(seg.body).trim()) && !wrap.classList.contains('empty')) {
              const el = segmentEl(target, seg);
              wrap.replaceWith(el);
              seen.set(seg.label, el);
              continue;
            }
            if (wrap) wrap.dataset.body = seg.body;
            const node = wrap?.querySelector('.segment-body');
            if (node && node.textContent !== seg.body) node.textContent = seg.body;
          }
          // The fields streamed in as they were written; in Simple they are
          // now swapped for the one assembled card.
          if (lastResult.simple && promptStyle === 'simple') repaintSegments();
          stampElapsed(mount, took);
          if (data.over_limit) {
            const w = document.createElement('p');
            w.className = 'warning';
            w.textContent = `Output is ${data.over_limit.actual.toLocaleString()} characters, over this model's ${data.over_limit.limit.toLocaleString()} limit.`;
            mount.prepend(w);
          }
          updateActionButtons();
        } else if (ev[1] === 'error') {
          failed = true;
          note.remove();
          flagTab('error');
          mount.appendChild(renderError(data));
          if (away()) toast(`Your ${target.label} prompt failed: ${data.message}`, 4000);
        }
      }
    }
    // The connection closed with neither an answer nor a reason. Without this
    // the progress line would count up for ever.
    if (!finished && !failed) throw new Error('The connection closed before the prompt was finished.');
  } catch (err) {
    note.remove();
    // An abort the person asked for is not an error. Anything already
    // streamed stays on screen - it is real output, just incomplete - with a
    // line saying so rather than a red box blaming the network.
    if (stopped || err.name === 'AbortError') {
      const msg = document.createElement('p');
      msg.className = 'stream-note';
      msg.textContent = seen.size
        ? 'Stopped after ' + seen.size + ' segment' + (seen.size === 1 ? '' : 's') + '. What arrived is below.'
        : 'Stopped before anything came back.';
      mount.prepend(msg);
    } else {
      flagTab('error');
      mount.appendChild(renderError({ code: 'no connection', message: err.message }));
    }
  } finally {
    setRunning(null);
    setGenerating(false);
    setGenerateEnabled(true);
    // Stopped or failed: the prompt that was here comes back under the note,
    // so the buttons above it act on something you can see.
    if (!finished && !layoutOnly && !away() && lastResult?.segments?.length) {
      const line = document.createElement('p');
      line.className = 'stream-note';
      line.textContent = 'Your last prompt is still here:';
      const old = document.createElement('div');
      old.style.display = 'contents';
      if (lastResult.referenceRead) old.append(referenceReadEl(lastResult.referenceRead));
      for (const seg of shownSegments(lastResult, target, promptStyle)) old.append(segmentEl(target, seg));
      stampElapsed(old, lastResult.ms);
      mount.append(line, old);
      if (!story) setStory(before);
      if (picture?.model === target.key) {
        setLastRender(picture);
        showRenderResult(picture);
      }
    }
    updateActionButtons();
    refreshStatus();
    if (failed || !finished) bringStatusUp();
  }
}
