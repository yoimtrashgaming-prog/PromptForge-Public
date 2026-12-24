// The header: server status, who is here, what is on the GPU, the unload countdown, reserving a card.
import { escHtml, rawFetch } from './account.js';
import { renderDescribeLlm } from './analysis.js';
import { renderChatModels } from './chat.js';
import { $, $$, currentModel, generating, REGISTRY, toast, readableModel } from './core.js';
import { writingFor } from './keep.js';
import { renderEditLlm } from './edit.js';
import { renderPromptLlm } from './llm-picker.js';
import {
  setDirectorKeyframes, setReferenceClipSeconds, setReferenceDirectorDoc, setReferenceLaneLimits,
  setReferenceMedia, setReferenceModeLimits, setReferenceRoleLabels, setReferenceStreamModes,
  setSecondPassAvailable,
} from './references.js';
import { setRenderPending } from './render.js';
import { renderCaptionLlm } from './training.js';
import { paintLoraTab } from './wizard.js';

// ── status badge ─────────────────────────────────────────────

/**
 * The failure table's UI response for a /api/status payload, returned as data
 * rather than written straight to the DOM, so every row can be checked in
 * scripts/test-app.mjs without a browser. The spec calls these responses
 * required rather than optional; until now they were only ever read.
 *
 * `generate` is deliberately not just `llm.ok`. The model-loading row says
 * requests **queue rather than fail**, and server.mjs implements exactly that
 * — a model_loading error before the first token becomes wait, retry, ceiling
 * 90s. Disabling the button in that state would deny the user the queue that
 * was built for them. Ollama never reports loading through health(), because
 * health() only asks whether the model is installed; a backend whose /models
 * rejects during a load does, and that is the case this covers.
 */
/**
 * What the topbar chip says after the backend name.
 *
 * It used to say `llm.model` — the model named in config/server.yaml — which
 * never changes, so the chip read the same whether the card was empty, holding
 * that model, or holding a different one somebody picked in chat. Reported as
 * "even after unloading or changing model this doesn't change", which was
 * exactly right.
 *
 * Now it reports what is actually resident, because that is the question a
 * status chip is being asked. Ollama reports residency; other backends do not,
 * and for them the configured name is still the true answer since they load
 * one model at start and hold it.
 *
 * "idle" rather than "nothing loaded" for the empty case: it is not a fault,
 * the next request loads a model on its own, and the chip has no room to say
 * so. The On the GPU panel carries the longer explanation.
 */
export function loadedLabel(llm) {
  const resident = llm?.resident;
  // null means this backend cannot report residency, which is different from
  // an empty array meaning nothing is loaded.
  if (!Array.isArray(resident)) return llm?.model ?? 'unknown';
  if (!resident.length) return 'idle';
  if (resident.length === 1) return readableModel(resident[0].model ?? 'unknown');
  // More than one fits on this card. Naming them all would push the queue
  // depth off the chip, and the panel lists them properly.
  return `${resident.length} models`;
}

export function statusView(s) {
  const llm = s?.llm ?? {};
  const q = s?.queue?.depth ? ` · queue ${s.queue.depth}` : '';
  if (llm.ok) {
    return {
      dot: 'status-dot',
      text: `${llm.backend}${llm.backend === 'mock' ? '' : ` · ${loadedLabel(llm)}`}${q}`,
      title: '',
      generate: true,
    };
  }
  if (llm.code === 'model_loading') {
    return { dot: 'status-dot loading', text: 'Loading model…', title: '', generate: true };
  }
  if (llm.code === 'model_not_installed') {
    // Backend is up; the tag just is not pulled. Say so, rather than sending
    // the user to debug Ollama.
    return {
      dot: 'status-dot error',
      text: `${readableModel(llm.model)} not pulled`,
      title: llm.detail ?? '',
      generate: false,
    };
  }
  return {
    dot: 'status-dot error',
    // Spec wording, and the spec names Ollama. Left alone deliberately: this
    // is only reached when the server sent no detail at all, and health() now
    // always sends one that names the actual backend. Changing it would fail
    // the failure-table conformance test for a string nobody sees.
    text: llm.detail ?? 'Model offline — check Ollama',
    title: '',
    generate: false,
  };
}

/**
 * The offload countdown for the topbar: how long until the card is given back.
 *
 * Everything this needs was already on the wire — `server/llm.mjs` computes
 * `expires_in_seconds` from Ollama's `/api/ps` and `/api/status` has carried
 * it all along. It was only ever rendered in the GPU panel, which is owner-
 * gated admin surface, so the people who actually wanted to know whether the
 * next generate would pay a thirty-second reload could not see it. Moved to
 * the topbar on 26 Aug 2026 on the owner's ask; `residentLine` still shows the
 * longer form in the panel, where there is room for it.
 *
 * A pure function returning data, for the same reason `statusView` is one:
 * every branch below is a state somebody has to be able to assert on without
 * a browser, and the version of this that wrote straight to the DOM had the
 * model-loading row silently wrong for days.
 *
 * Returns { text, title } or null for "say nothing", which is the right answer
 * more often than it looks:
 *
 *   - the backend cannot report residency at all (`resident` is null on
 *     llama.cpp and vLLM, which load one model at start and hold it)
 *   - nothing is loaded, so there is nothing to count down
 *   - the number is missing or nonsensical
 *
 * The clock is NOT read here. The caller passes `now` so the same second can
 * be painted from a fresh poll and from the local tick between polls without
 * the two disagreeing, and so a test can pin it.
 */
