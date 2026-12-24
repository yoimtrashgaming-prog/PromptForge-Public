// The Chat tab, the model that answers it, and its render settings.
import { escHtml, PREFS, rawFetch } from './account.js';
import { $, copyText, REGISTRY, toast, readableModel } from './core.js';
import { chatEditEl, saveBlob } from './edit.js';
import { sessionTitle } from './generate.js';
import { loadLibraryEntry, USER_HEADER } from './library.js';
import { openRenderModels, wireRenderModels } from './render-admin.js';
import {
  allPresets, applyFilePreset, applyPreset, audioAbort, lastRender, loadRenderOptions,
  matchingPreset, paintRender, paintRenderModal, pickedWorkflow, readRenderPrefs, rememberWorkflow,
  renderAbort, renderEpoch, renderLoraAll, renderModelOverride, renderNegativeEdit, renderOptions,
  renderSettings, saveRenderPrefs, setRenderEpoch, setRenderLoraAll, setRenderModelOverride,
  setRenderNegativeEdit, setRenderOptions, setRenderSettings, startAudioRender, startRender,
} from './render.js';
import { CAN_RENDER, gb } from './status.js';

// ── chat (Tab 5) ─────────────────────────────────────────────
//
// Prose, not segments: chat/default.md says so itself — "The segment format
// does not apply here" — so this streams straight into a bubble rather than
// through the segment parser.
//
// Web search is absent rather than stubbed. It needs SearXNG in Docker and
// `search.enabled` is false; nothing here pretends otherwise. When it lands,
// the seam is the `searched` and `citations` fields the stored message schema
// already carries.

let chatId = null;           // the open conversation, or null for a fresh one
let chatSending = false;
// Sticky, deliberately: a run of questions about something current should not
// mean pressing the button every time. It is visibly on, so nobody has to
// wonder whether the last answer was searched.
export let chatSearchOn = false;

/**
 * Split an answer into text and citation markers.
 *
 * The model is told to write [1], [2] against the numbered results it was
 * given, so those markers are the contract between the search block and the
 * rendered answer. Returned as parts rather than HTML because the answer is
 * untrusted text: the caller builds nodes, and nothing here can inject markup.
 *
 * A marker with no matching source stays as literal text. Models write "[1]"
 * for other reasons — array indices, references to a numbered list they made
 * up — and turning one of those into a dead link is worse than leaving it.
 */
export function citationParts(text, citations = []) {
  const byNumber = new Map((citations ?? []).map((c) => [Number(c.n), c]));
  const parts = [];
  let last = 0;
  const src = String(text ?? '');

  for (const match of src.matchAll(/\[(\d{1,2})\]/g)) {
    const cite = byNumber.get(Number(match[1]));
    if (!cite) continue;
    // Not when it is attached to a word: `layers[1]` and `steps[0]` are code,
    // and a source that happens to be numbered 1 should not turn an array
    // index into a link. Prose citations follow a space or punctuation.
    //
    // The cost of this rule is a citation written tight against the last word
    // — "rank 128[1]" — which is rendered as text instead. That is the safer
    // way to be wrong: a missing link is a citation you can still read, while
    // a linked array index is a claim the answer never made.
    if (match.index > 0 && /[A-Za-z0-9_]/.test(src[match.index - 1])) continue;
    if (match.index > last) parts.push({ type: 'text', value: src.slice(last, match.index) });
    parts.push({ type: 'cite', n: Number(match[1]), url: cite.url, title: cite.title, domain: cite.domain });
    last = match.index + match[0].length;
  }
  if (last < src.length) parts.push({ type: 'text', value: src.slice(last) });
  return parts;
}

const EMPTY_REPLY = 'The model sent back an empty reply. Retry your question, or pick another model above.';

function chatMessageEl(role, content, state) {
  const wrap = document.createElement('div');
  wrap.className = `chat-msg ${role}${state ? ` ${state}` : ''}`;
  const who = document.createElement('div');
  who.className = 'chat-role';
  who.textContent = role === 'user' ? 'You' : 'Assistant';
  const body = document.createElement('div');
  body.className = 'chat-body';
  // textContent, never innerHTML. Model output is untrusted text like any
  // other, and this is the surface most likely to carry markup.
  body.textContent = content;
  wrap.append(who, body);
  return wrap;
}

/**
 * Re-render an answer with its citation markers turned into links.
 *
 * Run once when the answer finishes, not per token: a marker can arrive split
 * across two chunks, and rewriting the body mid-stream would make the text
 * jump. Nodes are built one at a time — the answer never touches innerHTML.
 */
function applyCitations(body, text, citations) {
  const parts = citationParts(text, citations);
  if (!parts.some((p) => p.type === 'cite')) return;
  body.textContent = '';
  for (const part of parts) {
    if (part.type === 'text') {
      body.appendChild(document.createTextNode(part.value));
      continue;
    }
    const link = document.createElement('a');
    link.className = 'cite';
    link.href = part.url;
    link.target = '_blank';
    // A local app opening a remote page: deny it the opener handle.
    link.rel = 'noopener noreferrer';
    link.textContent = String(part.n);
    link.title = `${part.title ?? ''}${part.domain ? ` — ${part.domain}` : ''}`.trim();
    body.appendChild(link);
  }
}

/**
 * A picture chat rendered, under the reply that carries its prompt. `source`
 * is what Open in builder loads: the model, the brief, and the prompt as
 * segments. From 13 Nov 2026 a copy is kept with the conversation (`saved`)
 * and lasts as long as it does; a render older than that lives on the server
 * for a day, and after that the conversation says so instead of showing a
 * broken image.
 */
function chatRenderEl(render, source) {
  const box = document.createElement('div');
  box.className = 'chat-render';
  const src = render.saved || render.url;
  const link = document.createElement('a');
  link.href = src;
  link.target = '_blank';
  link.rel = 'noopener';
  const img = document.createElement('img');
  img.src = src;
  img.alt = 'Rendered picture';
  img.onerror = () => {
    box.textContent = 'This picture is gone from the server — renders made before it was kept with the chat lasted a day.';
    box.classList.add('gone');
  };
  link.append(img);
  // What drew it (30 Nov 2026), so a picked checkpoint or LoRA shows.
  const drawn = chatRenderLine(render);
  const meta = drawn ? Object.assign(document.createElement('div'), { className: 'chat-render-meta', textContent: drawn }) : null;
  const actions = document.createElement('div');
  actions.className = 'render-actions';
  if (chatRenderModels().some((m) => m.key === (render.model ?? source?.model))) {
    const set = Object.assign(document.createElement('button'), { className: 'ghost', type: 'button', textContent: 'Render settings' });
    set.addEventListener('click', () => openChatRender(render.model ?? source?.model));
    actions.append(set);
  }
  const pin = Object.assign(document.createElement('button'), { className: 'ghost', type: 'button', textContent: 'Pin' });
  pin.addEventListener('click', async () => {
    pin.disabled = true;
    try {
      const res = await fetch(`/api/render/${render.id}/pin`, {
        method: 'POST',
        headers: { 'content-type': 'application/json', ...USER_HEADER },
        body: JSON.stringify({ brief: source?.brief ?? '' }),
      });
      const body = await res.json();
      if (!res.ok) throw new Error(body.message ?? 'Could not pin it.');
      toast(`Pinned as ${body.name}`);
    } catch (err) {
      toast(err.message);
    } finally {
      pin.disabled = false;
    }
  });
  actions.append(pin);
  if (source?.segments?.length && REGISTRY?.models.some((m) => m.key === source.model)) {
    const open = Object.assign(document.createElement('button'), { className: 'ghost', type: 'button', textContent: 'Open in builder' });
    open.addEventListener('click', async () => {
      $('.main-tab[data-tab="prompt"]')?.click();
      await loadLibraryEntry({
        model: source.model,
        brief: source.brief ?? '',
        segments: source.segments,
        title: sessionTitle(source.brief),
        render: { ...render },
      });
    });
    actions.append(open);
  }
  box.append(...[link, meta, actions].filter(Boolean));
  return box;
}

/** A stored chat render's prompt as builder segments, labelled the way its model labels them. */
function chatRenderSegments(m) {
  const model = REGISTRY?.models.find((x) => x.key === m.tool?.model);
  if (!model || !m.tool?.positive) return [];
  const meta = new Set(model.meta_segments ?? []);
  const label = (model.segments ?? []).find((l) => !meta.has(l) && !/negative/i.test(l)) ?? 'Prompt';
  return [
    { label, body: m.tool.positive },
    ...(m.tool.negative ? [{ label: 'Negative prompt', body: m.tool.negative }] : []),
  ];
}

/** The "searched for X" line above an answer that used search. */
function searchedEl(searched) {
  const row = document.createElement('div');
  row.className = `chat-searched${searched.results ? '' : ' failed'}`;
  row.textContent = searched.results
    ? `Searched the web for "${searched.query}" — ${searched.results} result${searched.results === 1 ? '' : 's'}`
    : `Searched for "${searched.query}" — ${searched.detail ?? 'nothing came back'}. Answered from model knowledge.`;
  return row;
}

// Chat's auto-summary (9 Nov 2026): everything above this line reaches the
// model as a summary, not word for word. Said on the page, because a model
// that has forgotten a detail with no visible reason looks broken.
function chatCompactedEl() {
  const row = document.createElement('div');
  row.className = 'chat-compacted';
  row.textContent = 'Earlier messages summarised to make room — the model now works from a summary of everything above this line, plus the latest prompt for each model, word for word.';
  return row;
}

// A chat continued from another (11 Nov 2026): at the top, saying where it
// came from, so the model knowing things this page never showed makes sense.
function chatContinuedEl(fromTitle, ok = true) {
  const row = document.createElement('div');
  row.className = 'chat-compacted';
  row.textContent = ok
    ? `Continued from "${fromTitle}" — the model starts from a summary of that chat, plus the latest prompt for each model, word for word. The old chat is still in your list.`
    : `Continued from "${fromTitle}", but its summary could not be written, so this chat starts fresh. The old chat is still in your list.`;
  return row;
}

// ── context meter (11 Nov 2026) ──────────────────────────────
//
// The ring by the message box: how full the model's context is, counted by
// the server exactly as the summary step counts (server/chat-compact.mjs
// contextReport). Blue while there is room, amber from the point where the
// next message asks what to do, red when the chat is full.

let chatContextReport = null;
// Chats where the person answered "keep chatting": not asked again on every
// message, only once the chat is actually full.
const chatKeepGoing = new Set();

function formatTokens(n) {
  const v = Number(n) || 0;
  return v >= 10000 ? `${Math.round(v / 1000)}k` : v >= 1000 ? `${(v / 1000).toFixed(1)}k` : String(v);
}

function chatContextLevel(report) {
  if (!report?.limit) return null;
  const share = report.used / report.limit;
  return share >= report.full_at ? 'full' : share >= report.compact_at ? 'high' : 'ok';
}

