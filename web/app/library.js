// The prompt library, the History panel, and system prompts people write.
import { ME, PREFS } from './account.js';
import { rebuildModelSelect, selectModel, setupFolds } from './builder.js';
import {
  $, $$, copyText, currentModel, currentType, lastResult, promptStyle, REGISTRY, setCurrentType,
  setHistory, setLastResult, setStory, toast,
} from './core.js';
import { generate, lastLayoutStep, readSessionHistory, updateActionButtons } from './generate.js';
import { isWriting } from './keep.js';
import { shownSegments } from './references.js';
import { clearRenderResult, setLastRender, showRenderResult } from './render.js';
import { IS_OWNER } from './status.js';

// ── prompt library ───────────────────────────────────────────
// Only meaningful when the server runs with accounts disabled (dev and the
// suites that predate them). With accounts on, identity comes from the
// session cookie and the server ignores this header entirely — which is the
// whole point, since anyone could set it.
export const USER_HEADER = { 'x-promptforge-user': 'owner' };

// ── History: This session and Library in one folding panel (22 Oct 2026) ──
export let historyList = 'session';
let libraryCount = null;

export function paintHistory() {
  const summary = $('#history-panel .fold-summary');
  if (!summary) return;
  const n = readSessionHistory().length;
  summary.textContent = `${n} this session · ${libraryCount ?? '…'} saved`;
}

export function setupHistory() {
  const panel = $('#history-panel');
  if (!panel) return;
  setupFolds(panel, null);
  const show = (which) => {
    historyList = which;
    for (const b of $$('#history-toggle button')) b.classList.toggle('active', b.dataset.list === which);
    $('#session-panel').hidden = which !== 'session';
    $('#library-panel').hidden = which !== 'library';
    $('#btn-library-refresh').hidden = which !== 'library';
    $('#btn-session-clear').hidden = which !== 'session' || !readSessionHistory().length;
  };
  for (const b of $$('#history-toggle button')) b.addEventListener('click', () => show(b.dataset.list));
  show('session');
  paintHistory();
}

export async function refreshLibrary() {
  const host = $('#library-list');
  if (!host) return;
  try {
    const data = await fetch('/api/library', { headers: USER_HEADER }).then((r) => r.json());
    libraryCount = data.entries?.length ?? 0;
    paintHistory();
    if (!data.entries?.length) {
      host.innerHTML =
        '<div class="empty-state"><strong>Nothing saved yet</strong>Generate a prompt and press Save.</div>';
      return;
    }
    host.innerHTML = '';
    for (const e of data.entries) {
      const row = document.createElement('div');
      row.className = 'lib-row';

      const meta = document.createElement('div');
      meta.className = 'lib-meta';
      const model = REGISTRY.models.find((m) => m.key === e.model);
      // `title` is typed by the user and stored on disk, so it comes back as
      // untrusted text. Built as nodes for the same reason as the error panel
      // and the tag list.
      const title = document.createElement('span');
      title.className = 'lib-title';
      title.textContent = e.title;
      const sub = document.createElement('span');
      sub.className = 'lib-sub';
      sub.textContent = `${model?.label ?? e.model} · ${new Date(e.created_at).toLocaleString()}`;
      meta.append(title, sub);

      const actions = document.createElement('div');
      actions.className = 'lib-actions';

      const load = document.createElement('button');
      load.className = 'ghost';
      load.textContent = 'Load';
      load.addEventListener('click', () => loadLibraryEntry(e));

      const del = document.createElement('button');
      del.className = 'ghost';
      del.textContent = 'Delete';
      del.addEventListener('click', async () => {
        if (!confirm(`Delete "${e.title}" from your Library? It cannot be brought back.`)) return;
        const r = await fetch(`/api/library/${e.id}`, { method: 'DELETE', headers: USER_HEADER });
        toast(r.ok ? 'Deleted' : 'Delete failed');
        refreshLibrary();
      });

      actions.append(load, del);
      row.append(meta, actions);
      host.appendChild(row);
    }
  } catch {
    host.innerHTML = '<div class="empty-state"><strong>Library unavailable</strong></div>';
  }
}

/**
 * A reference role's hint: its `rule`, plus a small ⓘ popout when the role
 * declares `info` (26 Sep 2026, first used by General 18+). <details> rather
 * than a hover title so it opens on a tap as well as a click.
 */