const OFFLOAD_PINNED = '-1';
// Beyond this, a countdown is not telling anyone anything they can act on, and
// it is usually Ollama's way of spelling "pinned" — `keep_alive: -1` comes
// back as an expiry years out rather than as a flag.
const OFFLOAD_MAX_SECONDS = 24 * 60 * 60;

export function offloadView(llm, keepAlive, queue, now = Date.now()) {
  const resident = llm?.resident;
  if (!Array.isArray(resident) || !resident.length) return null;

  // While the card is working the countdown is meaningless: Ollama restarts
  // the clock when the request finishes, so a number here would tick toward a
  // moment that is not going to arrive. Say what is true instead.
  if (Number(queue?.running) > 0) {
    return { text: 'in use', title: 'The countdown restarts when the current job finishes.' };
  }

  if (String(keepAlive?.value ?? '') === OFFLOAD_PINNED) {
    return {
      text: 'held',
      title: 'keep_alive is -1, so this model is never unloaded on its own.',
    };
  }

  // The soonest, when more than one model is resident: that is the next time
  // anything changes, and it is the one a person is waiting on.
  let soonest = Infinity;
  for (const entry of resident) {
    const secs = Number(entry?.expires_in_seconds);
    if (Number.isFinite(secs) && secs > 0 && secs < soonest) soonest = secs;
  }
  if (!Number.isFinite(soonest)) return null;
  if (soonest > OFFLOAD_MAX_SECONDS) {
    return { text: 'held', title: 'This model is not scheduled to unload.' };
  }

  return {
    text: formatCountdown(soonest),
    // Deliberately does NOT restate the number. The tooltip is written once
    // per poll and the text ticks every second, so a number in here would be
    // up to ten seconds behind the digits beside it — which is exactly what
    // it did when first written, and reads as two different answers to the
    // same question. It explains the consequence; the text carries the count.
    title: 'Unloads from VRAM when this reaches zero, unless something uses it first. The next generate after that pays a full model load.',
    // So the local tick knows what it is counting toward without re-deriving
    // it from a payload it does not have.
    deadline: now + soonest * 1000,
  };
}

/** m:ss under an hour, h:mm over it. Never a bare number of seconds. */
export function formatCountdown(seconds) {
  const s = Math.max(0, Math.round(seconds));
  if (s >= 3600) {
    return `${Math.floor(s / 3600)}:${String(Math.floor((s % 3600) / 60)).padStart(2, '0')}h`;
  }
  return `${Math.floor(s / 60)}:${String(s % 60).padStart(2, '0')}`;
}

/** Not a backend failure but a page that cannot reach its own server. */
export const SERVER_UNREACHABLE = {
  dot: 'status-dot offline',
  text: 'Server unreachable',
  title: '',
  generate: false,
};

// ── the offload countdown, on screen ─────────────────────────
//
// The poll runs every 10 seconds. A countdown that only moved on the poll
// would sit still for ten seconds and then jump ten, which reads as broken
// rather than as slow. So the number is ticked locally every second and
// RE-SYNCED to the server's on every poll: the local clock never accumulates
// drift, because it is never the source of truth for longer than one poll.
let offloadState = null;

function setOffload(view) {
  offloadState = view;
  paintOffload();
}

export function paintOffload() {
  const el = $('#offload-timer');
  if (!el) return;
  if (!offloadState) {
    el.hidden = true;
    el.textContent = '';
    el.title = '';
    return;
  }
  el.hidden = false;
  el.title = offloadState.title ?? '';
  if (!offloadState.deadline) {
    // A word rather than a number — "in use", "held". Nothing to tick.
    el.textContent = offloadState.text;
    el.classList.remove('offload-soon');
    return;
  }
  const left = Math.max(0, (offloadState.deadline - Date.now()) / 1000);
  el.textContent = formatCountdown(left);
  // Under a minute the reload is about to become somebody's problem. Amber,
  // matching every other "you chose this and here is the consequence" state.
  el.classList.toggle('offload-soon', left < 60);
  // At zero, stop counting and wait for the poll to say what actually
  // happened. Ollama may have unloaded, or a request may have arrived in the
  // last second and reset the clock — this cannot tell which, and guessing
  // would put "0:00" on screen next to a model that is still resident.
  if (left <= 0) offloadState = { ...offloadState, deadline: null, text: '—' };
}