function paintChatMeter(report) {
  chatContextReport = report?.limit ? report : null;
  const el = $('#chat-meter');
  if (!el) return;
  if (!chatContextReport) { el.hidden = true; return; }
  const r = chatContextReport;
  const share = Math.min(1, r.used / r.limit);
  const pct = Math.round(share * 100);
  const level = chatContextLevel(r);
  el.hidden = false;
  el.dataset.level = level;
  const circ = 2 * Math.PI * 8;
  el.querySelector('.chat-meter-fill').style.strokeDasharray = `${(share * circ).toFixed(2)} ${circ.toFixed(2)}`;
  el.setAttribute('aria-label', `Context ${pct}% used`);

  const card = el.querySelector('.chat-meter-card');
  card.innerHTML = '';
  const add = (tag, cls, text) => {
    const n = document.createElement(tag);
    if (cls) n.className = cls;
    if (text != null) n.textContent = text;
    card.appendChild(n);
    return n;
  };
  const head = add('div', 'cm-head');
  const big = document.createElement('strong');
  big.textContent = `${pct}%`;
  head.append(big, document.createTextNode(' '));
  const of = document.createElement('span');
  of.textContent = 'of context used';
  head.appendChild(of);
  add('div', 'cm-sub', `${formatTokens(r.used)} of ${formatTokens(r.limit)} tokens`);
  const bar = add('div', 'cm-bar');
  const fill = document.createElement('span');
  fill.style.width = `${pct}%`;
  const mark = document.createElement('i');
  mark.style.left = `${Math.round(r.compact_at * 100)}%`;
  bar.append(fill, mark);

  const rows = [
    ['Conversation', r.parts.conversation],
    ['Pictures', r.parts.pictures],
    ['Summary of earlier messages', r.parts.summary],
    ['PromptForge instructions', r.parts.instructions],
    ['Tools', r.parts.tools],
  ].filter(([, n]) => n > 0);
  const list = add('dl', 'cm-parts');
  for (const [label, n] of rows) {
    const dt = document.createElement('dt');
    dt.textContent = label;
    const dd = document.createElement('dd');
    dd.textContent = formatTokens(n);
    list.append(dt, dd);
  }
  add('p', 'cm-note', level === 'full'
    ? 'This chat is full. Compact it or continue in a new chat to keep going.'
    : level === 'high'
      ? 'Past 70%. Your next message asks whether to keep chatting, compact this chat, or continue in a new one.'
      : 'At 70% you are asked whether to compact this chat or continue in a new one.');
  add('p', 'cm-fine', 'Estimated, and on the high side on purpose.');
}

export async function refreshChatMeter() {
  const q = new URLSearchParams();
  if (chatId) q.set('id', chatId);
  if (chatModel) q.set('model', chatModel);
  try {
    const res = await fetch(`/api/chat-context?${q}`);
    paintChatMeter(res.ok ? await res.json() : null);
  } catch {
    paintChatMeter(null);
  }
}

/**
 * Ask what to do with a long chat. Resolves 'keep', 'compact', 'new', or null
 * for Cancel. "Keep chatting" is not offered once the chat is full.
 */
function askChatContext(report, { full = false } = {}) {
  const dlg = $('#chat-context-dialog');
  if (!dlg) return Promise.resolve(null);
  const share = report?.limit ? Math.min(100, Math.round((report.used / report.limit) * 100)) : null;
  $('#chat-context-title').textContent = full ? 'This chat is full' : 'This chat is getting long';
  $('#chat-context-pct').textContent = share == null ? '' : `${share}%`;
  dlg.dataset.level = full ? 'full' : 'high';
  $('#chat-context-keep').hidden = full;
  dlg.hidden = false;
  (full ? $('#chat-context-compact') : $('#chat-context-keep')).focus();
  return new Promise((resolve) => {
    const done = (answer) => {
      dlg.hidden = true;
      dlg.removeEventListener('click', onClick);
      document.removeEventListener('keydown', onKey, true);
      resolve(answer);
    };
    const onClick = (e) => {
      const b = e.target.closest('button[data-choice]');
      if (b) done(b.dataset.choice || null);
      else if (e.target === dlg) done(null);
    };
    const onKey = (e) => {
      if (e.key === 'Escape') { e.preventDefault(); e.stopPropagation(); done(null); }
    };
    dlg.addEventListener('click', onClick);
    document.addEventListener('keydown', onKey, true);
  });
}

// Live, during a send: the line goes before the upto-th message on the page.
function placeChatCompacted(thread, upto) {
  thread.querySelectorAll('.chat-compacted').forEach((el) => el.remove());
  const target = thread.querySelectorAll('.chat-msg')[upto];
  if (target) thread.insertBefore(chatCompactedEl(), target);
}

function chatScrollToEnd() {
  const thread = $('#chat-thread');
  if (thread) thread.scrollTop = thread.scrollHeight;
}

export function renderChatEmpty() {
  const thread = $('#chat-thread');
  if (!thread) return;
  thread.innerHTML = `
    <div class="empty-state">
      <strong>No messages yet</strong>
      Ask about training settings, samplers, dataset prep — anything.<br>
      Conversations stay on this machine and are saved to your account.
    </div>`;
}

/**
 * Days left before the retention sweep takes a conversation, or null if
 * nothing will.
 *
 * Counted from the last message, which is what the server counts from. A
 * locked conversation returns null because nothing is coming for it.
 */
export function daysUntilSwept(chat, retentionDays, now = Date.now()) {
  const days = Number(retentionDays);
  if (!Number.isFinite(days) || days <= 0) return null;
  if (chat?.locked) return null;
  const last = Date.parse(chat?.updated_at ?? '');
  if (!Number.isFinite(last)) return null;
  const left = Math.ceil((last + days * 86400000 - now) / 86400000);
  return Math.max(0, left);
}

// ── the sidebar's right-click menu (26 Sep 2026) ──────────────
//
// Rename, pin, lock, delete. Lock and delete reuse the row's own buttons, so
// there is one code path for each whichever way they are reached.
export function closeChatMenu() {
  document.querySelector('.chat-menu')?.remove();
}

function openChatMenu(x, y, c, row, { lock, del }) {
  closeChatMenu();
  const menu = document.createElement('div');
  menu.className = 'chat-menu';
  menu.setAttribute('role', 'menu');
  const item = (label, action) => {
    const b = document.createElement('button');
    b.type = 'button';
    b.setAttribute('role', 'menuitem');
    b.textContent = label;
    b.addEventListener('click', (e) => {
      e.stopPropagation();
      closeChatMenu();
      action();
    });
    menu.appendChild(b);
  };
  item('Rename', () => renameChatInline(c, row));
  item(c.pinned ? 'Unpin' : 'Pin to top', async () => {
    const res = await fetch(`/api/chat/${c.id}/pin`, {
      method: 'POST',
      headers: { 'content-type': 'application/json' },
      body: JSON.stringify({ pinned: !c.pinned }),
    });
    if (!res.ok) toast('Could not change the pin');
    refreshChatHistory();
  });
  item(c.locked ? 'Unlock' : 'Lock', () => lock.click());
  item('Delete', () => del.click());
  menu.lastChild.classList.add('danger');

  document.body.appendChild(menu);
  // Kept on screen when the click is near the right or bottom edge.
  const r = menu.getBoundingClientRect();
  menu.style.left = `${Math.min(x, window.innerWidth - r.width - 8)}px`;
  menu.style.top = `${Math.min(y, window.innerHeight - r.height - 8)}px`;
  menu.querySelector('button')?.focus();
}

/** Rename in place: the title becomes a text box; Enter or leaving it saves, Escape cancels. */
function renameChatInline(c, row) {
  const title = row.querySelector('.chat-item-title');
  if (!title) return;
  const input = document.createElement('input');
  input.type = 'text';
  input.className = 'chat-item-rename';
  input.value = c.title;
  input.maxLength = 80;
  let done = false;
  const finish = async (save) => {
    if (done) return;
    done = true;
    const next = input.value.trim();
    if (save && next && next !== c.title) {
      const res = await fetch(`/api/chat/${c.id}/rename`, {
        method: 'POST',
        headers: { 'content-type': 'application/json' },
        body: JSON.stringify({ title: next }),
      });
      if (!res.ok) toast((await res.json().catch(() => ({}))).message ?? 'Could not rename it');
    }
    refreshChatHistory();
  };
  input.addEventListener('keydown', (e) => {
    if (e.key === 'Enter') { e.preventDefault(); finish(true); }
    else if (e.key === 'Escape') { e.preventDefault(); finish(false); }
  });
  input.addEventListener('blur', () => finish(true));
  // Clicking into the box must not open the chat underneath it.
  input.addEventListener('click', (e) => e.stopPropagation());
  title.replaceWith(input);
  input.focus();
  input.select();
}

export async function refreshChatHistory() {
  const list = $('#chat-list');
  if (!list) return;
  let chats = [];
  let retentionDays = 0;
  let searchInfo = null;
  try {
    const payload = await fetch('/api/chat/history').then((r) => r.json());
    chats = payload.chats ?? [];
    retentionDays = payload.retention_days ?? 0;
    searchInfo = payload.search ?? null;
  } catch {
    // The sidebar is navigation, not content. An unreachable server is
    // already reported by the status dot.
    return;
  }
  list.innerHTML = '';
  for (const c of chats) {
    const row = document.createElement('div');
    row.className = `chat-item${c.id === chatId ? ' active' : ''}${c.locked ? ' locked' : ''}`;

    const title = document.createElement('div');
    title.className = 'chat-item-title';
    title.textContent = c.title;

    // The tooltip carries the whole story: size, and what is going to happen
    // to it. The row itself only shouts when the answer is "soon".
    const left = daysUntilSwept(c, retentionDays);
    const counted = `${c.message_count} message${c.message_count === 1 ? '' : 's'}`;
    // "deleted in 0 days" is technically true and reads like a bug, so the
    // last day says what actually happens instead of counting to zero.
    title.title = c.locked
      ? `${counted} · locked, so it is never deleted`
      : left === null
        ? counted
        : left === 0
          ? `${counted} · past the window — deleted at the next sweep unless you reply or lock it`
          : `${counted} · deleted in ${left} day${left === 1 ? '' : 's'} unless you reply or lock it`;

    // A warning only when it is close enough to matter. A countdown on every
    // row would be noise on the ones with a fortnight left.
    if (left !== null && left <= 3) {
      const soon = document.createElement('span');
      soon.className = 'chat-item-soon';
      soon.textContent = left === 0 ? 'today' : `${left}d`;
      soon.title = 'This conversation is about to be deleted. Lock it to keep it.';
      title.appendChild(soon);
    }

    const lock = document.createElement('button');
    lock.className = 'chat-item-lock';
    lock.type = 'button';
    // Filled padlock when locked, open one when not, so the state reads at a
    // glance rather than only in the tooltip.
    lock.textContent = c.locked ? '🔒' : '🔓';
    lock.title = c.locked
      ? 'Locked — this conversation is never auto-deleted. Click to unlock.'
      : 'Lock this conversation so it is never auto-deleted';
    lock.addEventListener('click', async (e) => {
      e.stopPropagation();
      await fetch(`/api/chat/${c.id}/lock`, {
        method: 'POST',
        headers: { 'content-type': 'application/json' },
        body: JSON.stringify({ locked: !c.locked }),
      });
      toast(c.locked ? 'Unlocked' : 'Locked — this one and its pictures are kept');
      refreshChatHistory();
    });

    const del = document.createElement('button');
    del.className = 'chat-item-del';
    del.type = 'button';
    del.textContent = '×';
    del.title = 'Delete this conversation';
    del.addEventListener('click', async (e) => {
      e.stopPropagation();
      // Always asks (13 Nov 2026): the owner deleted a conversation he meant to
      // lock — the two sit side by side — and a delete cannot be undone. A
      // locked one says so, since somebody deliberately kept it.
      const ask = c.locked
        ? `"${c.title}" is locked. Delete it anyway? This can't be undone.`
        : `Delete "${c.title}"? This can't be undone, and its pictures go with it.`;
      if (!confirm(ask)) return;
      await fetch(`/api/chat/${c.id}`, { method: 'DELETE' });
      if (c.id === chatId) startNewChat();
      refreshChatHistory();
    });

    if (c.pinned) {
      row.classList.add('pinned');
      title.prepend(Object.assign(document.createElement('span'), { className: 'chat-item-pin', textContent: '📌 ' }));
    }

    row.append(title, lock, del);
    row.addEventListener('click', async () => {
      await openChat(c.id);
      // Queued here, and its reply ended while another chat was open.
      if (chatId === c.id && chatShown.at(-1)?.role === 'assistant') flushChatQueue();
    });
    row.addEventListener('contextmenu', (e) => {
      e.preventDefault();
      openChatMenu(e.clientX, e.clientY, c, row, { lock, del });
    });
    list.appendChild(row);
  }

  // The policy, stated where the conversations are. Nobody should learn the
  // retention window by losing something to it.
  const policy = $('#chat-policy');
  if (policy) {
    policy.textContent =
      retentionDays > 0
        ? `Deleted after ${retentionDays} days without a reply. Lock one to keep it.`
        : 'Kept until you delete them.';
  }

  // The Search button only exists if the server can actually search. A button
  // that cannot work is worse than no button.
  const toggle = $('#chat-search');
  if (toggle) {
    const on = Boolean(searchInfo?.enabled);
    toggle.hidden = !on;
    if (!on) {
      chatSearchOn = false;
      toggle.setAttribute('aria-pressed', 'false');
    }
  }
  const where = $('#chat-info-search-where');
  if (where) {
    where.textContent = !searchInfo?.enabled
      ? 'Web search is switched off, so nothing leaves the machine at all.'
      : searchInfo.backend === 'searxng'
        ? 'Searches go through the local SearXNG instance, which proxies them — the sites you end up citing never see your machine. Everything else about a conversation stays here.'
        : 'Search terms go to DuckDuckGo directly; nothing proxies them. Everything else about a conversation — the questions, the answers, the history — stays on this machine.';
  }

  // The rules panel says the same thing at length. Filled from the server
  // rather than written into the page, so it cannot drift from config.
  const rule = $('#chat-info-retention');
  if (rule) {
    rule.textContent =
      retentionDays > 0
        ? `A conversation is deleted after ${retentionDays} days with no new message in it. ` +
          'The clock runs from the last message, not from when you started it, so one you ' +
          'keep coming back to never expires. Conversations close to the deadline show the ' +
          'days remaining in the list.'
        : 'Nothing automatic — conversations stay until you delete them.';
  }
}