export function paintRoleHint(el, def) {
  el.textContent = def?.rule ?? '';
  if (!def?.info) return;
  const more = document.createElement('details');
  more.className = 'role-info';
  const tip = document.createElement('summary');
  tip.textContent = 'ⓘ';
  tip.title = 'What is this one for?';
  const body = document.createElement('div');
  body.className = 'role-info-body';
  body.textContent = def.info;
  more.append(tip, body);
  el.append(' ', more);
}

// ── system prompts people write themselves ───────────────────
//
// A block replaces the shipped prompt for whoever switches it on, so this
// panel has two jobs and they are different: choosing which one is active for
// the model on screen, and reading and writing the blocks themselves. The
// selector does the first; the list under it does the second.
//
// Everything is per model. An Anima prompt is not an H3 prompt, and offering
// one where the other belongs is how ten models start producing one dialect.
let SYSPROMPTS = [];
export let SYSPROMPT_DEFAULT_ID = null;   // the group default for the model on screen
export let editingBlockId = null;

/** Owner-only: make a block the default for this model, or archive/restore it. */
async function setSysPromptFlags(id, body, done) {
  const r = await fetch(`/api/system-prompts/${id}/flags`, {
    method: 'POST',
    headers: { ...USER_HEADER, 'content-type': 'application/json' },
    body: JSON.stringify(body),
  });
  const data = await r.json().catch(() => ({}));
  toast(r.ok ? done : data.message ?? 'Could not change it');
  refreshSystemPrompts();
}