export async function refreshStatus() {
  const dot = $('#status-dot');
  const text = $('#status-text');
  let view = SERVER_UNREACHABLE;
  let presence;
  let statusPayload;
  try {
    const s = await fetch('/api/status').then((r) => r.json());
    view = statusView(s);
    presence = s.presence;
    statusPayload = s;
    paintLoraTab(s.training?.enabled);
    // The reference vocabulary rides on the poll that already runs rather
    // than costing its own fetch. It is effectively constant, so this is a
    // first-poll fill that keeps working if the server is restarted with
    // ffmpeg newly installed.
    if (s.references?.stream_modes?.length) setReferenceStreamModes(s.references.stream_modes);
    if (s.references?.lane_limits) setReferenceLaneLimits(s.references.lane_limits);
    if (s.references?.mode_limits) setReferenceModeLimits(s.references.mode_limits);
    if (s.references?.clip_seconds) setReferenceClipSeconds(s.references.clip_seconds);
    if (s.references?.role_labels) setReferenceRoleLabels(s.references.role_labels);
    // Assigned unconditionally: "the instruction file went missing" has to be
    // able to travel, or the toggle would linger after the reason for it did.
    setSecondPassAvailable(s.second_pass === true);
    // Assigned unconditionally for the same reason as the two around it: the
    // reader's instruction file being deleted after boot has to be able to
    // travel, or the upload lingers after the thing that reads it is gone.
    setDirectorKeyframes(s.director_keyframes?.enabled === true);
    // Assigned unconditionally, not guarded on truthiness: null means the doc
    // is not on this box, and "not here" has to be able to travel or a doc
    // deleted after boot leaves the help button pointing at nothing.
    setReferenceDirectorDoc(s.references?.director_doc ?? null);
    if (s.media) setReferenceMedia(s.media);
  } catch {
    // Leave the view as SERVER_UNREACHABLE.
  }
  dot.className = view.dot;
  text.textContent = view.text;
  // Always assigned, so a tooltip from a previous state does not linger.
  text.title = view.title;
  if (presence !== undefined) renderPresence(presence);
  renderPeople(presence, statusPayload?.queue, statusPayload?.llm, statusPayload?.comfyui);
  renderKeepAlive(statusPayload?.keep_alive);
  refreshCards();
  setRenderPending(statusPayload?.render_pending ?? 0);
  setOffload(
    statusPayload
      ? offloadView(statusPayload.llm, statusPayload.keep_alive, statusPayload.queue)
      : null
  );
  // A server older than the checked-out code. Only ever shown when both
  // commits are known and differ, so it can always be cleared by restarting.
  const stale = $('#stale-warning');
  if (stale) {
    const v = statusPayload?.version;
    stale.hidden = !v?.stale;
    if (v?.stale) {
      stale.title =
        `Running ${v.boot_commit}, but ${v.disk_commit} is checked out. ` +
        'Stop the server and run npm start again to pick up the change.';
    }
  }
  // The chat selector rides on the poll that already runs. It has to: which
  // models are resident changes on its own as Ollama expires an idle one, and
  // a selector that only told the truth at page load would say "loaded" about
  // a model that dropped out of VRAM twenty minutes ago.
  renderChatModels(statusPayload?.llm);
  renderPromptLlm(statusPayload?.llm);
  renderDescribeLlm(statusPayload?.llm);
  renderCaptionLlm(statusPayload?.llm);
  renderEditLlm(statusPayload?.llm);
  setGenerateEnabled(view.generate, view.text);
  // One slow answer greys Generate, so look again soon rather than leaving
  // it grey for the whole ten seconds to the next poll.
  clearTimeout(lookAgain);
  if (!view.generate) lookAgain = setTimeout(refreshStatus, 3000);
}
let lookAgain = null;

/**
 * Who else has the app open, from the status poll that was already running.
 *
 * Deliberately shows other people only — you know whether you are here, and
 * with five users a list that always contains yourself wastes the space. The
 * element hides entirely when nobody else is around rather than saying
 * "0 others", which would be a permanent reminder of being alone.
 */
function renderPresence(presence) {
  const host = $('#presence');
  if (!host) return;
  const others = (presence?.online ?? []).filter((u) => u.username !== presence?.you);
  if (!others.length) {
    host.hidden = true;
    host.innerHTML = '';
    return;
  }
  host.hidden = false;
  host.title = `Also signed in right now: ${others.map((u) => u.username).join(', ')}`;
  host.innerHTML =
    '<span class="presence-dot"></span>' +
    others
      .map((u) => `<span class="presence-name">${escHtml(u.display_name || u.username)}</span>`)
      .join('');
}

/**
 * How recently someone was seen, in words.
 *
 * The server sends `seconds_ago` and counts anyone inside a two-minute window
 * as present, so every number here is small. "Active now" covers the first
 * minute because a person who made a request 40 seconds ago is, for any
 * purpose this list serves, here.
 */
export function lastSeenLabel(seconds) {
  const n = Number(seconds);
  if (!Number.isFinite(n) || n < 0) return 'Active now';
  if (n < 60) return 'Active now';
  const minutes = Math.floor(n / 60);
  return `${minutes} min${minutes === 1 ? '' : 's'} ago`;
}

/**
 * The presence payload as rows, ready to render.
 *
 * You come first and are marked, which is the difference between this and the
 * topbar chip: the chip deliberately shows other people only, because it is
 * answering "is anyone else here". A panel headed "Active now" that omitted
 * you would be describing a room you are standing in.
 */
export function presenceRows(presence) {
  const you = presence?.you ?? null;
  const rows = (presence?.online ?? []).map((u) => ({
    username: u.username,
    name: u.display_name || u.username,
    you: u.username === you,
    owner: Boolean(u.is_owner),
    seen: lastSeenLabel(u.seconds_ago),
  }));
  // The server sorts alphabetically; only your own row moves.
  rows.sort((a, b) => (a.you === b.you ? 0 : a.you ? -1 : 1));
  return rows;
}

/**
 * What each person is doing right now, from the inference queue.
 *
 * The queue reports jobs with a username attached, so a row can say "generating
 * an h3 prompt" instead of the panel saying "1 running" and leaving everyone to
 * guess whose. Someone can legitimately have two: one running, one queued
 * behind it. Running wins, because that is the one holding the GPU.
 */
export function jobsByUser(queue) {
  const out = new Map();
  for (const job of queue?.jobs ?? []) {
    if (!job?.user) continue;
    const held = out.get(job.user);
    if (!held || (held.state === 'waiting' && job.state === 'running')) out.set(job.user, job);
  }
  return out;
}

/** Bytes as GB, one decimal. Ollama reports model sizes in bytes. */
export function gb(bytes) {
  const n = Number(bytes);
  if (!Number.isFinite(n) || n <= 0) return null;
  return `${(n / 1e9).toFixed(1)} GB`;
}

/**
 * How a resident model reads in the panel.
 *
 * `expires_in_seconds` counts down while nobody generates — keep_alive is 15m
 * here — so this is live rather than static. A partial offload is called out
 * because it is the difference between fast and unusably slow, and it is
 * otherwise invisible.
 */