/**
 * A reply whose stream dropped before `done` (13 Nov 2026: replies cut off
 * mid-sentence while the owner's PC was busy rendering, over the overlay
 * network). The server no longer stops when the connection goes — it finishes
 * and saves the reply — so this asks the chat every few seconds until the
 * reply to `text` is there, then redraws the conversation from what was saved.
 * If the server stops working on it without one (a failure, a restart), it
 * says so and offers the message back.
 */
async function recoverChatReply(id, text, { answer, body, note, input, at, waiting = null }) {
  note.textContent = waiting ?? (body.textContent
    ? 'The connection dropped — getting the rest of the reply…'
    : 'The connection dropped — waiting for the reply…');
  const shown = note.textContent;
  // `at` is where the question sits. Not simply the end of the chat: another
  // tab's next message may follow the reply before this asks again.
  const replied = (chat) => chat?.messages?.[at]?.content === text && chat.messages[at + 1]?.role === 'assistant';
  const deadline = Date.now() + 20 * 60 * 1000;
  let misses = 0;
  while (Date.now() < deadline) {
    await new Promise((r) => setTimeout(r, 3000));
    const chat = await fetch(`/api/chat/${id}`).then((r) => (r.ok ? r.json() : null)).catch(() => null);
    if (!chat) {
      // The connection may still be down; give it a minute before giving up.
      misses += 1;
      if (misses > 20) break;
      continue;
    }
    misses = 0;
    if (replied(chat)) {
      // Redrawn from the saved conversation, so tools, renders and citations
      // show exactly as they would have — unless the person moved on.
      if (note.textContent === shown) note.textContent = '';
      if (chatId === id) await openChat(id);
      return true;
    }
    if (!chat.generating) {
      answer.classList.remove('streaming');
      answer.classList.add('failed');
      body.textContent = body.textContent.trimEnd();
      note.textContent = chat.failed
        ? `The reply failed: ${chat.failed}`
        : 'The connection dropped and the reply was not saved.';
      const again = document.createElement('button');
      again.type = 'button';
      again.className = 'ghost chat-again';
      again.textContent = 'Put my message back';
      again.addEventListener('click', () => {
        input.value = text;
        input.dispatchEvent(new Event('input'));
        input.focus();
        again.remove();
      });
      note.append(' ', again);
      return false;
    }
  }
  answer.classList.remove('streaming');
  answer.classList.add('failed');
  note.textContent = 'The connection dropped and the reply could not be fetched. Reopen this chat to see if it arrived.';
  return false;
}

async function openChat(id) {
  const thread = $('#chat-thread');
  if (!thread) return;
  const chat = await fetch(`/api/chat/${id}`).then((r) => (r.ok ? r.json() : null));
  if (!chat) return;
  swapChatQueue(chatId, chat.id);
  chatId = chat.id;
  chatShown = chat.messages;
  thread.innerHTML = '';
  if (chat.compacted?.from_title) thread.appendChild(chatContinuedEl(chat.compacted.from_title));
  for (const [i, m] of chat.messages.entries()) {
    if (chat.compacted?.upto && i === chat.compacted.upto) thread.appendChild(chatCompactedEl());
    // A reopened conversation shows what it showed the first time: the search
    // line above the answer, and the citations inside it.
    if (m.searched) thread.appendChild(searchedEl(m.searched));
    const blank = m.role === 'assistant' && !m.content && !m.render && !m.edit;
    const el = chatMessageEl(m.role, blank ? EMPTY_REPLY : m.content);
    if (m.pictures) el.insertBefore(chatPicturesEl(null, m.pictures), el.querySelector('.chat-body'));
    if (m.citations?.length) applyCitations(el.querySelector('.chat-body'), m.content, m.citations);
    if (m.render?.url) {
      const saved = m.render.picture ? `/api/chat/${chat.id}/pictures/${m.render.picture}.png` : null;
      el.appendChild(chatRenderEl({ ...m.render, saved }, { model: m.tool?.model, brief: m.tool?.brief, segments: chatRenderSegments(m) }));
    }
    if (m.edit?.url) el.appendChild(chatEditEl(m.edit));
    if (m.stopped) markChatStopped(el);
    // Your messages: read once the model answered them (or is answering the
    // last one now), sent if it never did.
    const answered = chat.messages[i + 1]?.role === 'assistant' || (chat.generating && i === chat.messages.length - 1);
    addChatMeta(el, m, m.role === 'user' ? (answered ? 'read' : 'sent') : null);
    thread.appendChild(el);
  }
  if (!chat.messages.length) renderChatEmpty();
  // A reply that failed while another chat was open: the reason, here.
  if (chat.failed && !chat.generating && chat.messages.at(-1)?.role === 'user') {
    const el = chatMessageEl('assistant', `No reply: ${chat.failed}`);
    el.classList.add('failed');
    thread.appendChild(el);
  }
  paintChatQueue();
  // A conversation remembers what it was held on, so reopening one puts the
  // selector back rather than quietly continuing it on whatever was picked
  // last. A model since removed still shows: the next poll gives it a row
  // saying so, which is why the signature is cleared to force a rebuild.
  if (chat.model) {
    chatModel = chat.model;
    const sel = $('#chat-model');
    if (sel && [...sel.options].some((o) => o.value === chatModel)) sel.value = chatModel;
    chatModelSignature = '';
    paintChatModelNote();
  }
  chatScrollToEnd();
  refreshChatHistory();
  refreshChatMeter();
  // Reopened (or reloaded) while its reply is still being written: wait for
  // it here rather than show a question with no answer under it.
  const last = chat.messages.at(-1);
  if (chatSending && chatLive?.id === chat.id && last?.role === 'user') {
    // Back while this page is still receiving it: the same bubble goes on.
    thread.appendChild(chatLive.answer);
    paintChatQueue();
    chatScrollToEnd();
  } else if (chat.generating && last?.role === 'user' && !chatSending) {
    const answer = chatMessageEl('assistant', '', 'streaming');
    thread.appendChild(answer);
    chatScrollToEnd();
    const note = $('#chat-note');
    // Already being waited for: that wait draws the reply when it comes.
    if (chatAwaited.has(chat.id)) return;
    chatAwaited.add(chat.id);
    try {
      await recoverChatReply(chat.id, last.content, {
        answer, body: answer.querySelector('.chat-body'), note, input: $('#chat-input'),
        at: chat.messages.length - 1, waiting: 'Still writing the reply…',
      });
    } finally {
      chatAwaited.delete(chat.id);
    }
  }
}

// Chats whose reply this page is waiting for without receiving it.
const chatAwaited = new Set();

/**
 * The open chat again, when it was changed somewhere else: the same chat in a
 * second tab. Asked on coming back to this one. An unchanged chat is left
 * alone, so nothing jumps under the reader.
 */
export async function syncOpenChat({ force = false } = {}) {
  const id = chatId;
  if (!id || chatSending || (chatAwaited.has(id) && !force)) return;
  const chat = await fetch(`/api/chat/${id}`).then((r) => (r.ok ? r.json() : null)).catch(() => null);
  if (!chat || chatId !== id || chatSending) return;
  const last = chat.messages.at(-1);
  const shown = chatShown.at(-1);
  if (force || chat.messages.length !== chatShown.length || last?.role !== shown?.role || last?.content !== shown?.content) {
    await openChat(id);
  }
}

export function startNewChat() {
  swapChatQueue(chatId, null);
  chatId = null;
  chatShown = [];
  renderChatEmpty();
  paintChatQueue();
  const note = $('#chat-note');
  if (note) note.textContent = '';
  refreshChatHistory();
  refreshChatMeter();
  $('#chat-input')?.focus();
}

// ── pictures in chat (26 Sep 2026) ────────────────────────────
//
// Held in this page until sent, then in the server's memory only; nothing is
// saved with the conversation (server/chatpictures.mjs). Each is shrunk here
// first: a vision model reads about a megapixel anyway, and a phone photo
// would otherwise be a 10 MB request for nothing.
const CHAT_PICTURE_MAX = 4;
const CHAT_PICTURE_EDGE = 1600;
let chatPictures = [];   // [{ blob, url }] - url is an object URL, RAM only

async function shrinkPicture(file) {
  const bitmap = await createImageBitmap(file);
  const scale = Math.min(1, CHAT_PICTURE_EDGE / Math.max(bitmap.width, bitmap.height));
  const canvas = document.createElement('canvas');
  canvas.width = Math.round(bitmap.width * scale);
  canvas.height = Math.round(bitmap.height * scale);
  const ctx = canvas.getContext('2d');
  // JPEG has no transparency; white behind it rather than black.
  ctx.fillStyle = '#fff';
  ctx.fillRect(0, 0, canvas.width, canvas.height);
  ctx.drawImage(bitmap, 0, 0, canvas.width, canvas.height);
  bitmap.close?.();
  return new Promise((resolve, reject) =>
    canvas.toBlob((b) => (b ? resolve(b) : reject(new Error('could not encode'))), 'image/jpeg', 0.9));
}

export async function addChatPictures(files) {
  const note = $('#chat-note');
  for (const file of files) {
    if (chatPictures.length >= CHAT_PICTURE_MAX) {
      if (note) note.textContent = `Up to ${CHAT_PICTURE_MAX} pictures per message.`;
      break;
    }
    try {
      const blob = await shrinkPicture(file);
      chatPictures.push({ blob, url: URL.createObjectURL(blob) });
    } catch {
      if (note) note.textContent = `${file.name} could not be read as a picture.`;
    }
  }
  paintChatPictures();
}