export async function refreshSystemPrompts() {
  const sel = $('#sysprompt-active');
  const host = $('#sysprompt-list');
  if (!sel || !host || !currentModel) return;

  try {
    const data = await fetch('/api/system-prompts', { headers: USER_HEADER }).then((r) => r.json());
    SYSPROMPTS = data.entries ?? [];
    const me = ME?.user?.username ?? data.user;
    // A block declares every model it works for, so the same one can appear
    // under Illustrious, Pony and Anima without being written three times.
    const forModel = SYSPROMPTS.filter((b) => (b.models ?? [b.model]).includes(currentModel.key));
    // Archived ones leave everyone's list (26 Sep 2026); the owner still sees
    // them in their own section below, with Restore.
    const mine = forModel.filter((b) => !b.archived);
    const archived = forModel.filter((b) => b.archived);
    const isDefault = (b) => (b.default_for ?? []).includes(currentModel.key);
    const defaultBlock = mine.find(isDefault) ?? null;
    SYSPROMPT_DEFAULT_ID = defaultBlock?.id ?? null;
    // No preference = the group default (or Base when there is none); "base"
    // = Base on purpose. Same rule the server applies at generate time.
    const activeId = PREFS?.system_prompts?.[currentModel.key] ?? '';

    sel.innerHTML = '';
    // "Base" is the prompt this repo ships. Named rather than described,
    // because it is the thing people will refer to out loud.
    const shipped = document.createElement('option');
    shipped.value = 'base';
    shipped.textContent = 'Base';
    sel.appendChild(shipped);
    for (const b of mine) {
      const opt = document.createElement('option');
      opt.value = b.id;
      // Author included because these are shared: "Anima v2" means something
      // different depending on who wrote it.
      opt.textContent = `${b.title} — ${b.author}${isDefault(b) ? ' · default' : ''}`;
      sel.appendChild(opt);
    }
    sel.value = activeId === 'base'
      ? 'base'
      : mine.some((b) => b.id === activeId) ? activeId : (defaultBlock?.id ?? 'base');

    // The note under the selector is the warning, and it only applies when a
    // replacement is actually on.
    // Only says anything when Base is NOT what is running. On Base there is
    // nothing to warn about, and a line that is always there is furniture.
    const summary = $('#sysprompt-summary');
    summary.textContent = sel.selectedOptions[0]?.textContent ?? '';
    summary.classList.toggle('changed', sel.value !== 'base');
    const note = $('#sysprompt-note');
    if (note) {
      const active = mine.find((b) => b.id === sel.value);
      note.hidden = !active;
      if (active) {
        note.textContent =
          `Running "${active.title}" by ${active.author} instead of the base prompt. ` +
          `The base prompt for ${currentModel.label} is not loaded, and neither are ` +
          `the dialect measurements taken against it.`;
      }
    }

    host.innerHTML = '';
    if (!mine.length) {
      host.innerHTML =
        '<div class="empty-state"><strong>Nobody has written one for this model</strong>' +
        'Fill in the boxes above and press Save to replace what this app ships, for yourself.</div>';
      // No return: the owner's Archived section below still has to draw.
    }
    for (const b of mine) {
      const row = document.createElement('div');
      row.className = 'lib-row';
      const meta = document.createElement('div');
      meta.className = 'lib-meta';
      const title = document.createElement('span');
      title.className = 'lib-title';
      title.textContent = isDefault(b) ? `${b.title} · default` : b.title;
      const sub = document.createElement('span');
      sub.className = 'lib-sub';
      sub.textContent =
        `${b.author} · ${b.body.length.toLocaleString()} chars · ` +
        `${new Date(b.updated_at).toLocaleString()}`;
      meta.append(title, sub);

      const actions = document.createElement('div');
      actions.className = 'lib-actions';

      const read = document.createElement('button');
      read.className = 'ghost';
      // The author edits; everyone else reads. Both open the same modal, and
      // the modal decides — a read-only view is the honest label for what a
      // non-author gets, since Save would be refused server-side anyway.
      read.textContent = b.author === me ? 'Edit' : 'Read';
      read.addEventListener('click', () => openSysPrompt(b, b.author === me));

      const copy = document.createElement('button');
      copy.className = 'ghost';
      copy.textContent = 'Copy to mine';
      copy.addEventListener('click', async () => {
        const r = await fetch(`/api/system-prompts/${b.id}/copy`, {
          method: 'POST',
          headers: USER_HEADER,
        });
        toast(r.ok ? 'Copied — edit it as your own' : 'Copy failed');
        refreshSystemPrompts();
      });

      actions.append(read, copy);

      if (IS_OWNER) {
        const makeDefault = document.createElement('button');
        makeDefault.className = 'ghost';
        makeDefault.textContent = isDefault(b) ? 'Remove default' : 'Make default';
        makeDefault.title = `What everyone runs for ${currentModel.label} until they pick something else`;
        makeDefault.addEventListener('click', () =>
          setSysPromptFlags(b.id, { default_for: currentModel.key, default: !isDefault(b) },
            isDefault(b) ? 'No default — Base again for everyone who has not picked' : `"${b.title}" is the default now`));
        const archive = document.createElement('button');
        archive.className = 'ghost';
        archive.textContent = 'Archive';
        archive.title = 'Take it out of everyone\'s list without deleting it';
        archive.addEventListener('click', () => setSysPromptFlags(b.id, { archived: true }, `"${b.title}" archived`));
        actions.append(makeDefault, archive);
      }

      if (b.author === me || IS_OWNER) {
        const del = document.createElement('button');
        del.className = 'ghost';
        del.textContent = 'Delete';
        del.addEventListener('click', async () => {
          if (!confirm(`Delete the system prompt "${b.title}"? It goes for everyone, and cannot be brought back.`)) return;
          const r = await fetch(`/api/system-prompts/${b.id}`, {
            method: 'DELETE',
            headers: USER_HEADER,
          });
          const body = await r.json().catch(() => ({}));
          toast(r.ok ? 'Deleted' : body.message ?? 'Delete failed');
          refreshSystemPrompts();
        });
        actions.appendChild(del);
      }

      row.append(meta, actions);
      host.appendChild(row);
    }
    // The owner's view of what was archived, so nothing is lost by it.
    if (IS_OWNER && archived.length) {
      const head = document.createElement('div');
      head.className = 'panel-title';
      head.style.margin = '14px 0 6px';
      head.textContent = `Archived (${archived.length})`;
      host.appendChild(head);
      for (const b of archived) {
        const row = document.createElement('div');
        row.className = 'lib-row';
        const meta = document.createElement('div');
        meta.className = 'lib-meta';
        meta.append(
          Object.assign(document.createElement('span'), { className: 'lib-title', textContent: b.title }),
          Object.assign(document.createElement('span'), { className: 'lib-sub', textContent: `${b.author} · archived` })
        );
        const actions = document.createElement('div');
        actions.className = 'lib-actions';
        const restore = document.createElement('button');
        restore.className = 'ghost';
        restore.textContent = 'Restore';
        restore.addEventListener('click', () => setSysPromptFlags(b.id, { archived: false }, `"${b.title}" is back in the list`));
        actions.appendChild(restore);
        row.append(meta, actions);
        host.appendChild(row);
      }
    }
  } catch {
    host.innerHTML = '<div class="empty-state"><strong>System prompts unavailable</strong></div>';
  }
}