export function residentLine(entry) {
  const bits = [];
  const size = gb(entry?.size_bytes);
  const vram = gb(entry?.vram_bytes);
  if (size) bits.push(size);
  if (size && vram && entry.vram_bytes < entry.size_bytes * 0.95) {
    bits.push(`${vram} on the card — partly on CPU`);
  }
  const secs = Number(entry?.expires_in_seconds);
  if (Number.isFinite(secs) && secs > 0) {
    // Same ceiling and the same reasoning as offloadView: past a day this is
    // not a countdown, it is Ollama spelling "pinned" as an expiry centuries
    // out. Rendered raw it reads "unloads in 153722861 min", which is not
    // wrong so much as meaningless — and it is alarming, because it looks
    // like a number that got away rather than a model that was asked to stay.
    bits.push(
      secs > OFFLOAD_MAX_SECONDS
        ? 'held — not scheduled to unload'
        : secs < 60
          ? `unloads in ${secs}s`
          : `unloads in ${Math.round(secs / 60)} min`
    );
  }
  return bits.join(' · ');
}

/**
 * The line under someone's name when they are holding or waiting on the GPU.
 *
 * Chat and prompt generation share one queue because they share one card, so
 * this has to say which it is — "Generating" against a conversation reads as a
 * prompt nobody asked for. `label` is the registry's display name for a
 * prompt job; a chat job carries the LLM tag it is being answered on, which
 * has no registry entry and falls through to the raw name. That is the point:
 * since the chat model became selectable, "Chatting" without saying on what
 * leaves the panel unable to explain why the card is busy.
 */
export function doingLabel(job, label) {
  if (!job) return null;
  const what = label ? ` · ${label}` : '';
  if (job.state === 'running') {
    const verb = job.kind === 'chat' ? 'Chatting' : job.kind === 'render' ? 'Rendering' : 'Generating';
    return { text: `${verb}${what} · ${job.seconds}s`, waiting: false };
  }
  return { text: `Waiting for the GPU${what}`, waiting: true };
}

// Initials for the avatar. Two words give two letters, one gives one — no
// slicing into the middle of a name, which produces things like "AN" for
// "Anna" and reads as a different person's initials.
function initialsOf(name) {
  const parts = String(name).trim().split(/\s+/).filter(Boolean);
  if (!parts.length) return '?';
  if (parts.length === 1) return parts[0][0].toUpperCase();
  return (parts[0][0] + parts[parts.length - 1][0]).toUpperCase();
}

/**
 * The right-edge panel. Fed by the same /api/status poll as everything else,
 * so it is at most ten seconds stale and costs no extra request.
 */
function renderPeople(presence, queue, llm, comfy) {
  const list = $('#people-list');
  const note = $('#people-note');
  const count = $('#people-tab-count');
  if (!list || !note || !count) return;

  const doing = jobsByUser(queue);
  const rows = presenceRows(presence);
  const others = rows.filter((r) => !r.you).length;

  count.textContent = String(others);
  count.classList.toggle('alone', others === 0);

  list.innerHTML = rows
    .map(
      (r) => `
      <div class="people-row${r.you ? ' you' : ''}">
        <div class="people-avatar">${escHtml(initialsOf(r.name))}</div>
        <div class="people-who">
          <div class="people-name">
            <span>${escHtml(r.name)}</span>
            ${r.you ? '<span class="people-chip">you</span>' : ''}
            ${r.owner ? '<span class="people-chip owner">owner</span>' : ''}
          </div>
          <div class="people-seen">${escHtml(r.seen)}</div>
          ${(() => {
            const job = doing.get(r.username);
            if (!job) return '';
            // The registry's label rather than the raw key, and joined with
            // a middot rather than read as "a … prompt": that phrasing needs
            // an article the keys cannot supply, and the first version said
            // "a" in front of a key starting with a vowel.
            const label = job.model
              ? REGISTRY?.models.find((m) => m.key === job.model)?.label ?? job.model
              : null;
            const doingText = doingLabel(job, label);
            if (!doingText) return '';
            return `<div class="people-doing${doingText.waiting ? ' waiting' : ''}">${escHtml(doingText.text)}</div>`;
          })()}
        </div>
      </div>`
    )
    .join('');

  // Three different empty states, because they mean three different things and
  // "nobody here" would be wrong for two of them.
  if (!rows.length) {
    note.hidden = false;
    note.textContent = presence
      ? 'Accounts are off, so nobody is being tracked.'
      : 'Waiting for the server.';
  } else if (others === 0) {
    note.hidden = false;
    note.textContent = 'Just you right now. Anyone who signs in appears here within 10 seconds.';
  } else {
    note.hidden = true;
    note.textContent = '';
  }

  renderMachine(queue, llm, comfy);
  renderQueue(queue);
}

/** Set by applyIdentity. Drives whether the queue rows carry controls. */
export let IS_OWNER = false;
// Offload is the one admin action the owner can hand out per account, so it
// gets its own flag rather than riding on IS_OWNER. Courtesy only: the server
// checks the grant on /api/admin/models/unload itself.
export let CAN_OFFLOAD = false;
// Tab 2 (TrainFlow): the owner, or an account granted `train` (26 Sep 2026).
export let CAN_TRAIN = false;
// Render from PromptForge: the owner, or an account given `render`.
export let CAN_RENDER = false;
// LoRA captions: the owner, or an account given `caption` (17 Oct 2026).
export let CAN_CAPTION = false;