function paintChatPictures() {
  const tray = $('#chat-pictures');
  if (!tray) return;
  tray.replaceChildren();
  tray.hidden = !chatPictures.length;
  chatPictures.forEach((p, i) => {
    const chip = document.createElement('div');
    chip.className = 'chat-picture-chip';
    const img = document.createElement('img');
    img.src = p.url;
    img.alt = `Picture ${i + 1}`;
    const remove = document.createElement('button');
    remove.type = 'button';
    remove.textContent = '×';
    remove.title = 'Remove';
    remove.addEventListener('click', () => {
      URL.revokeObjectURL(p.url);
      chatPictures.splice(i, 1);
      paintChatPictures();
    });
    chip.append(img, remove);
    tray.appendChild(chip);
  });
}

/** Thumbnails inside a message bubble: live ones this session, a note after a reload. */
function chatPicturesEl(urls, count) {
  const row = document.createElement('div');
  row.className = 'chat-msg-pictures';
  if (urls?.length) {
    for (const url of urls) {
      const img = document.createElement('img');
      img.src = url;
      img.alt = 'Picture sent with this message';
      row.appendChild(img);
    }
  } else {
    row.textContent = `${count} picture${count === 1 ? '' : 's'} sent here · not saved`;
    row.classList.add('gone');
  }
  return row;
}

export function blobToBase64(blob) {
  return new Promise((resolve, reject) => {
    const r = new FileReader();
    r.onload = () => resolve(String(r.result).split(',')[1] ?? '');
    r.onerror = () => reject(r.error);
    r.readAsDataURL(blob);
  });
}

// ── the queue, Stop and Send now (14 Nov 2026) ───────────────
//
// Typing while a reply is being written queues the message under the chat
// (removable) instead of refusing it; when the reply ends, everything queued
// goes as the next message, each on its own paragraph. Stop ends the reply
// where it is: the server keeps what was said, marked stopped. Send now =
// Stop, then the queue goes at once. Stop is its own request; a dropped
// connection never stops a reply (13 Nov 2026, recoverChatReply).
let chatQueue = [];
// A queue belongs to the chat it was typed in. Opening another chat puts it
// aside and brings it back with the chat; it used to be sent into whichever
// chat was open when the reply ended.
const chatQueues = new Map();
function swapChatQueue(from, to) {
  if (from === to) return;
  chatQueues.set(from, chatQueue);
  chatQueue = chatQueues.get(to) ?? [];
  chatQueues.delete(to);
}
// The reply being written here: its chat, and the bubble it is going into.
let chatLive = null;
// The chat the reply being written belongs to, from its `chat` event, and a
// Stop pressed before that event arrived (a brand-new chat has no id yet).
let chatReplyId = null;
let chatStopWanted = false;
// Which sendChat call is the current one (see its finally).
let chatSendSeq = 0;

/** Queued messages as one: each on its own paragraph, in the order typed. */
function joinChatQueue(items) {
  return items.map((t) => String(t).trim()).filter(Boolean).join('\n\n');
}

// ── under each message: checks, time, actions (15 Nov 2026) ─
//
// The owner's ask, after the queue went live: queued messages sit in the
// conversation like the rest (dimmed), every message carries its time and
// Copy / Retry / Edit, a right-click opens the same as a menu, and your own
// messages say where they are with checks:
//   ○  queued   waiting in this page until the reply ends
//   ○  sending  on its way to the server
//   ✓  sent     the server has it saved; the model has not started on it
//   ✓✓ read     the model has started on it (blue)
// Edit and Retry cut the chat on the server (POST /api/chat/:id/cut), so
// anything after the message goes - asked first when that is more than the
// one reply being redone.

// The open chat's messages as saved, in order. Each bubble keeps its entry
// (el.chatEntry), so an action finds its index here and the server checks
// the text matches before cutting.
let chatShown = [];

const CHAT_ICONS = {
  copy: '<svg viewBox="0 0 16 16" aria-hidden="true"><rect x="5.5" y="5.5" width="8" height="8.5" rx="1.5"/><path d="M3 10.5V3.5A1.5 1.5 0 0 1 4.5 2h6"/></svg>',
  retry: '<svg viewBox="0 0 16 16" aria-hidden="true"><path d="M13.2 8.3A5.2 5.2 0 1 1 11.6 4.3"/><path d="M12.2 1.8v3h-3"/></svg>',
  edit: '<svg viewBox="0 0 16 16" aria-hidden="true"><path d="M10.6 2.6l2.8 2.8L6 12.8H3.2V10z"/></svg>',
  send: '<svg viewBox="0 0 16 16" aria-hidden="true"><path d="M8 13V3"/><path d="M3.8 7.2L8 3l4.2 4.2"/></svg>',
  remove: '<svg viewBox="0 0 16 16" aria-hidden="true"><path d="M4 4l8 8M12 4l-8 8"/></svg>',
};
const CHAT_CHECKS = {
  queued: { marks: '○', title: 'Queued: goes when the reply ends' },
  sending: { marks: '○', title: 'Sending…' },
  sent: { marks: '✓', title: 'Sent: saved, waiting for the model' },
  read: { marks: '✓✓', title: 'Read: the model has started on it' },
  failed: { marks: '!', title: 'Not sent' },
};

/** "Just now", "12 min ago", "14:05", or "3 Nov 14:05" from an ISO time. */
export function chatWhen(at) {
  const t = new Date(at);
  if (Number.isNaN(t.getTime())) return '';
  const mins = Math.floor((Date.now() - t.getTime()) / 60000);
  if (mins < 1) return 'Just now';
  if (mins < 60) return `${mins} min ago`;
  const time = t.toLocaleTimeString([], { hour: '2-digit', minute: '2-digit' });
  return t.toDateString() === new Date().toDateString()
    ? time
    : `${t.toLocaleDateString([], { day: 'numeric', month: 'short' })} ${time}`;
}

function setChatChecks(el, state) {
  const span = el?.querySelector('.chat-checks');
  if (!span || !CHAT_CHECKS[state]) return;
  span.dataset.state = state;
  span.textContent = CHAT_CHECKS[state].marks;
  span.title = CHAT_CHECKS[state].title;
}

function chatIconButton(icon, title, onClick) {
  const b = document.createElement('button');
  b.type = 'button';
  b.className = 'chat-act';
  b.title = title;
  b.setAttribute('aria-label', title);
  b.innerHTML = CHAT_ICONS[icon];
  b.addEventListener('click', (e) => { e.stopPropagation(); onClick(); });
  return b;
}

/**
 * The row under a message. `entry` is its saved message (null while it is
 * being written or when it failed); `state` is the checks on your own.
 */
function addChatMeta(el, entry, state = null) {
  el.chatEntry = entry;
  el.querySelector('.chat-meta')?.remove();
  const meta = document.createElement('div');
  meta.className = 'chat-meta';
  if (el.classList.contains('user')) {
    const checks = document.createElement('span');
    checks.className = 'chat-checks';
    meta.appendChild(checks);
  }
  if (el.classList.contains('queued')) {
    const label = document.createElement('span');
    label.className = 'chat-time';
    label.textContent = 'Queued';
    meta.appendChild(label);
  } else if (entry?.at) {
    const when = document.createElement('span');
    when.className = 'chat-time';
    when.dataset.at = entry.at;
    when.textContent = chatWhen(entry.at);
    when.title = new Date(entry.at).toLocaleString();
    meta.appendChild(when);
  }
  const acts = document.createElement('span');
  acts.className = 'chat-acts';
  for (const item of chatMessageActions(el)) {
    if (item.icon) acts.appendChild(chatIconButton(item.icon, item.label, item.run));
  }
  meta.appendChild(acts);
  el.appendChild(meta);
  if (state) setChatChecks(el, state);
}

/** What can be done to a message: the icons under it and its right-click menu. */
function chatMessageActions(el) {
  const text = () => el.chatEntry?.content ?? el.querySelector('.chat-body')?.textContent ?? '';
  const copy = { label: 'Copy', icon: 'copy', run: () => copyText(text()) };
  const busy = chatSending ? 'Stop the reply first' : null;
  if (el.classList.contains('queued')) {
    const i = el.queueIndex;
    return [
      { label: 'Edit', icon: 'edit', run: () => editQueuedMessage(el, i) },
      { label: chatSending ? 'Send now (stops the reply)' : 'Send now', icon: 'send', run: () => sendChatQueueNow(i) },
      { label: 'Remove', icon: 'remove', run: () => { chatQueue.splice(i, 1); paintChatQueue(); } },
    ];
  }
  const i = chatShown.indexOf(el.chatEntry);
  if (i === -1) return el.classList.contains('streaming') ? [] : [copy];
  if (el.classList.contains('user')) {
    return [
      copy,
      { label: 'Retry from here', icon: 'retry', disabled: busy, run: () => retryChatFrom(i) },
      { label: 'Edit', icon: 'edit', disabled: busy, run: () => editChatMessage(el, i) },
      { label: chatSending ? 'Send again (queued)' : 'Send again', run: () => sendChat({ text: text() }) },
    ];
  }
  const asked = chatShown[i - 1]?.role === 'user';
  return asked
    ? [copy, { label: 'Retry', icon: 'retry', disabled: busy, run: () => retryChatFrom(i - 1) }]
    : [copy];
}

/** Cut the open chat at message `at` on the server. Throws with its reason. */
async function cutChatAt(at) {
  const res = await fetch(`/api/chat/${encodeURIComponent(chatId)}/cut`, {
    method: 'POST',
    headers: { 'content-type': 'application/json' },
    body: JSON.stringify({ at, content: chatShown[at]?.content ?? '' }),
  });
  if (!res.ok) {
    const err = await res.json().catch(() => ({}));
    throw new Error(err.message ?? `HTTP ${res.status}`);
  }
}

/** Ask again from your message `i`: its reply and anything after it go. */
async function retryChatFrom(i) {
  const note = $('#chat-note');
  if (chatSending) { if (note) note.textContent = 'Stop the reply first.'; return; }
  const after = chatShown.length - (i + 1);
  const extra = chatShown[i + 1]?.role === 'assistant' ? after - 1 : after;
  if (extra > 0 && !confirm(`Retry from here?\n\nThe ${extra} message${extra === 1 ? '' : 's'} after this one's reply will be removed.`)) return;
  try {
    if (after > 0) await cutChatAt(i + 1);
  } catch (err) {
    if (note) note.textContent = err.message;
    return;
  }
  await openChat(chatId);
  sendChat({ retry: true });
}

/**
 * An editor in place of a message's text. `onSave(text)` returns false to
 * keep the editor open.
 */
function editChatInPlace(el, text, { warn = '', saveLabel = 'Send', onSave }) {
  if (el.querySelector('.chat-edit')) return;
  const body = el.querySelector('.chat-body');
  const meta = el.querySelector('.chat-meta');
  body.hidden = true;
  if (meta) meta.hidden = true;
  const box = document.createElement('div');
  box.className = 'chat-edit';
  const area = document.createElement('textarea');
  area.value = text;
  area.rows = Math.min(10, Math.max(2, text.split('\n').length + 1));
  const row = document.createElement('div');
  row.className = 'chat-edit-row';
  const hint = document.createElement('span');
  hint.className = 'chat-edit-warn';
  hint.textContent = warn;
  const cancel = document.createElement('button');
  cancel.type = 'button';
  cancel.className = 'ghost';
  cancel.textContent = 'Cancel';
  const save = document.createElement('button');
  save.type = 'button';
  save.className = 'primary';
  save.textContent = saveLabel;
  row.append(hint, cancel, save);
  box.append(area, row);
  body.after(box);
  const close = () => { box.remove(); body.hidden = false; if (meta) meta.hidden = false; };
  const done = async () => {
    const v = area.value.trim();
    if (!v) return;
    save.disabled = true;
    if ((await onSave(v)) === false) { save.disabled = false; return; }
    close();
  };
  cancel.addEventListener('click', close);
  save.addEventListener('click', done);
  area.addEventListener('keydown', (e) => {
    if (e.key === 'Enter' && !e.shiftKey) { e.preventDefault(); done(); }
    else if (e.key === 'Escape') { e.preventDefault(); close(); }
  });
  area.focus();
  area.setSelectionRange(area.value.length, area.value.length);
}

