// "Written by": which LLM writes the prompt, and the shared notes on each.
import { PREFS, rawFetch, replacePrefs } from './account.js';
import {
  addChatPictures, chatModelGroups, chatSearchOn, chatWhen, closeChatMenu, closeMsgMenu,
  initModelRequests, msgMenuEl, openMsgMenu, paintChatModelNote, refreshChatHistory,
  refreshChatMeter, renderChatEmpty, sendChat, setChatModel, setChatSearchOn, startNewChat,
  stopChatReply, syncOpenChat, VISION_MARK,
} from './chat.js';
import { $, currentModel, currentType, REGISTRY, toast, readableModel } from './core.js';
import { USER_HEADER } from './library.js';

// ── which LLM writes the prompt (Tab 1 toolbar) ──────────────
//
// The same `prompt_llm` preference the account panel offers, surfaced where
// the work happens. Not a second setting: changing it here saves immediately
// and both surfaces read the same value, because two controls over one
// preference that disagree is worse than one control in the wrong place.
//
// Distinct from the selector beside it, which chooses what the prompt is
// written FOR. This chooses what writes it. The label and the gap carry that
// difference; nothing else would.

/**
 * The note under the control, and whether the control applies at all.
 *
 * A target that declares `llm_model` in the registry pins its own LLM on
 * measured grounds — h3 fails its base-mode discipline eight times in ten on
 * the 8B — so a personal preference must not quietly override it. Disabled and
 * said out loud, rather than silently ignored, which is the same rule the
 * account panel follows.
 */
export function promptLlmState(modelEntry, chosen, configured) {
  if (modelEntry?.llm_model) {
    return {
      value: modelEntry.llm_model,
      disabled: true,
      note: `${modelEntry.label} always uses ${readableModel(modelEntry.llm_model)} — set in the registry, and measured.`,
    };
  }
  // A soft default (h3): the selector is unlocked and seeded with the default,
  // with a note that says picking something else is allowed but measured to be
  // worse. Only shown until the user makes their own choice.
  if (!chosen && modelEntry?.default_llm_model) {
    return {
      value: modelEntry.default_llm_model,
      disabled: false,
      note: `${modelEntry.label} defaults to ${readableModel(modelEntry.default_llm_model)} — measured. Other models may not hold its format; pick at your own risk.`,
    };
  }
  return {
    value: chosen ?? '',
    disabled: false,
    // Silent when the choice is simply in effect. A note restating the
    // dropdown back at the reader is noise on every single render.
    note: '',
  };
}

let promptLlmSignature = '';
// The last llm block from the status poll. Held because switching target model
// has to repaint this control immediately — h3 pins its own LLM and the
// control must disable the moment you land on it, not up to ten seconds later
// when the next poll happens to arrive.
let LAST_LLM_STATUS = null;