/**
 * The waiting line, in order, with the owner's controls beside it.
 *
 * Everyone sees the line for the same reason the GPU block exists: five
 * people share one card, and knowing you are third behind a 27B h3 job is the
 * answer to "why is this slow". Only the owner gets the buttons.
 *
 * Deliberately not a priority system. FIFO is right almost always, and this
 * is the override for the case it is not — someone three deep who needs one
 * quick prompt. The alternative to a control is asking people to stop working.
 */
/**
 * The line under the waiting list.
 *
 * Exists because of how this feature was first reported broken: one job
 * waiting, all three controls correctly disabled, and nothing on screen saying
 * why. Reordering a queue of one is meaningless, and a running job cannot be
 * moved at all - it is already on the GPU - so both of those states need a
 * sentence rather than a dead button.
 */
export function queueNote(waitingCount, runningCount, isOwner) {
  if (!waitingCount) return '';
  if (!isOwner) {
    return runningCount
      ? 'Waiting for the job on the GPU to finish.'
      : 'Waiting for the GPU.';
  }
  if (waitingCount === 1) {
    return runningCount
      ? 'Only one job waiting, so there is nothing to reorder. It starts when the job on the GPU finishes - a running job cannot be moved.'
      : 'Only one job waiting, so there is nothing to reorder.';
  }
  return 'Top and the arrows reorder the waiting line. The job already on the GPU cannot be moved.';
}

function renderQueue(queue) {
  const block = $('#queue-block');
  const list = $('#queue-list');
  const note = $('#queue-note');
  if (!block || !list) return;

  const jobs = queue?.jobs ?? [];
  const waiting = jobs.filter((j) => j.state === 'waiting');
  const running = jobs.filter((j) => j.state === 'running');
  if (!waiting.length) {
    block.hidden = true;
    list.replaceChildren();
    if (note) note.hidden = true;
    return;
  }
  block.hidden = false;

  // Why the controls are inert, when they are. Three greyed buttons with no
  // explanation read as broken - which is exactly how this was reported, on a
  // line with one job in it where there is genuinely nowhere to move it.
  if (note) {
    const text = queueNote(waiting.length, running.length, IS_OWNER);
    note.textContent = text;
    note.hidden = !text;
  }

  // Built as nodes rather than an innerHTML string: these rows carry a
  // username and a model key, and this file has already had three innerHTML
  // sites interpolating text the project does not author. Nodes cannot have
  // that bug.
  list.replaceChildren(
    ...waiting.map((job, i) => {
      const row = document.createElement('div');
      row.className = 'queue-row';

      const place = document.createElement('span');
      place.className = 'queue-place';
      place.textContent = String(i + 1);
      row.appendChild(place);

      const who = document.createElement('div');
      who.className = 'queue-who';
      const name = document.createElement('div');
      name.className = 'queue-name';
      name.textContent = job.user ?? 'someone';
      who.appendChild(name);
      // The registry's label rather than the raw key, same as the people rows.
      const label = job.model
        ? REGISTRY?.models.find((m) => m.key === job.model)?.label ?? job.model
        : null;
      const detail = document.createElement('div');
      detail.className = 'queue-detail';
      detail.textContent = [job.kind === 'chat' ? 'chat' : label, `${job.seconds}s`]
        .filter(Boolean)
        .join(' · ');
      who.appendChild(detail);
      row.appendChild(who);

      if (IS_OWNER) {
        const controls = document.createElement('div');
        controls.className = 'queue-controls';
        for (const [direction, glyph, title] of [
          ['front', 'Top', 'Move to the front of the line'],
          ['up', '↑', 'Move up one place'],
          ['down', '↓', 'Move down one place'],
        ]) {
          const btn = document.createElement('button');
          btn.type = 'button';
          btn.className = 'queue-move';
          btn.textContent = glyph;
          btn.title = title;
          // Disabled where it would do nothing. The server clamps rather than
          // erroring, so this is only about not offering a dead click.
          btn.disabled =
            (direction !== 'down' && i === 0) || (direction === 'down' && i === waiting.length - 1);
          // A disabled button with no tooltip is indistinguishable from a
          // broken one. Say which it is.
          if (btn.disabled) {
            btn.title =
              waiting.length === 1
                ? 'Nothing to reorder - this is the only job waiting'
                : direction === 'down'
                  ? 'Already last in the line'
                  : 'Already first in the line';
          }
          btn.addEventListener('click', () => moveQueued(job.id, direction, note));
          controls.appendChild(btn);
        }
        row.appendChild(controls);
      }
      return row;
    })
  );
}

/**
 * Ask the server to move a job. The panel repaints from the response rather
 * than from what it thinks its own click did, because the line can move under
 * it between render and click — that race is the normal case here, not an
 * edge one.
 */
async function moveQueued(id, direction, note) {
  try {
    const res = await rawFetch('/api/admin/queue/move', {
      method: 'POST',
      headers: { 'content-type': 'application/json' },
      body: JSON.stringify({ id, direction }),
    });
    const data = await res.json().catch(() => ({}));
    if (!res.ok) {
      // 409 means it started or finished while the panel was open. That is
      // not an error worth a toast — the next poll shows the truth anyway.
      if (note) {
        note.hidden = false;
        note.textContent = data.message ?? `Could not move that job (${res.status}).`;
      }
      return;
    }
    if (note) {
      note.hidden = true;
      note.textContent = '';
    }
    renderQueue(data.queue);
  } catch (err) {
    if (note) {
      note.hidden = false;
      note.textContent = `Could not reach the server — ${err.message}`;
    }
  }
}

/**
 * What is actually in VRAM, and anything queued behind the people above.
 *
 * `resident` is null on every backend except Ollama — llama.cpp and vLLM load
 * one model at start and hold it, so there is nothing to ask and nothing
 * honest to show. The block hides itself rather than inventing a row.
 */