/** Edit your message `i`: the chat is cut there and the new text sent. */
function editChatMessage(el, i) {
  const after = chatShown.length - (i + 1);
  const pics = chatShown[i]?.pictures;
  const warn = [
    after ? `Sending removes the ${after} message${after === 1 ? '' : 's'} after this one.` : '',
    pics ? 'Its pictures are not sent again.' : '',
  ].filter(Boolean).join(' ');
  editChatInPlace(el, chatShown[i]?.content ?? '', {
    warn,
    onSave: async (text) => {
      const note = $('#chat-note');
      if (chatSending) { if (note) note.textContent = 'Stop the reply first.'; return false; }
      try {
        await cutChatAt(i);
      } catch (err) {
        if (note) note.textContent = err.message;
        return false;
      }
      await openChat(chatId);
      sendChat({ text });
      return true;
    },
  });
}

function editQueuedMessage(el, i) {
  editChatInPlace(el, chatQueue[i] ?? '', {
    saveLabel: 'Save',
    onSave: (text) => {
      if (i < chatQueue.length) chatQueue[i] = text;
      paintChatQueue();
      return true;
    },
  });
}

/** Queued messages as bubbles at the end of the conversation. */
function paintChatQueue({ scroll = false } = {}) {
  const thread = $('#chat-thread');
  if (!thread) return;
  thread.querySelectorAll('.chat-msg.queued').forEach((e) => e.remove());
  chatQueue.forEach((text, i) => {
    const el = chatMessageEl('user', text, 'queued');
    el.queueIndex = i;
    addChatMeta(el, null, 'queued');
    thread.appendChild(el);
  });
  if (scroll && chatQueue.length) chatScrollToEnd();
}

// ── right-click menu on a message ──
export let msgMenuEl = null;

export function closeMsgMenu() {
  msgMenuEl?.remove();
  msgMenuEl = null;
}

export function openMsgMenu(e) {
  const el = e.target.closest('.chat-msg');
  if (!el || el.classList.contains('streaming') || el.querySelector('.chat-edit')) return;
  // Text selected: the browser's own menu, so Copy copies the selection.
  if (String(window.getSelection() ?? '').trim()) return;
  const items = chatMessageActions(el);
  if (!items.length) return;
  e.preventDefault();
  closeMsgMenu();
  const menu = document.createElement('div');
  menu.className = 'chat-msg-menu';
  menu.setAttribute('role', 'menu');
  for (const item of items) {
    const b = document.createElement('button');
    b.type = 'button';
    b.setAttribute('role', 'menuitem');
    b.innerHTML = item.icon ? CHAT_ICONS[item.icon] : '<svg viewBox="0 0 16 16" aria-hidden="true"></svg>';
    b.append(item.label);
    if (item.disabled) { b.disabled = true; b.title = item.disabled; }
    b.addEventListener('click', () => { closeMsgMenu(); item.run(); });
    menu.appendChild(b);
  }
  document.body.appendChild(menu);
  const r = menu.getBoundingClientRect();
  menu.style.left = `${Math.max(4, Math.min(e.clientX, innerWidth - r.width - 4))}px`;
  menu.style.top = `${Math.max(4, Math.min(e.clientY, innerHeight - r.height - 4))}px`;
  msgMenuEl = menu;
  menu.querySelector('button:not(:disabled)')?.focus();
}

/** Busy or not: Stop shows while a reply is written, and Send queues. */
function setChatSending(on) {
  chatSending = on;
  const send = $('#chat-send');
  if (send) {
    send.disabled = false;
    send.textContent = on ? 'Queue' : 'Send';
    send.title = on ? 'Queue this; it goes when the reply ends' : '';
  }
  const stop = $('#chat-stop');
  if (stop) {
    stop.hidden = !on;
    stop.disabled = false;
  }
  if (!on) {
    chatReplyId = null;
    chatStopWanted = false;
  }
  paintChatQueue();
}

export async function stopChatReply() {
  if (!chatSending) return;
  const stop = $('#chat-stop');
  if (stop) stop.disabled = true;
  const note = $('#chat-note');
  if (note) note.textContent = 'Stopping…';
  // Not known yet: sent the moment the reply's `chat` event names it.
  if (!chatReplyId) { chatStopWanted = true; return; }
  try {
    await fetch(`/api/chat/${encodeURIComponent(chatReplyId)}/stop`, { method: 'POST' });
  } catch {
    if (note) note.textContent = 'Could not reach the server to stop the reply.';
    if (stop) stop.disabled = false;
  }
}

function sendChatQueueNow(i) {
  // This one first, then the rest in order; they all go once the reply stops.
  chatQueue.unshift(...chatQueue.splice(i, 1));
  paintChatQueue();
  if (chatSending) {
    chatFlushAfter = true;
    stopChatReply();
  } else {
    flushChatQueue();
  }
}

// Set when the reply ended in a way that should send the queue: `done`,
// `stopped`, or Send now. A failed or dropped reply leaves the queue where
// it is, with its Send now buttons, rather than firing it into the failure.
let chatFlushAfter = false;

function flushChatQueue() {
  if (chatSending || !chatQueue.length) return;
  const text = joinChatQueue(chatQueue);
  chatQueue = [];
  paintChatQueue();
  sendChat({ text });
}

function markChatStopped(el) {
  el.classList.add('stopped');
  const tag = document.createElement('span');
  tag.className = 'chat-stopped-tag';
  tag.textContent = ' · stopped';
  el.querySelector('.chat-role')?.appendChild(tag);
}