export function renderPromptLlm(llm = LAST_LLM_STATUS) {
  if (llm) LAST_LLM_STATUS = llm;
  const sel = $('#prompt-llm-select');
  const note = $('#prompt-llm-note');
  if (!sel) return;

  const groups = chatModelGroups(llm);
  const rows = [...groups.loaded, ...groups.available];
  const chosen = PREFS?.prompt_llm ?? '';
  // A saved choice for a model since removed stays visible rather than
  // silently reverting to the default, or the setting looks like it never
  // saved. Same rule as the account panel.
  const missing = chosen && !rows.some((r) => r.model === chosen) ? chosen : null;

  const signature = [groups.configured, missing, rows.map((r) => r.model).join(','),
                     rows.map((r) => (r.vision ? 'v' : '-')).join('')].join('|');
  if (signature !== promptLlmSignature) {
    promptLlmSignature = signature;
    sel.replaceChildren();

    // Empty value means "no opinion" and is what the preference stores by
    // default — one place decides what the default is, and it is the server.
    //
    // It carries the same badges as every other row. The configured model is
    // collapsed into THIS entry and skipped by the loop below, so anything
    // said only down there is said about every model except the one most
    // people are actually using — reported 8 Sep 2026 as "all but unsloth has
    // an eye", on the day the eyes came back and unsloth was the default.
    const asDefault = document.createElement('option');
    asDefault.value = '';
    // The badge only, not `in VRAM`. Whether a model can see is fixed for the
    // life of the process and is already in the signature above; whether it is
    // resident changes on every swap and is not, so putting it here would show
    // a value that only refreshes when something else happens to change.
    const configuredRow = rows.find((r) => r.model === groups.configured);
    asDefault.textContent = groups.configured
      ? [`Default — ${readableModel(groups.configured)}`, configuredRow?.vision ? VISION_MARK : null]
          .filter(Boolean)
          .join(' · ')
      : 'Default';
    sel.appendChild(asDefault);

    for (const r of rows) {
      if (r.model === groups.configured) continue;   // already the default entry
      const opt = document.createElement('option');
      opt.value = r.model;
      opt.textContent = [readableModel(r.model), r.loaded ? 'in VRAM' : null, r.vision ? VISION_MARK : null]
        .filter(Boolean)
        .join(' · ');
      sel.appendChild(opt);
    }
    if (missing) {
      const opt = document.createElement('option');
      opt.value = missing;
      opt.textContent = `${readableModel(missing)} — not installed`;
      sel.appendChild(opt);
    }
  }

  const state = promptLlmState(currentModel, chosen, groups.configured);
  // A pinned model may not be in the list at all — it is a registry value, not
  // necessarily something this backend has pulled — so give it a row rather
  // than letting the select fall back to its first option and lie.
  // The configured model is the Default entry, whose value is ''. A target
  // that defaults to that same model used to leave the control blank.
  if (!state.disabled && state.value === groups.configured) state.value = '';
  if (![...sel.options].some((o) => o.value === state.value)) {
    const opt = document.createElement('option');
    opt.value = state.value;
    opt.textContent = readableModel(state.value);
    sel.appendChild(opt);
    promptLlmSignature = '';   // rebuild on the next poll, once the target changes
  }
  sel.value = state.value;
  sel.disabled = state.disabled;
  sel.title = state.value || groups.configured || '';
  if (note) note.textContent = state.note;
}

export function initPromptLlm() {
  const sel = $('#prompt-llm-select');
  if (!sel) return;
  sel.addEventListener('change', async () => {
    const wanted = sel.value;
    try {
      const res = await rawFetch('/api/account', {
        method: 'POST',
        headers: { 'content-type': 'application/json' },
        // Preferences merge server-side, so sending this one alone cannot
        // clear the others.
        body: JSON.stringify({ preferences: { prompt_llm: wanted } }),
      });
      const data = await res.json().catch(() => ({}));
      if (!res.ok) {
        toast(data.message ?? 'Could not save that choice');
        renderPromptLlm();
        return;
      }
      replacePrefs(data.preferences ?? PREFS);
      // The server drops a model it cannot see rather than storing something
      // that would fail at generate time. Say so rather than leaving the
      // dropdown showing a choice that did not take.
      if ((PREFS.prompt_llm ?? '') !== wanted) {
        sel.value = PREFS.prompt_llm ?? '';
        toast('That model is not installed — left unchanged');
        return;
      }
      toast(wanted ? `Prompts written by ${readableModel(wanted)}` : 'Prompts written by the default model');
      // The note beside it changes with the choice, now and not on the next poll.
      renderPromptLlm();
    } catch (err) {
      toast(`Could not reach the server — ${err.message}`);
      renderPromptLlm();
    }
  });
}

/**
 * The Prompt tool toggle, from the account's preferences (13 Nov 2026).
 * On unless switched off, which is what chat did before the toggle existed.
 */
export function paintPromptTool() {
  const btn = $('#chat-prompt-tool');
  if (!btn) return;
  const on = PREFS?.chat_prompt_tool !== false;
  btn.setAttribute('aria-pressed', String(on));
  btn.title = on
    ? 'Chat hands new prompts to each model\'s own prompt writer. Click to turn off.'
    : 'Prompt tool is off: chat writes and edits prompts itself. Click to turn on.';
}

/**
 * The settings panel. Detail and creativity at the top, for every model;
 * below, the Image / Video switch and each model's format. Built from the
 * registry, so a model added to config/models.yaml appears here with no code
 * change.
 */