/** Open the editor. `mine` decides whether Save is offered at all. */
export function openSysPrompt(block, mine) {
  editingBlockId = block?.id ?? null;
  const modal = $('#sysprompt-modal');
  if (!modal) return;
  $('#sysprompt-modal-title').textContent = block
    ? mine ? 'Edit your system prompt' : `${block.title} — by ${block.author}`
    : 'Write a system prompt';
  $('#sysprompt-title').value = block?.title ?? '';
  $('#sysprompt-body').value = block?.body ?? '';
  $('#sysprompt-message').hidden = true;

  // Every image and video model in the registry, ticked where this block
  // already applies. A new one starts with the model you are looking at.
  const host = $('#sysprompt-models');
  host.querySelectorAll('.share-model').forEach((n) => n.remove());
  const on = new Set(block ? block.models ?? [block.model] : [currentModel?.key]);
  for (const m of REGISTRY.models) {
    const label = document.createElement('label');
    label.className = 'share-model';
    const box = document.createElement('input');
    box.type = 'checkbox';
    box.value = m.key;
    box.checked = on.has(m.key);
    const name = document.createElement('span');
    name.textContent = m.label;
    label.append(box, name);
    host.appendChild(label);
  }

  // Somebody else's block is readable, not writable. The server refuses the
  // edit either way; hiding the buttons is what makes that legible rather
  // than a surprise on save.
  const editable = !block || mine;
  $('#sysprompt-title').disabled = !editable;
  $('#sysprompt-body').disabled = !editable;
  $('#sysprompt-models').querySelectorAll('input').forEach((b) => { b.disabled = !editable; });
  $('#sysprompt-save').hidden = !editable;
  $('#sysprompt-load-shipped').hidden = !editable;
  $('#sysprompt-file-pick').hidden = !editable;

  paintSysPromptCount();
  modal.hidden = false;
  // Edit and Read sit in the list at the bottom of this same window: back to
  // the top, or the prompt just opened is out of sight.
  modal.firstElementChild.scrollTop = 0;
  modal.scrollTop = 0;
}

export function paintSysPromptCount() {
  const out = $('#sysprompt-count');
  const body = $('#sysprompt-body');
  if (out && body) out.textContent = body.value.length ? `${body.value.length.toLocaleString()} chars` : '';
}

export async function loadLibraryEntry(entry) {
  // Loading over it would hide the prompt being written, and its Stop.
  if (isWriting(entry.model)) return toast('A prompt is being written here. Wait for it, or press Stop first.', 4000);
  // Switching to the saved entry's model first, so its template and controls
  // are the ones the prompt was written against.
  if (entry.model !== currentModel?.key) {
    const model = REGISTRY.models.find((m) => m.key === entry.model);
    if (model) {
      setCurrentType(model.type);
      $$('#type-toggle button').forEach((b) => b.classList.toggle('active', b.dataset.type === currentType));
      rebuildModelSelect();
      $('#model-select').value = entry.model;
      await selectModel(entry.model);
    }
  }
  const brief = $('[data-bind="brief"]');
  if (brief) {
    brief.value = entry.brief ?? '';
    brief.dispatchEvent(new Event('input'));
  }
  const mount = $('#output-mount');
  mount.innerHTML = '';
  setHistory([]);
  setStory(null);
  setLastResult({ segments: entry.segments, model: entry.model, simple: entry.simple ?? null, sessionId: entry.sessionId ?? null });
  for (const seg of shownSegments(lastResult, currentModel, promptStyle)) {
    mount.appendChild(segmentEl(currentModel, seg));
  }
  clearRenderResult();
  // A session entry brings its picture back, while the server still has it.
  if (entry.render?.url) {
    setLastRender(entry.render);
    showRenderResult(entry.render);
  }
  updateActionButtons();
  toast(`Loaded "${entry.title}"`);
}

function isMonoSegment(model, label) {
  if (/negative/i.test(label)) return true;
  if (/positive/i.test(label)) return model.template === 'booru' || model.template === 'hybrid';
  return false;
}