export async function sendChat({ choice = null, text: given = null, retry = false } = {}) {
  const input = $('#chat-input');
  const thread = $('#chat-thread');
  const note = $('#chat-note');
  if (!input || !thread) return;
  if (chatSending) {
    // A reply is being written: what was typed (or Send again) waits in the
    // queue. A retry never queues; its buttons say to stop first.
    const typed = given ?? input.value.trim();
    if (!retry && typed) {
      chatQueue.push(typed);
      if (given == null) {
        input.value = '';
        input.style.height = 'auto';
      }
      paintChatQueue({ scroll: true });
    }
    return;
  }
  // Answered "keep chatting" earlier in this chat: not asked again until full.
  if (!choice && chatId && chatKeepGoing.has(chatId)) choice = 'keep';

  // `given` is the queue going out; the box keeps whatever is being typed.
  // A retry asks the chat's last message again; nothing new is sent.
  const retryEl = retry ? [...thread.querySelectorAll('.chat-msg.user:not(.queued)')].at(-1) : null;
  if (retry && (!chatId || chatShown.at(-1)?.role !== 'user')) return;
  const text = retry ? (chatShown.at(-1).content ?? '') : (given ?? input.value).trim();
  const sending = retry ? [] : chatPictures;
  if (!retry && !text && !sending.length) return;
  let pictures = [];
  try {
    pictures = await Promise.all(sending.map(async (p) => ({ type: 'image/jpeg', data: await blobToBase64(p.blob) })));
  } catch {
    if (note) note.textContent = 'A picture could not be read. Remove it and try again.';
    return;
  }
  // The tray empties now; the bubble below keeps the object URLs for this session.
  if (!retry) {
    chatPictures = [];
    paintChatPictures();
  }

  // Cleared immediately. A second Enter while the answer streams now queues
  // (14 Nov 2026) rather than sending the same thing twice.
  if (given == null && !retry) {
    input.value = '';
    input.style.height = 'auto';
  }
  chatFlushAfter = false;
  setChatSending(true);
  const seq = ++chatSendSeq;

  // "Continue in a new chat": the page moves to the new one now; the
  // server's `continued` event puts the line saying where it came from on top.
  if (choice === 'new') { thread.innerHTML = ''; chatShown = []; }
  if (thread.querySelector('.empty-state')) thread.innerHTML = '';
  // A retry's question is on screen already; it just gets fresh checks.
  const mine = retryEl ?? chatMessageEl('user', text);
  if (!retry) {
    if (sending.length) mine.insertBefore(chatPicturesEl(sending.map((p) => p.url)), mine.querySelector('.chat-body'));
    addChatMeta(mine, null, 'sending');
    thread.appendChild(mine);
  } else {
    setChatChecks(mine, 'sending');
  }
  const mineEntry = retry ? chatShown.at(-1) : { role: 'user', content: text, at: new Date().toISOString(), ...(sending.length ? { pictures: sending.length } : {}) };
  const answer = chatMessageEl('assistant', '', 'streaming');
  thread.appendChild(answer);
  const body = answer.querySelector('.chat-body');
  // Queued messages stay below the reply being written.
  paintChatQueue();
  chatScrollToEnd();
  // Set once the server has answered with a stream, and once it says `done`.
  // A stream that ends between the two dropped (recoverChatReply).
  let streaming = false;
  let sawDone = false;
  // Which chat this reply is for. Another one may be open by the time it
  // ends, and nothing of this reply may land in that one.
  let replyId = chatId;
  let mineAt = -1; // this question's place in it
  const here = () => chatId === replyId;
  chatLive = { id: chatId, answer };

  try {
    const res = await fetch('/api/chat', {
      method: 'POST',
      headers: { 'content-type': 'application/json' },
      body: JSON.stringify({
        id: chatId,
        ...(retry ? { retry: true } : { message: text }),
        ...(pictures.length ? { pictures } : {}),
        search: chatSearchOn,
        // Omitted rather than guessed when the status poll has not landed
        // yet, so the server applies its configured default instead of the
        // page inventing one.
        ...(chatModel ? { model: chatModel } : {}),
        ...(choice ? { context_choice: choice } : {}),
        // The Render settings picked per model, for render_picture.
        ...(chatRenderModels().length ? { render_settings: chatRenderPayload() } : {}),
      }),
    });
    if (res.status === 409) {
      // The chat is long or full (11 Nov 2026). Nothing was saved: put the
      // message back exactly as it was, ask, and send again with the answer.
      const err = await res.json().catch(() => ({}));
      if (err.error === 'busy' || err.error === 'context_high' || err.error === 'context_full') {
        answer.remove();
        if (retry) {
          setChatChecks(mine, 'sent');
        } else {
          mine.remove();
          // Queued messages go back in the box ahead of anything typed since.
          input.value = given != null && input.value.trim() ? `${text}\n\n${input.value}` : text;
          chatPictures = sending;
          paintChatPictures();
        }
        if (err.context) paintChatMeter(err.context);
        setChatSending(false);
        if (err.error === 'busy') {
          // Another tab has this chat open and asked something in it. Show
          // that, and leave the words in the box to send after it.
          toast(retry ? err.message : `${err.message} Yours is back in the box.`, 5000);
          syncOpenChat({ force: true });
          return;
        }
        const picked = await askChatContext(err.context, { full: err.error === 'context_full' });
        if (!picked) { input.focus(); return; }
        if (picked === 'keep' && chatId) chatKeepGoing.add(chatId);
        // Awaited, so this call's finally runs after the resend, not during it.
        return await sendChat({ choice: picked, retry });
      }
      throw new Error(err.message ?? 'HTTP 409');
    }
    if (!res.ok) {
      const err = await res.json().catch(() => ({}));
      throw new Error(err.message ?? `HTTP ${res.status}`);
    }

    const reader = res.body.getReader();
    streaming = true;
    const dec = new TextDecoder();
    let buf = '';
    let failed = null;
    let stoppedWith = null;
    let doneContent = null;
    let cited = [];
    const FRAME_END = String.fromCharCode(10, 10);

    for (;;) {
      const { done, value } = await reader.read();
      if (done) break;
      buf += dec.decode(value, { stream: true });
      let i;
      while ((i = buf.indexOf(FRAME_END)) !== -1) {
        const frame = buf.slice(0, i);
        buf = buf.slice(i + 2);
        const ev = /^event: (.+)$/m.exec(frame);
        const da = /^data: (.+)$/m.exec(frame);
        if (!ev || !da) continue;
        const payload = JSON.parse(da[1]);
        if (ev[1] === 'chat') {
          // The id arrives before any token, so a new conversation is
          // navigable the moment it exists rather than once it finishes.
          chatId = payload.id;
          chatReplyId = payload.id;
          replyId = payload.id;
          chatLive = { id: payload.id, answer };
          // Saved on the server: one check, and the message joins the chat.
          if (!retry) {
            chatShown.push(mineEntry);
            addChatMeta(mine, mineEntry, 'sent');
          } else {
            setChatChecks(mine, 'sent');
          }
          mineAt = chatShown.length - 1;
          refreshChatHistory();
          // Stop was pressed before this chat had an id.
          if (chatStopWanted) {
            chatStopWanted = false;
            stopChatReply();
          }
        } else if (ev[1] === 'queued') {
          note.textContent = `Waiting for the GPU — ${payload.position} ahead of you`;
        } else if (ev[1] === 'searching') {
          // Named, with the query, because "Searching…" on its own leaves
          // people wondering what it decided to look up.
          note.textContent = `Searching the web for "${payload.query}"…`;
          setChatChecks(mine, 'read');
        } else if (ev[1] === 'searched') {
          cited = payload.results ?? [];
          note.textContent = '';
          // The line goes above the answer it fed, which means inserting it
          // before the bubble that is already streaming into place.
          if (answer.isConnected) {
            thread.insertBefore(
              searchedEl({ query: payload.query, results: cited.length, detail: payload.detail }),
              answer
            );
          }
          chatScrollToEnd();
        } else if (ev[1] === 'status') {
          // render_* are the Render button's own phases, passed through.
          const RENDER = {
            rendering: `Rendering with ${payload.model}…`,
            render_starting: 'Starting ComfyUI — it sleeps when nobody renders…',
            render_freeing_llm: 'Unloading the LLM to make room on the card…',
            render_waiting: 'Queued in ComfyUI…',
            render_loading: `Loading ${payload.model}…`,
            render_saving: 'Saving the picture…',
            // edit_picture's phases, the Edit tab's own.
            editing: 'Editing the picture…',
            edit_writing: 'Looking at the picture and writing the instruction…',
            edit_starting: 'Starting ComfyUI — it sleeps when nobody renders…',
            edit_freeing_llm: 'Unloading the LLM to make room on the card…',
            edit_waiting: 'Queued in ComfyUI…',
            edit_loading: 'Loading the editor…',
            edit_saving: 'Saving the picture…',
            compacting: 'Compacting — summarising the earlier part of this chat…',
            continuing: 'Summarising this chat to start the new one…',
          };
          note.textContent = payload.state === 'model_loading' ? 'Loading the model — after a quiet spell this can take a few minutes…'
            : payload.state === 'writing_prompt' ? `Writing the ${payload.model} prompt…`
            : payload.state === 'reading_guide' ? `Reading the ${payload.model || 'prompt'} guide…`
            : RENDER[payload.state] ?? '';
          // Loading the model is not reading yet; anything after it is.
          if (payload.state !== 'model_loading') setChatChecks(mine, 'read');
        } else if (ev[1] === 'compacted') {
          if (here()) placeChatCompacted(thread, payload.upto);
        } else if (ev[1] === 'continued') {
          if (here()) thread.insertBefore(chatContinuedEl(payload.from_title, payload.ok), thread.firstChild);
        } else if (ev[1] === 'done') {
          sawDone = true;
          doneContent = payload.content ?? body.textContent;
          // The meter as it stands after this reply.
          if (payload.context && here()) paintChatMeter(payload.context);
        } else if (ev[1] === 'render_node') {
          note.textContent = `Rendering — ${payload.name}…`;
        } else if (ev[1] === 'render_progress') {
          note.textContent = `Rendering — ${payload.node ? `${payload.node}, ` : ''}step ${payload.value} of ${payload.max}`;
        } else if (ev[1] === 'render') {
          // Under the reply, which is still streaming its text into place.
          answer.appendChild(chatRenderEl(payload, { model: payload.model, brief: payload.brief, segments: payload.segments }));
          chatScrollToEnd();
        } else if (ev[1] === 'edit') {
          answer.appendChild(chatEditEl(payload));
          chatScrollToEnd();
        } else if (ev[1] === 'token') {
          body.textContent += payload.text;
          setChatChecks(mine, 'read');
          chatScrollToEnd();
        } else if (ev[1] === 'stopped') {
          stoppedWith = payload;
          if (payload.context && here()) paintChatMeter(payload.context);
        } else if (ev[1] === 'error') {
          failed = payload;
        }
      }
    }

    if (stoppedWith) {
      // Stopped by the person: what streamed stays, marked; the server saved
      // the same text. Stopped before a word: nothing to show or save.
      answer.classList.remove('streaming');
      if (stoppedWith.content) {
        body.textContent = stoppedWith.content;
        markChatStopped(answer);
        if (cited.length) applyCitations(body, body.textContent, cited);
        note.textContent = '';
        const entry = { role: 'assistant', content: stoppedWith.content, at: new Date().toISOString(), stopped: true };
        if (stoppedWith.saved && here()) chatShown.push(entry);
        addChatMeta(answer, stoppedWith.saved ? entry : null);
      } else {
        answer.remove();
        note.textContent = 'Stopped before the reply started.';
      }
      chatFlushAfter = true;
    } else if (failed) {
      answer.classList.remove('streaming');
      answer.classList.add('failed');
      // Whatever streamed is kept, with the failure named under it — the same
      // contract prompt generation has.
      body.textContent = (failed.partial || body.textContent || '').trimEnd();
      note.textContent = failed.verbatim || failed.message || 'The answer failed.';
      // With nothing streamed the reason goes in the bubble: an empty red box
      // said nothing, least of all once the next message cleared the note.
      if (!body.textContent) {
        body.textContent = `No reply: ${note.textContent}`;
        note.textContent = '';
      }
      // Nothing was saved for the reply: Copy only, and Retry on the question.
      addChatMeta(answer, null);
    } else if (!sawDone && replyId) {
      // The stream ended without `done`: the connection dropped. The server
      // finishes and saves the reply regardless; go and get it.
      if (await recoverChatReply(replyId, text, { answer, body, note, input, at: mineAt })) chatFlushAfter = true;
    } else {
      answer.classList.remove('streaming');
      note.textContent = '';
      // Once, at the end. A marker can arrive split across two chunks, and
      // rewriting mid-stream would make the text jump under the reader.
      if (cited.length) applyCitations(body, body.textContent, cited);
      const entry = { role: 'assistant', content: doneContent ?? body.textContent, at: new Date().toISOString() };
      if (!entry.content && !answer.querySelector('img')) body.textContent = EMPTY_REPLY;
      if (here()) chatShown.push(entry);
      addChatMeta(answer, entry);
      chatFlushAfter = true;
    }
  } catch (err) {
    if (streaming && !sawDone && replyId) {
      // The read itself failed mid-stream — the same dropped connection.
      if (await recoverChatReply(replyId, text, { answer, body, note, input, at: mineAt })) chatFlushAfter = true;
    } else {
      answer.classList.remove('streaming');
      answer.classList.add('failed');
      if (body.textContent) note.textContent = err.message;
      else {
        body.textContent = `No reply: ${err.message}`;
        note.textContent = '';
      }
      // Refused before it was saved (a bad model, no vision): not sent.
      if (mine.querySelector('.chat-checks')?.dataset.state === 'sending') {
        setChatChecks(mine, 'failed');
        // It has no Retry, so the words and pictures go back in the box
        // rather than be lost.
        if (!retry && here() && !input.value && !chatPictures.length) {
          input.value = text;
          chatPictures = sending;
          paintChatPictures();
        }
      }
    }
  } finally {
    // After a 409 the resend is a call of its own, which has already ended
    // and may have sent the queue; this outer call must not touch that.
    if (seq === chatSendSeq) {
      setChatSending(false);
      refreshChatHistory();
      input.focus();
      if (chatFlushAfter) {
        chatFlushAfter = false;
        flushChatQueue();
      }
    }
  }
}

// ── which model answers ──────────────────────────────────────
//
// The spec puts a model selector in Tab 5's top bar, "over whatever is
// installed, grouped by loaded vs. available". Everything here derives from
// /api/status: the installed list from the backend's own /models, what is
// resident from Ollama's /api/ps, and the sizes from /api/tags. Nothing is
// written down in the frontend, so a model pulled after this shipped appears
// without a code change — the same rule the model registry follows in Tab 1.

// The open conversation's model. Null means "whatever the server is
// configured for", which is what a fresh page shows until the first poll
// names it.
export let chatModel = null;
// The server default chatModel last took, so a change of default (the setup
// wizard's, at first) moves anyone who has not picked a model of their own.
let chatModelDefault = null;
let CHAT_MODEL_GROUPS = null;
// What the selector was last built from. Rebuilding a <select> every ten
// seconds would close it under anyone who had it open, so the options are
// only replaced when the set actually changes.
let chatModelSignature = '';

/**
 * The installed models, split by whether they are in VRAM right now.
 *
 * Three sources have to be reconciled and only one of them is guaranteed:
 * `installed` comes from the OpenAI-compatible /models surface every backend
 * has, while `resident` and `catalog` are Ollama-only. On any other backend
 * this degrades to a flat list of names with no sizes, which is correct —
 * those load one model at start and there is nothing to group.
 */
// The vision marker. An <option> cannot hold markup, so this is text - which
// is also why it carries the word and not only the glyph: an emoji alone is
// unreadable to a screen reader and ambiguous at a glance.
export const VISION_MARK = '\u{1F441} vision';

export function chatModelGroups(llm) {
  const catalog = new Map((llm?.catalog ?? []).map((e) => [e.model, e]));
  const resident = new Set((llm?.resident ?? []).map((e) => e.model));
  const names = (llm?.installed ?? []).length
    ? llm.installed
    : (llm?.catalog ?? []).map((e) => e.model);
  const rows = names.map((model) => ({
    model,
    size_bytes: catalog.get(model)?.size_bytes ?? null,
    loaded: resident.has(model),
    // null, not false, when the backend could not say - see capabilitiesFor
    // in server/llm.mjs. "Unknown" and "cannot see" are different claims and
    // only one of them earns a badge.
    vision: catalog.get(model)?.vision ?? null,
  }));
  return {
    configured: llm?.model ?? null,
    loaded: rows.filter((r) => r.loaded),
    available: rows.filter((r) => !r.loaded),
  };
}

/**
 * What the current choice costs, said before the click rather than after.
 *
 * The spec's line is "selecting an unloaded model triggers a load, with the
 * VRAM cost shown before the swap". On this box that swap is real — the 27B
 * and the 8B cannot both sit on the card — so the note names what may be
 * dropped rather than only what will be loaded.
 *
 * It deliberately does not promise an unload. Ollama holds as many models as
 * fit, so whether anything is evicted depends on sizes this page cannot add
 * up honestly. "May have to drop" is the true statement.
 */
export function chatModelNote(chosen, groups) {
  const name = chosen || groups?.configured || null;
  if (!name) return { text: '', warm: false };
  const rows = [...(groups?.loaded ?? []), ...(groups?.available ?? [])];
  const row = rows.find((r) => r.model === name);
  if (!row) {
    // A conversation started on a model that has since been removed, or a page
    // left open across a pull. Either way the next message would fail, and
    // saying so here is cheaper than finding out at send time.
    return { text: `${name} is not installed — pick another before sending.`, warm: true };
  }
  if (row.loaded) return { text: 'Loaded and answering now.', warm: false };
  const size = gb(row.size_bytes);
  const holding = (groups?.loaded ?? []).map((r) => r.model);
  return {
    text:
      `Not loaded — the first message waits for it${size ? ` (${size})` : ''}` +
      `${holding.length ? `, and the card may have to drop ${holding.join(', ')}` : ''}.`,
    warm: true,
  };
}