let promptSettingsType = null;
function paintPromptSettings() {
  // Opens on whichever kind the builder is showing, then stays where it is put.
  if (!promptSettingsType) promptSettingsType = typeof currentType === 'string' ? currentType : 'image';
  const box = $('#chat-prompt-models');
  if (!box) return;
  box.innerHTML = '';
  const formats = PREFS?.chat_prompt_formats ?? {};
  const select = (dataset, label, options, value) => {
    const sel = document.createElement('select');
    Object.assign(sel.dataset, dataset);
    sel.setAttribute('aria-label', label);
    for (const [v, text] of options) sel.append(new Option(text, v));
    sel.value = value;
    return sel;
  };

  // Every model: detail and creativity.
  const levels = [['', 'Auto']];
  for (let n = 1; n <= 10; n += 1) levels.push([String(n), String(n)]);
  const presets = Object.keys(REGISTRY?.defaults?.creativity_presets ?? {});
  const all = document.createElement('div');
  all.className = 'chat-prompt-all';
  const field = (title, sel) => {
    const label = document.createElement('label');
    const span = document.createElement('span');
    span.textContent = title;
    label.append(span, sel);
    return label;
  };
  all.append(field('Detail', select({ kind: 'detail' }, 'Detail, all models', levels,
    Number.isInteger(PREFS?.chat_prompt_detail) ? String(PREFS.chat_prompt_detail) : '')));
  if (presets.length) {
    const words = presets.map((p) => [p, p.charAt(0).toUpperCase() + p.slice(1)]);
    all.append(field('Creativity', select({ kind: 'creativity' }, 'Creativity, all models',
      [['', 'Auto'], ...words], presets.includes(PREFS?.chat_prompt_creativity) ? PREFS.chat_prompt_creativity : '')));
  }
  box.append(all);

  // Per model: format, image or video models at a time.
  const types = [['image', 'Image Models'], ['video', 'Video Models']]
    .filter(([type]) => (REGISTRY?.models ?? []).some((m) => m.type === type));
  if (!types.some(([type]) => type === promptSettingsType)) promptSettingsType = types[0]?.[0] ?? 'image';
  const toggle = document.createElement('div');
  toggle.className = 'seg-toggle chat-prompt-types';
  for (const [type, title] of types) {
    const btn = document.createElement('button');
    btn.type = 'button';
    btn.dataset.promptType = type;
    btn.textContent = title;
    btn.classList.toggle('active', type === promptSettingsType);
    btn.setAttribute('aria-pressed', String(type === promptSettingsType));
    toggle.append(btn);
  }
  box.append(toggle);
  const section = document.createElement('section');
  section.className = 'chat-prompt-group';
  const head = document.createElement('div');
  head.className = 'chat-prompt-grid chat-prompt-head';
  for (const text of ['Model', 'Format']) {
    const cell = document.createElement('span');
    cell.textContent = text;
    head.append(cell);
  }
  section.append(head);
  // A model forced for every prompt chat writes: one radio group across both
  // lists. Auto leaves it to chat: the model the person names, or it asks.
  const picked = PREFS?.chat_prompt_model ?? '';
  const radio = (value, text, cls) => {
    const label = document.createElement('label');
    label.className = cls;
    const input = document.createElement('input');
    input.type = 'radio';
    input.name = 'chat-prompt-model';
    input.value = value;
    input.dataset.kind = 'model';
    input.checked = value === picked;
    const span = document.createElement('span');
    span.textContent = text;
    label.append(input, span);
    return label;
  };
  const hint = document.createElement('p');
  hint.className = 'field-note chat-prompt-hint';
  hint.textContent = 'Chat writing for the wrong model? Pick one below and every prompt goes to it. ' +
    'Leave it on Auto to choose in chat.';
  section.insertBefore(hint, head);
  section.insertBefore(radio('', 'Auto — the model you name in chat', 'chat-prompt-name chat-prompt-ask'), head);
  for (const m of (REGISTRY?.models ?? []).filter((x) => x.type === promptSettingsType)) {
    const row = document.createElement('div');
    row.className = 'chat-prompt-grid';
    row.append(radio(m.key, m.name, 'chat-prompt-name'));
    // chat_modes (config/models.yaml) narrows what chat may write, e.g. LTX
    // is Paragraph only here; the tab keeps every mode.
    const own = (m.chat_modes ?? []).filter((x) => (m.modes ?? []).includes(x));
    const modes = (own.length ? own : (m.modes ?? [])).filter((x) => x !== 'Auto detect');
    if (modes.length > 1) {
      row.append(select({ kind: 'format', model: m.key }, `${m.name} format`,
        [['', 'Auto'], ...modes.map((x) => [x, x])], modes.includes(formats[m.key]) ? formats[m.key] : ''));
    } else {
      // One format only: nothing to choose, and saying so beats an empty cell.
      const one = document.createElement('span');
      one.className = 'chat-prompt-only';
      one.textContent = modes[0] ?? m.format_label ?? '—';
      row.append(one);
    }
    section.append(row);
  }
  box.append(section);
}