export function segmentEl(model, seg) {
  // A segment whose whole body is N/A has nothing to say — SKILL.md's own
  // rule. h3 emits four of them in base mode, and as full cards they filled
  // the output panel and pushed the actual prompt off screen. Rendered as a
  // compact muted row instead, and still rendered rather than hidden: seeing
  // that Subject definitions came back N/A is how you confirm base mode
  // behaved, and a silently missing card looks like a dropped segment.
  const isEmpty = /^n\/a$/i.test((seg.body ?? '').trim());

  const wrap = document.createElement('div');
  wrap.className = `segment${seg.label === 'Refused' ? ' refused' : ''}${isEmpty ? ' empty' : ''}`;
  wrap.dataset.label = seg.label;

  const head = document.createElement('div');
  head.className = 'segment-head';
  const lab = document.createElement('span');
  lab.className = 'segment-label';
  // Never translated. A segment label is the model's OUTPUT CONTRACT — the
  // exact string after `===SEGMENT:` that registry.mjs validates against the
  // "Segments to emit" list in the model's own prompt file. It is registry
  // data in the same way a model name is, not chrome.
  //
  // Caught in a browser: with the interface in French the panel read
  // "Positive prompt / Prompt négatif / Reasoning", because only one of the
  // three happened to be in the dictionary. Half a translated contract is
  // worse than none of one — it reads as a rendering fault, and it hides
  // which field the model actually emitted.
  lab.dataset.noI18n = '';
  lab.textContent = seg.label;
  head.append(lab);

  // No copy button on an empty one. "N/A" is not something anyone needs on
  // their clipboard, and offering it implies there is content to take.
  if (!isEmpty) {
    const btn = document.createElement('button');
    btn.className = 'ghost';
    btn.textContent = 'Copy';
    // Segment copy strips the field prefix — copying "Summary" must not paste
    // the word "summary:" into the target tool.
    const fieldName = model?.segment_fields?.[seg.label];
    btn.addEventListener('click', () => copyText(stripPrefix(seg.label, wrap.dataset.body ?? '', fieldName), `${seg.label} copied`));
    head.append(btn);
  }

  const body = document.createElement('div');
  body.className = `segment-body${isMonoSegment(model, seg.label) ? ' mono' : ''}`;
  body.textContent = seg.body;
  wrap.dataset.body = seg.body;

  wrap.append(head, body);
  return wrap;
}

// A segment can have two names: the friendly UI label shown above the panel,
// and the official field name a model's prompt may write as its own prefix
// instead (declared per-model in segment_fields). Strip whichever one is
// actually present so a copy-pasted body never carries a stray label.
export function stripPrefix(label, body, fieldName) {
  const escape = (s) => s.replace(/[.*+?^${}()|[\]\\]/g, '\\$&');
  const alts = [label, fieldName].filter(Boolean).map(escape);
  const re = new RegExp(`^\\s*(?:${alts.join('|')})\\s*:\\s*`, 'i');
  return body.replace(re, '');
}

export function renderError(data) {
  const box = document.createElement('div');
  box.className = 'error-box';
  const msg = document.createElement('div');
  // textContent, not innerHTML. `message` is not always fixed server text: the
  // unknown_segment and missing_segment messages embed segment labels taken
  // from the model's own output, so a model emitting
  // `===SEGMENT: <img src=x onerror=...>===` would have injected markup here.
  // Only reachable by the person who submitted the brief, and the app is behind
  // a login on the tailnet, so this was low severity — but there is no reason
  // to render model output as HTML.
  const code = document.createElement('span');
  code.className = 'code';
  code.textContent = data.code ?? 'error';
  msg.appendChild(code);
  msg.appendChild(document.createElement('br'));
  msg.appendChild(document.createTextNode(data.message ?? 'Something went wrong.'));
  box.appendChild(msg);
  if (data.verbatim) {
    const pre = document.createElement('pre');
    pre.textContent = data.verbatim;
    box.appendChild(pre);
  }
  if (data.partial) {
    const pre = document.createElement('pre');
    pre.textContent = `Partial output kept:\n${data.partial}`;
    box.appendChild(pre);
  }
  const retry = document.createElement('button');
  retry.className = 'ghost';
  retry.textContent = 'Retry';
  retry.style.marginTop = '10px';
  retry.addEventListener('click', () => generate({ layoutStep: lastLayoutStep }));
  box.appendChild(retry);
  return box;
}