export function renderChatModels(llm) {
  const sel = $('#chat-model');
  if (!sel) return;
  const groups = chatModelGroups(llm);
  CHAT_MODEL_GROUPS = groups;

  // Default to what the server is configured for until someone chooses. Named
  // explicitly rather than left blank: "which model am I talking to" is the
  // question this control exists to answer, and "Default" does not answer it.
  if (!chatModel || chatModel === chatModelDefault) chatModel = groups.configured;
  chatModelDefault = groups.configured;

  const rows = [...groups.loaded, ...groups.available];
  // A model that is gone — removed, or renamed by a pull — stays in the list
  // rather than silently reverting the selection, which would look like the
  // conversation had switched models on its own.
  const missing = chatModel && !rows.some((r) => r.model === chatModel) ? chatModel : null;

  const signature = [
    groups.configured,
    missing,
    groups.loaded.map((r) => `L${r.model}`).join(','),
    groups.available.map((r) => `A${r.model}:${r.size_bytes ?? ''}`).join(','),
    // Capabilities arrive on a later poll than the names do - the first
    // /api/tags answer has no /api/show behind it yet - so the signature has
    // to include them or the badge never appears without a reload.
    [...groups.loaded, ...groups.available].map((r) => (r.vision ? 'v' : '-')).join(''),
  ].join('|');

  if (signature !== chatModelSignature) {
    chatModelSignature = signature;
    sel.replaceChildren();

    const label = (r) =>
      [readableModel(r.model), gb(r.size_bytes), r.vision ? VISION_MARK : null,
       r.model === groups.configured ? 'default' : null]
        .filter(Boolean)
        .join(' · ');

    const group = (name, list) => {
      if (!list.length) return;
      const g = document.createElement('optgroup');
      g.label = name;
      for (const r of list) {
        const opt = document.createElement('option');
        opt.value = r.model;
        opt.textContent = label(r);
        g.appendChild(opt);
      }
      sel.appendChild(g);
    };

    group('In VRAM', groups.loaded);
    group('Installed', groups.available);

    if (missing) {
      const opt = document.createElement('option');
      opt.value = missing;
      opt.textContent = `${readableModel(missing)} — not installed`;
      sel.appendChild(opt);
    }
    if (!rows.length && !missing) {
      const opt = document.createElement('option');
      opt.value = '';
      opt.textContent = 'No model available';
      sel.appendChild(opt);
      sel.disabled = true;
    } else {
      sel.disabled = false;
    }
  }

  if (chatModel) sel.value = chatModel;
  paintChatModelNote();
}

export function paintChatModelNote() {
  const note = $('#chat-model-note');
  if (!note) return;
  const { text, warm } = chatModelNote(chatModel, CHAT_MODEL_GROUPS);
  note.textContent = text;
  note.classList.toggle('warm', Boolean(warm));
}

// ── request a model ──────────────────────────────────────────
//
// Anyone can ask, only the owner decides, and the decision is enforced on
// /api/admin/requests rather than by hiding this button. Approving records
// the decision and prints the pull command — it does not start a download.

/**
 * One person's own requests, as they read them back.
 *
 * A form that never says what happened to anything is a suggestion box nobody
 * uses twice, so the answer — including a denial — is shown in the same place
 * the request was made.
 */
function myRequestRow(r) {
  const when = r.created_at ? new Date(r.created_at).toLocaleDateString() : '';
  const decided =
    r.status === 'pending'
      ? 'waiting on the owner'
      : `${r.status} by ${r.decided_by ?? 'the owner'}${
          r.decided_at ? ` on ${new Date(r.decided_at).toLocaleDateString()}` : ''
        }`;
  return `
    <div class="account-row ${r.status === 'pending' ? 'pending' : ''}">
      <div class="account-head">
        <span class="account-handle">${escHtml(r.tag)}</span>
        <span class="account-status ${escHtml(r.status)}">${escHtml(r.status)}</span>
      </div>
      <div class="account-meta">Asked ${escHtml(when)} · ${escHtml(decided)}</div>
      ${r.note ? `<div class="account-referral">${escHtml(r.note)}</div>` : ''}
    </div>`;
}

async function refreshMyRequests() {
  const host = $('#req-mine');
  if (!host) return;
  try {
    const res = await rawFetch('/api/model-requests');
    if (!res.ok) {
      host.innerHTML = `<p class="field-note">Could not load your requests (${res.status}).</p>`;
      return;
    }
    const { requests } = await res.json();
    host.innerHTML = requests.length
      ? requests.map(myRequestRow).join('')
      : '<p class="field-note">Nothing asked for yet.</p>';
  } catch (err) {
    host.innerHTML = `<p class="field-note">Could not reach the server — ${escHtml(err.message)}</p>`;
  }
}

export function initModelRequests() {
  const modal = $('#model-request-modal');
  const form = $('#model-request-form');
  if (!modal || !form) return;

  const close = () => {
    modal.hidden = true;
    $('#req-message').hidden = true;
  };

  $('#chat-request-open')?.addEventListener('click', () => {
    modal.hidden = false;
    $('#req-message').hidden = true;
    // Says what is already here, so the owner's attention is not spent on a
    // model five people already have.
    const installed = [
      ...(CHAT_MODEL_GROUPS?.loaded ?? []),
      ...(CHAT_MODEL_GROUPS?.available ?? []),
    ].map((r) => r.model);
    const note = $('#req-tag-note');
    if (note) {
      note.textContent = installed.length
        ? `The tag the backend would pull, if you know it. No spaces. Already here: ${installed.join(', ')}.`
        : 'The tag the backend would pull, if you know it. No spaces.';
    }
    refreshMyRequests();
    $('#req-tag').focus();
  });

  $('#model-request-close')?.addEventListener('click', close);
  modal.addEventListener('click', (e) => { if (e.target === modal) close(); });
  document.addEventListener('keydown', (e) => {
    if (e.key === 'Escape' && !modal.hidden) close();
  });

  form.addEventListener('submit', async (e) => {
    e.preventDefault();
    const btn = $('#req-submit');
    const out = $('#req-message');
    const show = (text, ok = false) => {
      out.hidden = false;
      out.textContent = text;
      out.classList.toggle('ok', ok);
    };
    btn.disabled = true;
    try {
      const res = await rawFetch('/api/model-requests', {
        method: 'POST',
        headers: { 'content-type': 'application/json' },
        body: JSON.stringify({
          tag: $('#req-tag').value,
          url: $('#req-url').value,
          reason: $('#req-reason').value,
        }),
      });
      const data = await res.json().catch(() => ({}));
      if (!res.ok) return show(data.message ?? `Something went wrong (${res.status}).`);
      form.reset();
      show('Sent — the owner sees it in the accounts panel.', true);
      toast('Request sent');
      refreshMyRequests();
    } catch (err) {
      show(`Could not reach the server — ${err.message}`);
    } finally {
      btn.disabled = false;
    }
  });
}

// ── render settings for chat (30 Nov 2026) ───────────────────
//
// Chat's render_picture used to draw every model at its first preset with no
// LoRAs, so Krea2 was always Turbo. Now each chat message carries the Render
// settings this page keeps per model — the same ones the Prompt tab's pop-out
// saves — and chat's own Render button opens that pop-out for any model that
// can render. One set of settings per model, whichever tab set it.

/** The models chat can render with, from the registry. */
export function chatRenderModels() {
  return CAN_RENDER ? (REGISTRY?.models ?? []).filter((m) => m.can_render) : [];
}

const CHAT_RENDER_MODEL_KEY = 'promptforge:chat-render-model';

/** Chat's Render button: shown only to someone who may render, with something to render with. */
export function paintChatRenderBtn() {
  const btn = $('#chat-render-settings');
  if (btn) btn.hidden = !chatRenderModels().length;
}

/**
 * What chat's render uses, per model: what the pop-out saved for that model
 * and its picked workflow. Models never set up are left out, and the server
 * opens those on their defaults.
 */
function chatRenderPayload() {
  const out = {};
  for (const m of chatRenderModels()) {
    const workflow = pickedWorkflow(m.key);
    const saved = readRenderPrefs(m.key, workflow);
    if (saved && typeof saved === 'object') out[m.key] = { ...saved, workflow };
  }
  return out;
}

// The Prompt tab's render state, put aside while chat's pop-out is open, and
// the models chat's pop-out was opened on this time.
let chatRenderStash = null;
const chatRenderOpened = new Set();

/** Open the Render pop-out for chat, on `key` or the model last set up here. */
async function openChatRender(key) {
  const models = chatRenderModels();
  if (!models.length) return;
  if (renderAbort && !renderModelOverride) return toast('Wait for the render on the Prompt tab to finish');
  let remembered = null;
  try { remembered = localStorage.getItem(CHAT_RENDER_MODEL_KEY); } catch { /* per tab, then */ }
  const pick = [key, renderModelOverride?.key, PREFS?.chat_prompt_model, remembered]
    .map((k) => models.find((m) => m.key === k))
    .find(Boolean) ?? models[0];
  if (!renderModelOverride) {
    chatRenderStash = { options: renderOptions, settings: renderSettings, negative: renderNegativeEdit };
  } else {
    saveRenderPrefs();
  }
  setRenderModelOverride(pick);
  chatRenderOpened.add(pick.key);
  try { localStorage.setItem(CHAT_RENDER_MODEL_KEY, pick.key); } catch { /* per tab, then */ }
  await loadRenderOptions();
  if (!renderOptions) {
    closeChatRender();
    return toast(`${pick.label} cannot render right now`);
  }
  $('#render-modal').hidden = false;
  paintRenderModal();
}

/** Back to the Prompt tab's own render state. */
function closeChatRender() {
  if (!renderModelOverride) return;
  setRenderModelOverride(null);
  // Throws away any options still on their way for chat's model.
  setRenderEpoch(renderEpoch + (1));
  setRenderOptions(chatRenderStash?.options ?? null);
  setRenderSettings(chatRenderStash?.settings ?? null);
  setRenderNegativeEdit(chatRenderStash?.negative ?? null);
  chatRenderStash = null;
  $('#render-modal').classList.remove('chat-mode');
  // Changed in chat for the model the Prompt tab is on: its copy is stale,
  // so it reads the saved settings again (the negative edit is kept).
  const stale = renderOptions && chatRenderOpened.has(renderOptions.model);
  chatRenderOpened.clear();
  if (stale) loadRenderOptions();
}

/** One line on a chat picture saying what drew it, from the settings it was drawn with. */
function chatRenderLine(render) {
  const s = render?.settings;
  if (!s) return '';
  const loras = (s.loras ?? []).map((l) => `${String(l.file).replace(/\.safetensors$/, '')} ${Number(l.strength).toFixed(2)}`);
  return [
    s.model_file ? String(s.model_file).replace(/\.safetensors$/, '') : null,
    s.steps ? `${s.steps} steps` : null,
    s.cfg !== undefined ? `CFG ${s.cfg}` : null,
    s.width && s.height ? `${s.width}×${s.height}` : null,
    loras.length ? `LoRA ${loras.join(', ')}` : null,
  ].filter(Boolean).join(' · ');
}