/**
 * What ComfyUI is making, as one line for the On the GPU panel, or null to
 * say nothing (rendering off, or ComfyUI asleep). Asked for 4 Oct 2026: the
 * panel showed the LLM and nothing about the other half of the card's work,
 * so an MMH3 video started in ComfyUI looked like an idle GPU.
 */
export function comfyLine(c) {
  if (!c?.up) return null;
  const b = c.busy;
  if (!b) return { text: 'ComfyUI · idle', busy: false };
  const what = [b.model, b.kind ?? 'picture'].filter(Boolean).join(' ');
  // By sound: "an Illustrious", and "an MMH3" / "an LTX" / "an SDXL", whose
  // first letter is said with a vowel; "a Krea2", "a Flux".
  const article = /^[aeiou]/i.test(what) || /^[FHLMNRSX][A-Z0-9]/.test(what) ? 'an' : 'a';
  const mins = b.seconds >= 60 ? `${Math.floor(b.seconds / 60)} min ${b.seconds % 60}s` : `${b.seconds ?? 0}s`;
  return {
    text: [
      `Generating ${article} ${what} in ComfyUI${b.source === 'promptforge' && b.user ? ` for ${b.user}` : ''}`,
      b.node,
      b.step ? `step ${b.step.value} of ${b.step.max}` : null,
      mins,
      b.source === 'outside' ? 'started in ComfyUI' : null,
      c.pending ? `${c.pending} more queued there` : null,
    ].filter(Boolean).join(' · '),
    busy: true,
  };
}

function renderMachine(queue, llm, comfy) {
  const host = $('#people-machine');
  const out = $('#gpu-resident');
  if (!host || !out) return;

  const resident = llm?.resident;
  if (!Array.isArray(resident)) {
    host.hidden = true;
    return;
  }
  host.hidden = false;

  // Offload everything, for the owner and anyone they have granted it. Sits
  // above the list because it acts on all of it; the per-model X below acts on
  // one row. Hidden rather than disabled when nothing is loaded - a button to
  // unload nothing is noise.
  const all = $('#gpu-offload-all');
  if (all) all.hidden = !CAN_OFFLOAD || !resident.length;

  if (!resident.length) {
    // Not an error state. Ollama drops an idle model on purpose, and the next
    // generate loads it again — the only cost is the wait, which is what the
    // Warm up button is for.
    out.innerHTML =
      '<div class="gpu-empty">Nothing loaded. The next generate will load it, ' +
      'or use Warm up.</div>';
  } else {
    out.innerHTML = resident
      .map((m) => {
        const detail = residentLine(m);
        const name = escHtml(m.model ?? 'unknown');
        // The X needs the offload permission. Hiding it is courtesy — the
        // server checks the grant on /api/admin/models/unload itself.
        const x = CAN_OFFLOAD
          ? `<button class="gpu-offload" data-offload="${name}" type="button"
                     title="Offload this model, freeing its VRAM now">&times;</button>`
          : '';
        // Which card, when the card router says (two V100s since 29 Nov 2026).
        const card = cardLabel(m.card);
        return `<div class="gpu-row">
          <div class="gpu-model">${card ? `<span class="gpu-card-tag">${escHtml(card)}</span> ` : ''}${name}</div>
          ${x}
          ${detail ? `<div class="gpu-detail">${escHtml(detail)}</div>` : ''}
        </div>`;
      })
      .join('');
  }

  // Anyone in the queue with no name on them — a probe, a script, a signed-out
  // path. Counted rather than hidden, or the panel disagrees with the depth.
  const anon = (queue?.jobs ?? []).filter((j) => !j.user).length;
  if (anon) {
    out.innerHTML += `<div class="gpu-detail">${anon} job${anon === 1 ? '' : 's'} with no account attached</div>`;
  }

  // The other half of the card's work: ComfyUI, whoever started the job.
  const line = comfyLine(comfy);
  if (line) {
    out.innerHTML += `<div class="gpu-row gpu-comfy${line.busy ? ' busy' : ''}"><div class="gpu-model">${escHtml(line.text)}</div></div>`;
  }
}

/**
 * Offloading, owner only.
 *
 * Delegated on the container, because these rows are rebuilt every ten seconds
 * by the status poll and per-row listeners would be re-bound each time.
 *
 * Both paths confirm first. keep_alive is 15m here because ComfyUI shares the
 * card, so this is usually pressed to take the GPU back — and taking it back
 * while somebody else is mid-generation is exactly the case worth naming
 * before the click rather than after.
 */
// ── reserve a card ───────────────────────────────────────────
//
// Owner only, enforced on /api/admin/cards. The card router decides which card
// a model loads on; a reservation tells it "this card keeps only these". One
// dropdown per card: Free, Hold (keep what is there, load nothing new), or
// Only <model>. Rebuilt only when what it shows changes, and never while the
// owner has it open, so the ten-second status poll cannot yank a choice away.

export function cardLabel(card) {
  if (!card) return null;
  if (card === 'both') return 'both GPUs';
  const n = /^gpu(\d+)$/.exec(card)?.[1];
  return n != null ? `GPU ${n}` : card;
}

/** Dropdown value for a card's reservation: 'free', 'hold', or 'only:<model>'. */
export function reservationValue(reserved) {
  if (!reserved) return 'free';
  const models = reserved.models ?? [];
  if (reserved.hold || !models.length) return 'hold';
  return `only:${models[0]}`;
}

let cardsSignature = '';
let cardsBusy = false;