/** Save chat's prompt settings to the account; the panel and toggle repaint. */
async function savePromptPrefs(patch) {
  const before = PREFS;
  replacePrefs({ ...(PREFS ?? {}), ...patch });
  paintPromptTool();
  try {
    const res = await rawFetch('/api/account', {
      method: 'POST',
      headers: { 'content-type': 'application/json' },
      body: JSON.stringify({ preferences: patch }),
    });
    if (!res.ok) throw new Error(`the server answered ${res.status}`);
    const data = await res.json().catch(() => ({}));
    if (data.preferences) replacePrefs(data.preferences);
  } catch (err) {
    // Unlike a remembered tab, this changes what the next message does, so a
    // failed save is said and the control goes back to what is in force.
    replacePrefs(before);
    toast(`Could not save the prompt settings — ${err.message}`);
  }
  paintPromptTool();
  if (!$('#chat-prompt-settings')?.hidden) paintPromptSettings();
}

export function initChat() {
  const input = $('#chat-input');
  const form = $('#chat-compose');
  if (!input || !form) return;

  // Grows with the text, capped in CSS. Reset to auto first, or a deletion
  // never shrinks it back.
  input.addEventListener('input', () => {
    input.style.height = 'auto';
    input.style.height = `${Math.min(input.scrollHeight, 200)}px`;
  });

  $('#chat-stop')?.addEventListener('click', () => stopChatReply());

  // Right-click (a long press on a phone) on a message: its actions.
  $('#chat-thread')?.addEventListener('contextmenu', openMsgMenu);
  document.addEventListener('pointerdown', (e) => {
    if (msgMenuEl && !msgMenuEl.contains(e.target)) closeMsgMenu();
  });
  document.addEventListener('keydown', (e) => {
    if (e.key === 'Escape' && msgMenuEl) closeMsgMenu();
  });
  $('#chat-thread')?.addEventListener('scroll', closeMsgMenu, { passive: true });
  window.addEventListener('resize', closeMsgMenu);
  window.addEventListener('blur', closeMsgMenu);
  // "Just now" becomes "3 min ago" without a reload.
  setInterval(() => {
    for (const t of document.querySelectorAll('#chat-thread .chat-time[data-at]')) {
      t.textContent = chatWhen(t.dataset.at);
    }
  }, 30000);

  // Enter sends, Shift+Enter is a newline. The placeholder says so, because
  // guessing wrong costs a half-written message.
  input.addEventListener('keydown', (e) => {
    if (e.key === 'Enter' && !e.shiftKey) {
      e.preventDefault();
      sendChat();
    }
  });

  form.addEventListener('submit', (e) => {
    e.preventDefault();
    sendChat();
  });

  $('#chat-new')?.addEventListener('click', startNewChat);
  // The same chat may have gone on in another tab.
  document.addEventListener('visibilitychange', () => { if (!document.hidden) syncOpenChat(); });
  window.addEventListener('focus', () => syncOpenChat());

  // The choice is sticky across conversations on purpose: someone who has
  // switched to an uncensored model for a reason should not be put back on the
  // default by pressing New chat.
  $('#chat-model')?.addEventListener('change', (e) => {
    setChatModel(e.target.value || null);
    paintChatModelNote();
    // Another model can hold a different amount.
    refreshChatMeter();
    input.focus();
  });
  refreshChatMeter();

  initModelRequests();

  // The sidebar's right-click menu closes on any click elsewhere, Escape,
  // or the window losing focus or changing size.
  document.addEventListener('click', closeChatMenu);
  document.addEventListener('keydown', (e) => { if (e.key === 'Escape') closeChatMenu(); });
  window.addEventListener('blur', closeChatMenu);
  window.addEventListener('resize', closeChatMenu);

  // Pictures for the next message: the button, a paste into the box, or a
  // drop anywhere on the chat.
  const pictureFile = $('#chat-picture-file');
  $('#chat-picture')?.addEventListener('click', () => pictureFile?.click());
  pictureFile?.addEventListener('change', () => {
    addChatPictures([...pictureFile.files]);
    pictureFile.value = '';
  });
  input.addEventListener('paste', (e) => {
    const files = [...(e.clipboardData?.files ?? [])].filter((f) => f.type.startsWith('image/'));
    if (!files.length) return;
    e.preventDefault();
    addChatPictures(files);
  });

  // A file from the desktop arrives as a file. A picture dragged out of a web
  // page, or out of this chat, often arrives only as its address, so that is
  // fetched - which works for this app's own pictures and for sites that
  // allow it, and says so when a site does not.
  const chatMain = $('.chat-main');
  const carriesPicture = (dt) => [...(dt?.types ?? [])].some((t) => t === 'Files' || t === 'text/uri-list');
  let dragDepth = 0;
  chatMain?.addEventListener('dragenter', (e) => {
    if (!carriesPicture(e.dataTransfer)) return;
    e.preventDefault();
    dragDepth += 1;
    chatMain.classList.add('dragover');
  });
  chatMain?.addEventListener('dragover', (e) => {
    if (!carriesPicture(e.dataTransfer)) return;
    e.preventDefault();
    e.dataTransfer.dropEffect = 'copy';
  });
  chatMain?.addEventListener('dragleave', () => {
    dragDepth = Math.max(0, dragDepth - 1);
    if (!dragDepth) chatMain.classList.remove('dragover');
  });
  chatMain?.addEventListener('drop', async (e) => {
    if (!carriesPicture(e.dataTransfer)) return;
    e.preventDefault();
    dragDepth = 0;
    chatMain.classList.remove('dragover');
    const files = [...(e.dataTransfer.files ?? [])].filter((f) => f.type.startsWith('image/'));
    if (files.length) return addChatPictures(files);
    const url = (e.dataTransfer.getData('text/uri-list') || '').split(/\r?\n/).find((l) => l && !l.startsWith('#'));
    if (!url) return;
    const note = $('#chat-note');
    try {
      const res = await fetch(url);
      const blob = await res.blob();
      if (!res.ok || !blob.type.startsWith('image/')) throw new Error('not a picture');
      await addChatPictures([new File([blob], 'dropped', { type: blob.type })]);
    } catch {
      if (note) note.textContent = 'That site does not let pictures be taken from it — save it first, then drop the file.';
    }
  });

  // Search on or off for the next message, and it stays where you put it.
  $('#chat-search')?.addEventListener('click', (e) => {
    setChatSearchOn(!chatSearchOn);
    e.currentTarget.setAttribute('aria-pressed', String(chatSearchOn));
    e.currentTarget.title = chatSearchOn
      ? 'Web search is on — messages are searched before they are answered. Click to turn off.'
      : 'Search the web before answering';
    input.focus();
  });

  // The prompt tool and its settings (13 Nov 2026). Saved to the account, so
  // they hold across browsers; the server reads them on every message.
  $('#chat-prompt-tool')?.addEventListener('click', () => {
    savePromptPrefs({ chat_prompt_tool: PREFS?.chat_prompt_tool === false });
    input.focus();
  });
  const settingsBtn = $('#chat-prompt-settings-btn');
  const settings = $('#chat-prompt-settings');
  const closeSettings = () => {
    if (!settings || settings.hidden) return;
    settings.hidden = true;
    settingsBtn?.setAttribute('aria-expanded', 'false');
  };
  settingsBtn?.addEventListener('click', (e) => {
    e.stopPropagation();
    if (!settings) return;
    if (!settings.hidden) return closeSettings();
    paintPromptSettings();
    settings.hidden = false;
    settingsBtn.setAttribute('aria-expanded', 'true');
    $('#chat-prompt-models .seg-toggle button.active')?.focus();
  });
  document.addEventListener('click', (e) => {
    // A click that repainted the panel (the Image / Video switch) leaves its
    // target detached, which is not a click outside.
    if (!e.target.isConnected) return;
    if (settings && !settings.contains(e.target) && e.target !== settingsBtn) closeSettings();
  });
  document.addEventListener('keydown', (e) => {
    if (e.key === 'Escape' && settings && !settings.hidden) {
      closeSettings();
      settingsBtn?.focus();
    }
  });
  settings?.addEventListener('change', (e) => {
    const sel = e.target.closest('select, input[type="radio"]');
    if (!sel) return;
    if (sel.dataset.kind === 'model') {
      savePromptPrefs({ chat_prompt_model: sel.value || null });
    } else if (sel.dataset.kind === 'detail') {
      savePromptPrefs({ chat_prompt_detail: sel.value ? Number(sel.value) : null });
    } else if (sel.dataset.kind === 'creativity') {
      savePromptPrefs({ chat_prompt_creativity: sel.value || null });
    } else if (sel.dataset.kind === 'format' && sel.dataset.model) {
      savePromptPrefs({ chat_prompt_formats: { [sel.dataset.model]: sel.value || null } });
    }
  });
  // Image or video models, one at a time, like the builder's own switch.
  settings?.addEventListener('click', (e) => {
    const btn = e.target.closest('button[data-prompt-type]');
    if (!btn) return;
    promptSettingsType = btn.dataset.promptType;
    paintPromptSettings();
  });
  paintPromptTool();

  // The rules. Same modal pattern as the account and accounts panels, so it
  // closes the same three ways people already know.
  const info = $('#chat-info-modal');
  $('#chat-info')?.addEventListener('click', () => {
    if (info) info.hidden = false;
  });
  $('#chat-info-close')?.addEventListener('click', () => {
    if (info) info.hidden = true;
  });
  info?.addEventListener('click', (e) => {
    // Clicking the dimmed area outside the card closes it; clicking inside
    // does not, or selecting text would dismiss it.
    if (e.target === info) info.hidden = true;
  });
  document.addEventListener('keydown', (e) => {
    if (e.key === 'Escape' && info && !info.hidden) info.hidden = true;
  });

  renderChatEmpty();
  refreshChatHistory();
}