export function wireRender() {
  const modal = $('#render-modal');
  if (!modal) return;
  const close = () => {
    modal.hidden = true;
    saveRenderPrefs();
    closeChatRender();
    paintRender();
  };
  $('#chat-render-settings')?.addEventListener('click', () => openChatRender());
  $('#render-chat-model')?.addEventListener('change', (e) => openChatRender(e.target.value));
  $('#btn-render-settings').addEventListener('click', () => {
    if (!renderOptions) return;
    modal.hidden = false;
    paintRenderModal();
  });
  $('#render-modal-close').addEventListener('click', close);
  $('#render-done').addEventListener('click', close);
  modal.addEventListener('click', (e) => { if (e.target === modal) close(); });
  document.addEventListener('keydown', (e) => {
    if (e.key === 'Escape' && !modal.hidden) close();
  });

  const onPreset = (e) => {
    if (e.target.value === 'custom') return;
    applyPreset(Number(e.target.value));
    saveRenderPrefs();
    paintRender();
  };
  $('#render-preset').addEventListener('change', onPreset);
  $('#render-modal-preset').addEventListener('change', onPreset);
  $('#render-reset').addEventListener('click', () => {
    applyPreset(Math.max(0, matchingPreset()));
    paintRender();
  });

  // Every field writes straight into renderSettings and repaints, so the
  // summary line and "What gets sent" never disagree with the form.
  const bind = (id, key, parse = (v) => v) => {
    $(id).addEventListener('change', (e) => {
      // An emptied number box goes back to what it was: read as a number it
      // became 1 step, or CFG 0, without a word.
      if (e.target.type !== 'number' || e.target.value.trim()) renderSettings[key] = parse(e.target.value);
      paintRender();
    });
  };
  bind('#render-aspect', 'aspect');
  bind('#render-tier', 'tier', (v) => (v === 'native' ? 'native' : Number(v)));
  bind('#render-seed', 'seed', (v) => Math.max(0, Math.floor(Number(v) || 0)));
  bind('#render-seed-mode', 'seed_mode');
  bind('#render-steps', 'steps', (v) => Math.min(renderOptions.caps.max_steps, Math.max(1, Math.floor(Number(v) || 1))));
  bind('#render-cfg', 'cfg', (v) => Math.min(30, Math.max(0, Number(v) || 0)));
  bind('#render-sampler', 'sampler');
  bind('#render-scheduler', 'scheduler');
  bind('#render-text-encoder', 'text_encoder');
  bind('#render-vae', 'vae');
  $('#render-negative').addEventListener('input', (e) => {
    setRenderNegativeEdit(e.target.value);
    paintRender();
  });
  $('#render-negative-auto').addEventListener('click', () => {
    setRenderNegativeEdit(null);
    // Out of the box first: the repaint leaves a focused box alone.
    $('#render-negative').blur();
    paintRender();
  });
  $('#render-model-file').addEventListener('change', (e) => {
    applyFilePreset(e.target.value);
    saveRenderPrefs();
    paintRender();
  });

  // LoRA rows, delegated: they are rebuilt on every paint.
  const loraRow = (e) => {
    const row = e.target.closest('.render-lora');
    return row ? renderSettings.loras[Number(row.dataset.i)] : null;
  };
  $('#render-loras').addEventListener('input', (e) => {
    const l = loraRow(e);
    if (!l || e.target.dataset.k !== 'strength') return;
    // Live while dragging: only the number beside the slider, no repaint.
    l.strength = Math.round(Number(e.target.value) * 100) / 100;
    e.target.nextElementSibling.textContent = l.strength.toFixed(2);
  });
  $('#render-loras').addEventListener('change', (e) => {
    const l = loraRow(e);
    if (!l) return;
    const k = e.target.dataset.k;
    if (k === 'on') l.on = e.target.checked;
    else if (k === 'file') l.file = e.target.value;
    else if (k === 'strength') l.strength = Math.round(Number(e.target.value) * 100) / 100;
    saveRenderPrefs();
    paintRender();
  });
  $('#render-loras').addEventListener('click', (e) => {
    if (e.target.dataset.k !== 'remove') return;
    const row = e.target.closest('.render-lora');
    renderSettings.loras.splice(Number(row.dataset.i), 1);
    saveRenderPrefs();
    paintRender();
  });
  $('#btn-render-add-lora').addEventListener('click', () => {
    if (renderSettings.loras.length >= renderOptions.max_loras) return;
    // The first matching LoRA not already in the list, as a starting point.
    const used = new Set(renderSettings.loras.map((l) => l.file));
    const next = renderOptions.loras.find((l) => (renderLoraAll || l.matches) && !used.has(l.file));
    renderSettings.loras.push({ on: true, file: next?.file ?? '', strength: 1 });
    saveRenderPrefs();
    paintRender();
  });
  $('#render-lora-all').addEventListener('change', (e) => {
    setRenderLoraAll(e.target.checked);
    paintRender();
  });
  $('#btn-render-manage').addEventListener('click', openRenderModels);
  wireRenderModels();

  // ── your own workflows and presets (stage 3) ──
  $('#render-workflow').addEventListener('change', async (e) => {
    saveRenderPrefs();
    rememberWorkflow(renderOptions.model, e.target.value || null);
    await loadRenderOptions();
  });
  const readJsonFile = (input) =>
    new Promise((resolve, reject) => {
      const file = input.files?.[0];
      if (!file) return resolve(null);
      const reader = new FileReader();
      reader.onload = () => {
        try {
          resolve(JSON.parse(String(reader.result)));
        } catch {
          reject(new Error(`${file.name} is not JSON.`));
        }
      };
      reader.onerror = () => reject(new Error(`Could not read ${file.name}.`));
      reader.readAsText(file);
    });
  // Our workflow for this model, as the template to build an upload on.
  $('#btn-render-template').addEventListener('click', async () => {
    const note = $('#render-upload-note');
    if (!renderOptions?.model) return;
    try {
      const res = await fetch(`/api/render/starter?model=${encodeURIComponent(renderOptions.model)}`, { headers: USER_HEADER });
      if (!res.ok) throw new Error((await res.json().catch(() => ({}))).message ?? `HTTP ${res.status}`);
      saveBlob(await res.blob(), `promptforge-${renderOptions.model}.json`);
    } catch (err) {
      note.textContent = `Could not download it: ${err.message}`;
    }
  });
  $('#btn-render-upload').addEventListener('click', async (e) => {
    const note = $('#render-upload-note');
    const btn = e.currentTarget;
    const apiInput = $('#render-upload-api');
    if (!apiInput.files?.length) return (note.textContent = 'Pick the Export (API) file first.');
    btn.disabled = true;
    note.textContent = 'Uploading…';
    try {
      const api = await readJsonFile(apiInput);
      const ui = await readJsonFile($('#render-upload-ui'));
      const name = $('#render-upload-name').value.trim() || apiInput.files[0].name.replace(/\.json$/i, '');
      const res = await fetch('/api/render/workflows', {
        method: 'POST',
        headers: { 'content-type': 'application/json', ...USER_HEADER },
        body: JSON.stringify({ name, models: [renderOptions.model], api, ui }),
      });
      const body = await res.json().catch(() => ({}));
      if (!res.ok) throw new Error(body.message ?? `HTTP ${res.status}`);
      apiInput.value = '';
      $('#render-upload-ui').value = '';
      $('#render-upload-name').value = '';
      rememberWorkflow(renderOptions.model, body.id);
      await loadRenderOptions();
      $('#render-upload-note').textContent = body.approved
        ? `Added "${body.name}" and switched to it.`
        : `Added "${body.name}". It renders once the owner approves it.`;
    } catch (err) {
      note.textContent = err.message;
    } finally {
      btn.disabled = false;
    }
  });
  $('#btn-render-delete-workflow').addEventListener('click', async () => {
    const id = renderOptions?.workflow_id;
    if (!id) return;
    const name = renderOptions.workflow;
    const res = await fetch(`/api/render/workflows/${encodeURIComponent(id)}`, { method: 'DELETE', headers: USER_HEADER });
    if (!res.ok) return toast('Could not delete it');
    rememberWorkflow(renderOptions.model, null);
    await loadRenderOptions();
    toast(`Deleted "${name}"`);
  });
  $('#render-save-preset').addEventListener('click', async () => {
    const name = $('#render-preset-name').value.trim();
    if (!name) return toast('Give your preset a name');
    const s = renderSettings;
    const res = await fetch('/api/render/presets', {
      method: 'POST',
      headers: { 'content-type': 'application/json', ...USER_HEADER },
      body: JSON.stringify({ name, model: renderOptions.model, steps: s.steps, cfg: s.cfg, sampler: s.sampler, scheduler: s.scheduler, model_file: s.model_file }),
    });
    const body = await res.json().catch(() => ({}));
    if (!res.ok) return toast(body.message ?? 'Could not save it');
    // Into the list in place, so the select shows it without a refetch that
    // would reset what is on screen.
    renderOptions.my_presets = [...renderOptions.my_presets.filter((p) => p.name !== body.name), body];
    $('#render-preset-name').value = '';
    paintRender();
    toast(`Saved "${body.name}"`);
  });
  $('#render-delete-preset').addEventListener('click', async () => {
    const p = allPresets()[matchingPreset()];
    if (!p?.mine) return;
    const res = await fetch('/api/render/presets', {
      method: 'DELETE',
      headers: { 'content-type': 'application/json', ...USER_HEADER },
      body: JSON.stringify({ model: renderOptions.model, name: p.name }),
    });
    if (!res.ok) return toast('Could not delete it');
    renderOptions.my_presets = renderOptions.my_presets.filter((x) => x.name !== p.name);
    paintRender();
    toast(`Deleted "${p.name}"`);
  });

  // The size follows the builder's Aspect control, as the plan says
  // ("pre-filled from the Aspect control"); the pop-out can still override it.
  document.addEventListener('change', (e) => {
    if (renderSettings && e.target.matches?.('[data-bind="aspect_ratio"]')) {
      renderSettings.aspect = e.target.value;
      paintRender();
    }
  });

  $('#btn-render').addEventListener('click', () => startRender());
  $('#btn-audio-render').addEventListener('click', () => startAudioRender());
  $('#btn-audio-render-again').addEventListener('click', () => startAudioRender({ again: true }));
  $('#btn-audio-render-cancel').addEventListener('click', () => audioAbort?.abort());
  $('#btn-render-again').addEventListener('click', () => startRender({ again: true }));
  $('#btn-render-cancel').addEventListener('click', () => {
    if (renderAbort) renderAbort.abort();
    else $('#render-progress').hidden = true;
  });
  $('#btn-render-download').addEventListener('click', async () => {
    if (!lastRender) return;
    try {
      const blob = await fetch(lastRender.url).then((r) => {
        if (!r.ok) throw new Error('That picture is gone from the server.');
        return r.blob();
      });
      const a = document.createElement('a');
      a.href = URL.createObjectURL(blob);
      a.download = `${lastRender.model}-${lastRender.settings.seed}.png`;
      a.click();
      URL.revokeObjectURL(a.href);
    } catch (err) {
      toast(err.message);
    }
  });
  $('#btn-render-pin').addEventListener('click', async (e) => {
    if (!lastRender) return;
    const btn = e.currentTarget;
    btn.disabled = true;
    try {
      const res = await fetch(`/api/render/${lastRender.id}/pin`, {
        method: 'POST',
        headers: { 'content-type': 'application/json', ...USER_HEADER },
        body: JSON.stringify({ brief: $('[data-bind="brief"]')?.value ?? '' }),
      });
      const body = await res.json();
      if (!res.ok) throw new Error(body.message ?? 'Could not pin it.');
      toast(`Pinned as ${body.name}`);
    } catch (err) {
      toast(err.message);
    } finally {
      btn.disabled = false;
    }
  });
}

// Another file cannot assign to a variable it imports, so those that need to call these.
export function setChatModel(value) { return (chatModel = value); }
export function setChatSearchOn(value) { return (chatSearchOn = value); }