async function refreshCards() {
  const host = $('#gpu-cards');
  const list = $('#gpu-cards-list');
  if (!host || !list) return;
  if (!IS_OWNER) { host.hidden = true; return; }
  if (cardsBusy || list.contains(document.activeElement)) return;
  let data;
  try {
    const res = await rawFetch('/api/admin/cards');
    data = await res.json();
  } catch {
    return; // keep whatever is shown; the next poll tries again
  }
  if (!data?.available) { host.hidden = true; return; }
  host.hidden = false;

  const models = data.models ?? [];
  const cards = Object.entries(data.cards ?? {});
  const signature = JSON.stringify([models, cards.map(([c, v]) => [c, reservationValue(v.reserved), (v.loaded ?? []).map((l) => [l.model, l.busy])])]);
  if (signature === cardsSignature) return;
  cardsSignature = signature;

  list.innerHTML = cards.map(([card, v]) => {
    const value = reservationValue(v.reserved);
    const loaded = (v.loaded ?? []).map((l) => `${shortModel(l.model)}${l.busy ? ' (answering)' : ''}`).join(', ') || 'empty';
    const opts = [
      ['free', 'Free'],
      ['hold', 'Hold - keep what is loaded'],
      ...models.map((m) => [`only:${m}`, `Only ${shortModel(m)}`]),
    ];
    // A reservation for a model that has since left the list still shows.
    if (value.startsWith('only:') && !models.includes(value.slice(5))) opts.push([value, `Only ${shortModel(value.slice(5))}`]);
    return `<div class="gpu-card-row">
      <div class="gpu-card-name">${escHtml(cardLabel(card))}<span class="gpu-detail"> · ${escHtml(loaded)}</span></div>
      <select data-card="${escHtml(card)}" class="${value === 'free' ? '' : 'reserved'}">
        ${opts.map(([val, label]) => `<option value="${escHtml(val)}"${val === value ? ' selected' : ''}>${escHtml(label)}</option>`).join('')}
      </select>
    </div>`;
  }).join('');
}

/**
 * "hf.co/someone/Qwen3.8-27B-Instruct:Q6_K" -> "Q6_K · Qwen3.8-27B-Instruct".
 * The quant goes first: several entries share one long family name, and a
 * narrow dropdown cuts the end off, which is the only part that differs.
 */
export function shortModel(id) {
  const last = String(id ?? '').split('/').pop();
  const i = last.lastIndexOf(':');
  return i > 0 ? `${last.slice(i + 1)} · ${last.slice(0, i)}` : last;
}

export function initCards() {
  const list = $('#gpu-cards-list');
  const note = $('#gpu-cards-note');
  if (!list) return;
  list.addEventListener('change', async (ev) => {
    const sel = ev.target.closest('select[data-card]');
    if (!sel) return;
    const card = sel.dataset.card;
    const value = sel.value;
    const reserve = value === 'free' ? null
      : value === 'hold' ? { models: [] }
      : { models: [value.slice(5)] };
    cardsBusy = true;
    sel.disabled = true;
    try {
      const res = await rawFetch('/api/admin/cards', {
        method: 'PUT',
        headers: { 'content-type': 'application/json' },
        body: JSON.stringify({ card, reserve }),
      });
      const data = await res.json().catch(() => ({}));
      if (!res.ok) {
        if (note) { note.className = 'gpu-keepalive-note bad'; note.textContent = data.message ?? `Could not change it (${res.status}).`; }
      } else {
        const label = cardLabel(card);
        toast(value === 'free' ? `${label} is free` : value === 'hold' ? `${label} held` : `${label} reserved for ${shortModel(value.slice(5))}`);
        if (note) { note.className = 'gpu-keepalive-note'; note.textContent = 'A reserved card keeps what it holds and loads nothing else. Free cards take whatever is asked for next.'; }
      }
    } catch (err) {
      if (note) { note.className = 'gpu-keepalive-note bad'; note.textContent = `Could not reach the server - ${err.message}`; }
    } finally {
      cardsBusy = false;
      cardsSignature = '';
      sel.disabled = false;
      sel.blur();
      refreshCards();
      refreshStatus();
    }
  });
}

// ── how long a model stays in VRAM ───────────────────────────
//
// Owner only, and enforced on /api/admin/models/keep-alive rather than by
// hiding the control. Presets come from /api/status so the labels and the
// server's validator cannot drift apart.

let keepAliveSignature = '';

function renderKeepAlive(keepAlive) {
  const host = $('#gpu-keepalive');
  const sel = $('#gpu-keepalive-select');
  const note = $('#gpu-keepalive-note');
  if (!host || !sel) return;

  host.hidden = !IS_OWNER || !keepAlive;
  if (host.hidden) return;

  const presets = keepAlive.presets ?? [];
  const signature = presets.map((p) => p.value).join(',');
  if (signature !== keepAliveSignature) {
    keepAliveSignature = signature;
    sel.replaceChildren();
    for (const p of presets) {
      const opt = document.createElement('option');
      opt.value = p.value;
      opt.textContent = p.label;
      sel.appendChild(opt);
    }
    // A value set by typing rather than picking - 90s, say - is not in the
    // preset list and would otherwise select the first entry, which would read
    // as the setting having reverted.
    const custom = document.createElement('option');
    custom.value = '__custom__';
    custom.textContent = 'Custom';
    sel.appendChild(custom);
  }

  const current = String(keepAlive.value ?? '');
  const known = presets.some((p) => p.value === current);
  sel.value = known ? current : '__custom__';
  if (!known) {
    sel.options[sel.options.length - 1].textContent = keepAlive.label || current;
  }

  // Only ever explains; never restates the dropdown. The one thing worth
  // saying is what it does NOT do, because that is the surprising part.
  if (note && !note.dataset.dirty) {
    note.className = 'gpu-keepalive-note';
    note.textContent = keepAlive.overridden
      ? 'Set here, and kept across restarts. Applies to the next request - it does not evict what is already loaded.'
      : 'From config/server.yaml. Changing it here keeps across restarts, and applies to the next request rather than evicting what is loaded.';
  }
}