// ── shared notes on the installed LLMs ───────────────────────
//
// A board, one section per installed model, so the five of them can tell each
// other what a model turned out to be good at. Asked for on 25 Aug 2026
// alongside the vision badge, and it sits next to it for a reason: which
// model to reach for is partly a capability question the box can answer, and
// partly a taste question only the people using it can.
//
// Sections come from the installed list, not from the notes file, so a model
// nobody has written about still offers a box to write in - and a note about
// a model since removed stops being listed without being deleted.
let LLM_NOTES = {};

async function refreshLlmNotes() {
  try {
    const data = await fetch('/api/llm-notes', { headers: USER_HEADER }).then((r) => r.json());
    LLM_NOTES = data.notes ?? {};
  } catch {
    LLM_NOTES = {};
  }
  renderLlmNotes();
}

function renderLlmNotes() {
  const host = $('#llm-notes-list');
  if (!host) return;

  const groups = chatModelGroups(LAST_LLM_STATUS);
  const rows = [...(groups.loaded ?? []), ...(groups.available ?? [])];

  if (!rows.length) {
    host.innerHTML =
      '<div class="empty-state"><strong>No models to write about</strong>' +
      'This backend does not list what it has installed.</div>';
    return;
  }

  host.replaceChildren();
  for (const row of rows) {
    const section = document.createElement('div');
    section.className = 'notes-model';

    const head = document.createElement('div');
    head.className = 'notes-model-head';
    const name = document.createElement('span');
    name.className = 'notes-model-name';
    name.textContent = readableModel(row.model);
    name.title = row.model;
    head.appendChild(name);
    // The same capability the selector badges, repeated here because this is
    // where someone decides which model to use.
    if (row.vision) {
      const badge = document.createElement('span');
      badge.className = 'notes-vision';
      badge.textContent = VISION_MARK;
      head.appendChild(badge);
    }
    section.appendChild(head);

    const list = document.createElement('div');
    list.className = 'notes-entries';
    const entries = LLM_NOTES[row.model] ?? [];
    if (!entries.length) {
      const none = document.createElement('p');
      none.className = 'notes-empty';
      none.textContent = 'No notes yet.';
      list.appendChild(none);
    }
    for (const e of entries) {
      const item = document.createElement('div');
      item.className = 'notes-entry';

      // Author and text are typed by people and round-trip through disk, so
      // both are text nodes - same rule as the library titles and the tag
      // list.
      const body = document.createElement('p');
      body.className = 'notes-text';
      body.textContent = e.text;

      const meta = document.createElement('span');
      meta.className = 'notes-meta';
      meta.textContent = `${e.author} · ${new Date(e.at).toLocaleDateString()}${e.edited_at ? ' · edited' : ''}`;

      // Edit in place, 11 Sep 2026 (a user). Offered on every note, like
      // Delete: the server decides whose it is and a 403 says so.
      const edit = document.createElement('button');
      edit.className = 'ghost notes-del';
      edit.textContent = 'Edit';
      edit.addEventListener('click', () => {
        const box = document.createElement('textarea');
        box.className = 'notes-edit';
        box.maxLength = 600;
        box.rows = 3;
        box.value = e.text;
        const cancel = document.createElement('button');
        cancel.className = 'ghost';
        cancel.textContent = 'Cancel';
        const save = document.createElement('button');
        save.className = 'ghost';
        save.textContent = 'Save';
        const bar = document.createElement('div');
        bar.className = 'notes-foot notes-edit-bar';
        bar.append(cancel, save);

        cancel.addEventListener('click', () => renderLlmNotes());
        const commit = async () => {
          const text = box.value.trim();
          if (!text) { toast('A note cannot be empty. Use Delete to remove it.'); return; }
          if (text === e.text) { renderLlmNotes(); return; }
          save.disabled = true;
          const r = await fetch(
            `/api/llm-notes/${encodeURIComponent(e.id)}?model=${encodeURIComponent(row.model)}`,
            {
              method: 'PATCH',
              headers: { 'content-type': 'application/json', ...USER_HEADER },
              body: JSON.stringify({ text }),
            }
          );
          if (r.ok) { await refreshLlmNotes(); return; }
          const err = await r.json().catch(() => ({}));
          toast(err.message ?? 'Could not save that note');
          save.disabled = false;
        };
        save.addEventListener('click', commit);
        box.addEventListener('keydown', (ev) => {
          if (ev.key === 'Enter' && (ev.ctrlKey || ev.metaKey)) commit();
          if (ev.key === 'Escape') { ev.stopPropagation(); renderLlmNotes(); }
        });

        item.replaceChildren(box, bar);
        box.focus();
      });

      const del = document.createElement('button');
      del.className = 'ghost notes-del';
      del.textContent = 'Delete';
      del.addEventListener('click', async () => {
        del.disabled = true;
        const r = await fetch(
          `/api/llm-notes/${encodeURIComponent(e.id)}?model=${encodeURIComponent(row.model)}`,
          { method: 'DELETE', headers: USER_HEADER }
        );
        if (r.ok) { await refreshLlmNotes(); return; }
        // 403 is the interesting one: the server, not this panel, decides
        // whose note this is.
        const err = await r.json().catch(() => ({}));
        toast(err.message ?? 'Could not delete that note');
        del.disabled = false;
      });

      const foot = document.createElement('div');
      foot.className = 'notes-foot';
      const actions = document.createElement('span');
      actions.className = 'notes-actions';
      actions.append(edit, del);
      foot.append(meta, actions);
      item.append(body, foot);
      list.appendChild(item);
    }
    section.appendChild(list);

    const form = document.createElement('div');
    form.className = 'notes-add';
    const input = document.createElement('input');
    input.type = 'text';
    input.placeholder = `What is ${row.model} good at?`;
    input.maxLength = 600;
    const add = document.createElement('button');
    add.className = 'ghost';
    add.textContent = 'Add';

    const submit = async () => {
      const text = input.value.trim();
      if (!text) return;
      add.disabled = true;
      try {
        const r = await fetch('/api/llm-notes', {
          method: 'POST',
          headers: { 'content-type': 'application/json', ...USER_HEADER },
          body: JSON.stringify({ model: row.model, text }),
        });
        if (!r.ok) {
          const err = await r.json().catch(() => ({}));
          toast(err.message ?? 'Could not save that note');
          return;
        }
        input.value = '';
        await refreshLlmNotes();
      } finally {
        add.disabled = false;
      }
    };
    add.addEventListener('click', submit);
    input.addEventListener('keydown', (e) => { if (e.key === 'Enter') submit(); });

    form.append(input, add);
    section.appendChild(form);
    host.appendChild(section);
  }
}

export function wireLlmNotes() {
  const modal = $('#llm-notes-modal');
  if (!modal) return;
  const open = () => { modal.hidden = false; refreshLlmNotes(); };
  const close = () => { modal.hidden = true; };
  $('#btn-llm-notes-1')?.addEventListener('click', open);
  $('#btn-llm-notes-2')?.addEventListener('click', open);
  $('#llm-notes-close')?.addEventListener('click', close);
  modal.addEventListener('click', (e) => { if (e.target === modal) close(); });
  document.addEventListener('keydown', (e) => {
    if (e.key === 'Escape' && !modal.hidden) close();
  });
}