export function initKeepAlive() {
  const sel = $('#gpu-keepalive-select');
  const custom = $('#gpu-keepalive-custom');
  const note = $('#gpu-keepalive-note');
  if (!sel) return;

  const say = (text, kind) => {
    if (!note) return;
    note.className = `gpu-keepalive-note${kind ? ` ${kind}` : ''}`;
    note.textContent = text;
    // Held so the next status poll does not wipe the answer half a second
    // after it appears.
    note.dataset.dirty = '1';
    setTimeout(() => delete note.dataset.dirty, 6000);
  };

  const save = async (value) => {
    try {
      const res = await rawFetch('/api/admin/models/keep-alive', {
        method: 'POST',
        headers: { 'content-type': 'application/json' },
        body: JSON.stringify({ value }),
      });
      const data = await res.json().catch(() => ({}));
      if (!res.ok) {
        // The server's own words: it is the thing that knows what it accepts.
        say(data.message ?? `Could not set that (${res.status}).`, 'bad');
        return;
      }
      say(`Models now unload after ${data.label.toLowerCase()}.`, 'ok');
      toast(`Unload after ${data.label.toLowerCase()}`);
      if (custom) custom.value = '';
      refreshStatus();
    } catch (err) {
      say(`Could not reach the server - ${err.message}`, 'bad');
    }
  };

  sel.addEventListener('change', () => {
    if (sel.value === '__custom__') {
      // Picking "Custom" is not itself a setting; it points at the box.
      custom?.focus();
      say('Type a duration in the box, then press Enter.', null);
      return;
    }
    save(sel.value);
  });

  custom?.addEventListener('keydown', (e) => {
    if (e.key !== 'Enter') return;
    e.preventDefault();
    const value = custom.value.trim();
    if (value) save(value);
  });
  // Leaving the box with something typed and unsent is a silent loss, so
  // commit on blur too.
  custom?.addEventListener('blur', () => {
    const value = custom.value.trim();
    if (value) save(value);
  });
}

const BREAK = String.fromCharCode(10, 10);

export function initOffload() {
  const out = $('#gpu-resident');
  const all = $('#gpu-offload-all');

  const send = async (body, describe) => {
    try {
      const res = await rawFetch('/api/admin/models/unload', {
        method: 'POST',
        headers: { 'content-type': 'application/json' },
        body: JSON.stringify(body),
      });
      const data = await res.json().catch(() => ({}));
      if (!res.ok) {
        // The backend's own words. A refusal here is Ollama's to explain.
        toast(data.detail || data.message || `Offload failed (${res.status})`);
        return;
      }
      toast(describe(data));
    } catch (err) {
      toast(`Could not reach the server — ${err.message}`);
    } finally {
      // Straight from Ollama rather than from what this click assumed.
      refreshStatus();
    }
  };

  out?.addEventListener('click', (e) => {
    const btn = e.target.closest('button[data-offload]');
    if (!btn) return;
    const model = btn.dataset.offload;
    if (!confirm(`Offload ${model}?${BREAK}It leaves VRAM now. Anything generating with it finishes first, and the next request loads it again.`)) {
      return;
    }
    btn.disabled = true;
    send({ model }, () => `${model} offloaded`);
  });

  all?.addEventListener('click', () => {
    if (!confirm(`Offload every loaded model?${BREAK}The card is handed back immediately. Anything mid-generation finishes first, and the next request reloads what it needs.`)) {
      return;
    }
    all.disabled = true;
    send({ all: true }, (data) => {
      all.disabled = false;
      const n = data.unloaded?.length ?? 0;
      if (!n) return data.detail === 'nothing was loaded' ? 'Nothing was loaded' : 'Nothing offloaded';
      return `Offloaded ${n} model${n === 1 ? '' : 's'}`;
    });
  });
}

export function togglePeople(open) {
  const panel = $('#people-panel');
  const tab = $('#people-tab');
  if (!panel || !tab) return;
  const next = open ?? panel.hidden;
  panel.hidden = !next;
  tab.setAttribute('aria-expanded', String(next));
}

export function setGenerateEnabled(ok, why = '') {
  for (const btn of $$('[data-bind="generate"], [data-bind="generate_prompt"], [data-bind="generate_json"]')) {
    btn.disabled = !ok || generating;
    // Another model's prompt is still being written: say so, or this is a
    // grey button with nothing on the page to explain it.
    const other = generating && writingFor() && writingFor() !== currentModel?.key
      ? REGISTRY.models.find((m) => m.key === writingFor())?.label : null;
    btn.dataset.label ??= btn.textContent;
    const text = other ? `Still writing your ${other} prompt…` : btn.dataset.label;
    if (btn.textContent !== text) btn.textContent = text;
    btn.title = !ok && !generating && why ? `Waiting for the AI: ${why}` : 'Ctrl+Enter';
  }
}

// Another file cannot assign to a variable it imports, so those that need to call these.
export function setIsOwner(value) { return (IS_OWNER = value); }
export function setCanOffload(value) { return (CAN_OFFLOAD = value); }
export function setCanTrain(value) { return (CAN_TRAIN = value); }
export function setCanRender(value) { return (CAN_RENDER = value); }
export function setCanCaption(value) { return (CAN_CAPTION = value); }
