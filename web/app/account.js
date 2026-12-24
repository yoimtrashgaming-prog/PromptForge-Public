// Signing in, the account panel, the owner's accounts, and preferences.
import { setLanguage, uiLanguage, uiLanguages } from '../i18n.js';
import { TAGGERS } from './analysis.js';
import { paintBenchmarkFrame, paintThemeInto, showBenchTabIfSheets } from './boards.js';
import { chatModelGroups, paintChatRenderBtn, VISION_MARK } from './chat.js';
import { $, $$, fillSelect, prettify, REGISTRY, toast, readableModel } from './core.js';
import { loadEditOptions } from './edit.js';
import { paintPromptTool } from './llm-picker.js';
import { maybeOpenSetup } from './randomizer.js';
import { loadRenderOptions } from './render.js';
import { setCanCaption, setCanOffload, setCanRender, setCanTrain, setIsOwner } from './status.js';
import { paintLoraTab, startApp } from './wizard.js';

// ── accounts ─────────────────────────────────────────────────
//
// The server refuses every /api/ route without a session, so none of this is
// the security boundary — it is the half that makes the refusal legible. The
// wall starts covering the page and is only lifted once /api/auth/me confirms
// an approved account, so the app never flashes into view for someone who is
// not signed in.

export let ME = null;            // { auth_enabled, authenticated, user, owner_registered }
let authMode = 'login';   // 'login' | 'register'

export const escHtml = (s) =>
  String(s ?? '').replace(/[&<>"']/g, (c) =>
    ({ '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;', "'": '&#39;' })[c]
  );

/**
 * A session can end while the tab is open — it expires, or the owner disables
 * the account. Every existing call site would then quietly get a 401 and
 * render nothing, which looks like the app breaking rather than like being
 * signed out. Catching it in one place covers all of them, including calls
 * added later.
 */
// Guarded because scripts/test-app.mjs imports this module in Node to unit
// test the pure helpers, where there is no window. Everything else in this
// file defers its DOM access into a function; this is the one piece that
// would otherwise run at import time.
const nativeFetch =
  typeof window === 'undefined' ? globalThis.fetch : window.fetch.bind(window);

// A server that cannot be reached, or dies halfway through an answer, reaches
// the page as "Failed to fetch" or "network error". Said in words here, once,
// because every tab shows err.message. Stopping on purpose stays an AbortError.
const sayUnreachable = (err) => {
  throw err instanceof TypeError ? new TypeError('The PromptForge server is not answering. Try again in a moment.') : err;
};
export const rawFetch = typeof window === 'undefined' ? nativeFetch : async (input, init) => {
  const res = await nativeFetch(input, init).catch(sayUnreachable);
  if (res.body && /event-stream/.test(res.headers.get('content-type') ?? '')) {
    const getReader = res.body.getReader.bind(res.body);
    res.body.getReader = (opts) => {
      const reader = getReader(opts);
      const read = reader.read.bind(reader);
      reader.read = () => read().catch(sayUnreachable);
      return reader;
    };
  }
  return res;
};

if (typeof window !== 'undefined') {
  window.fetch = async (input, init) => {
    const res = await rawFetch(input, init);
    const url = String(typeof input === 'string' ? input : input?.url ?? '');
    if (res.status === 401 && url.includes('/api/') && !url.includes('/api/auth/')) {
      // auth_enabled guards the case where the server runs without accounts:
      // a 401 there means something else entirely, and throwing up a login
      // wall nobody can get past would be worse than the original error.
      if (ME?.auth_enabled && ME?.authenticated) {
        ME = { ...ME, authenticated: false, user: null };
        showWall('login', 'Your session ended. Sign in again.');
      }
    }
    return res;
  };
}

function authMessage(text, kind = 'error') {
  const el = $('#auth-message');
  if (!text) { el.hidden = true; el.textContent = ''; return; }
  el.hidden = false;
  el.textContent = text;
  el.classList.toggle('ok', kind === 'ok');
}

export function setAuthMode(mode) {
  authMode = mode;
  $$('#auth-toggle button').forEach((b) => b.classList.toggle('active', b.dataset.mode === mode));
  const registering = mode === 'register';
  $('#auth-display-field').hidden = !registering;
  $('#auth-referral-field').hidden = !registering;
  $('#auth-submit').textContent = registering ? 'Create account' : 'Sign in';
  // Tells a password manager which of the two this is, or it offers to save a
  // new credential every time someone signs in.
  $('#auth-password').setAttribute('autocomplete', registering ? 'new-password' : 'current-password');
  authMessage(null);

  // First visitor on a fresh box: say plainly that registering the owner name
  // claims it, rather than leaving them at a gate nobody can open.
  const foot = $('#auth-footnote');
  if (ME && ME.auth_enabled && !ME.owner_registered) {
    foot.textContent =
      'No owner account exists yet. The first account you create becomes the owner of this server, approved immediately.';
  } else {
    foot.textContent = registering
      ? 'New accounts have to be approved by the owner before they can be used.'
      : '';
  }
}

export function showWall(mode = 'login', message = null) {
  $('#auth-wall').hidden = false;
  $('#auth-forms').hidden = false;
  $('#auth-pending').hidden = true;
  setAuthMode(mode);
  if (message) authMessage(message);
}

function showPending(text) {
  $('#auth-wall').hidden = false;
  $('#auth-forms').hidden = true;
  const pending = $('#auth-pending');
  pending.hidden = false;
  if (text) $('#auth-pending-text').textContent = text;
}

// Permissions follow the owner's grants without a reload (5 Oct 2026).
// Identity was read only at sign-in, so a person given LoRA training or
// rendering saw the tab only after refreshing the page, and one whose grant
// was taken away kept seeing it. The server refuses them either way; this is
// about what they are shown. Re-read on the status poll, applied only when
// something changed.
let PERMISSIONS_SEEN = '';
const permissionsKey = (user) => JSON.stringify([Boolean(user?.is_owner), [...(user?.grants ?? [])].sort()]);

export async function refreshPermissions() {
  if (!ME?.authenticated || ME?.auth_enabled === false) return;
  let user;
  try {
    const res = await rawFetch('/api/auth/me');
    if (!res.ok) return;
    user = (await res.json())?.user;
  } catch {
    return;
  }
  if (!user || permissionsKey(user) === PERMISSIONS_SEEN) return;
  ME = { ...ME, user };
  applyIdentity(user);
  loadRenderOptions();
  // Standing on a tab that has just been taken away: back to the first one.
  if ($('.main-tab.active')?.hidden) $('.main-tab[data-tab="prompt"]')?.click();
}

export function applyIdentity(user) {
  const who = $('#whoami');
  const owner = Boolean(user?.is_owner);
  // Held so the queue panel, which repaints on every 10s poll rather than on
  // sign-in, knows whether to draw its controls. Hiding them is courtesy —
  // /api/admin/queue/move is gated server-side like the rest of the admin
  // surface, so a hand-rolled request from a friend is refused too.
  setIsOwner(owner);
  setCanOffload(owner || (user?.grants ?? []).includes('offload'));
  setCanTrain(owner || (user?.grants ?? []).includes('train'));
  // With accounts off there is no user to hold it, and the server lets the
  // owner header through, as every fetch here sends.
  setCanRender(owner || (user?.grants ?? []).includes('render') || ME?.auth_enabled === false);
  paintChatRenderBtn();
  setCanCaption(owner || (user?.grants ?? []).includes('caption') || ME?.auth_enabled === false);
  PERMISSIONS_SEEN = permissionsKey(user);
  // Train is hidden outright for everyone else rather than showing a notice:
  // the server refuses them anyway, and a view they can never use is noise.
  paintLoraTab();
  loadEditOptions();
  if (user) {
    who.hidden = false;
    who.innerHTML =
      `<strong>${escHtml(user.display_name || user.username)}</strong>` +
      (owner ? '<span class="owner-tag">owner</span>' : '');
  } else {
    who.hidden = true;
  }
  // whoami is the way into the account panel, which is where Sign out lives.
  // Owner-only controls. Hiding them is courtesy; the server enforces both.
  $('#btn-accounts').hidden = !owner;
  $('#btn-backend').hidden = !owner;
  $('#btn-usage').hidden = !owner;
  $('#btn-reload-prompts').hidden = Boolean(user) && !owner;
  $('#btn-monitoring').hidden = true;
  if (user) showBenchTabIfSheets();
  if (owner) {
    refreshPendingCount();
    maybeOpenSetup();
    showMonitoringIfRunning();
  }
}

// The owner's way into Grafana (the monitoring from PR #3). Shown
// only when Grafana actually answers through the /grafana/ pass-through, so a
// box without the monitoring profile - most of them, and the P40 - never
// shows a button that leads to an error. The server refuses everyone but the
// owner either way; hiding it for others is courtesy.
async function showMonitoringIfRunning() {
  try {
    const res = await fetch('/grafana/api/health', { cache: 'no-store' });
    $('#btn-monitoring').hidden = !res.ok;
  } catch {
    $('#btn-monitoring').hidden = true;
  }
}

export function initMonitoringButton() {
  $('#btn-monitoring').addEventListener('click', () => {
    window.open('/grafana/d/promptforge-main/promptforge-llm-and-system-monitoring?orgId=1&kiosk', '_blank', 'noopener');
  });
}

export async function submitAuth(event) {
  event.preventDefault();
  const btn = $('#auth-submit');
  const username = $('#auth-username').value.trim();
  const password = $('#auth-password').value;
  btn.disabled = true;
  btn.setAttribute('aria-busy', 'true');
  authMessage(null);

  try {
    const path = authMode === 'register' ? '/api/auth/register' : '/api/auth/login';
    const body = { username, password };
    if (authMode === 'register') {
      body.display_name = $('#auth-display').value.trim();
      body.referral = $('#auth-referral').value.trim();
    }
    const res = await rawFetch(path, {
      method: 'POST',
      headers: { 'content-type': 'application/json' },
      body: JSON.stringify(body),
    });
    const data = await res.json().catch(() => ({}));

    if (!res.ok) {
      // A pending or disabled account is not a failed login — the password
      // was right. Say what is actually true.
      if (data.error === 'account_pending') return showPending(data.message);
      return authMessage(data.message ?? `Something went wrong (${res.status}).`);
    }

    if (authMode === 'register' && data.user?.status !== 'approved') {
      return showPending();
    }

    $('#auth-password').value = '';
    await startApp(data.user ?? null);
  } catch (err) {
    authMessage(`Could not reach the server — ${err.message}`);
  } finally {
    btn.disabled = false;
    btn.removeAttribute('aria-busy');
  }
}

// ── the owner's accounts panel ───────────────────────────────

async function refreshPendingCount() {
  try {
    const res = await rawFetch('/api/admin/users');
    if (!res.ok) return;
    const { users } = await res.json();
    const waiting = users.filter((u) => u.status === 'pending').length;
    const pip = $('#accounts-pip');
    pip.hidden = waiting === 0;
    pip.textContent = String(waiting);
  } catch { /* the pip is a nicety; never let it break the topbar */ }
}

/**
 * One row, in one of two contexts.
 *
 * `pending` is a decision queue — approve or deny, nothing else. Removing an
 * account is not a decision about a request, and putting a destructive button
 * next to Approve invites a misclick on the one action that cannot be undone.
 *
 * `manage` is where accounts already decided on live, and where the
 * destructive and recovery actions belong.
 */
function accountRow(user, context) {
  const when = user.created_at ? new Date(user.created_at).toLocaleString() : 'unknown';
  const who = escHtml(user.username);
  const btn = (act, label, cls) =>
    `<button class="${cls}" data-act="${act}" data-user="${who}">${label}</button>`;

  let actions;
  if (context === 'pending') {
    actions = btn('approve', 'Approve', 'primary') + btn('deny', 'Deny', 'danger');
  } else if (user.is_owner) {
    // The owner cannot be denied or removed, but can still reset their own
    // password — it is the only way to change it, and the confirm warns that
    // it signs them out.
    actions =
      '<span class="account-meta">This is the owner account.</span>' +
      btn('reset', 'Reset password', 'ghost');
  } else {
    // Offload is offered only to an approved account: granting a permission
    // to someone who cannot sign in is a setting with nowhere to take effect.
    const grantBtn = (grant, allow, revoke) => {
      if (user.status !== 'approved') return '';
      const holds = (user.grants ?? []).includes(grant);
      return `<button class="ghost" data-act="${holds ? 'ungrant' : 'grant'}" data-grant="${grant}" data-user="${who}">${holds ? revoke : allow}</button>`;
    };
    actions =
      (user.status === 'approved' ? btn('deny', 'Revoke access', 'danger') : btn('approve', 'Approve', 'primary')) +
      grantBtn('offload', 'Allow offload', 'Revoke offload') +
      grantBtn('train', 'Allow LoRA training', 'Revoke LoRA training') +
      grantBtn('render', 'Allow rendering', 'Revoke rendering') +
      grantBtn('caption', 'Allow LoRA captions', 'Revoke LoRA captions') +
      btn('reset', 'Reset password', 'ghost') +
      btn('remove', 'Remove user', 'danger');
  }

  return `
    <div class="account-row ${user.status === 'pending' ? 'pending' : ''}" data-row="${who}">
      <div class="account-head">
        <span class="account-name">${escHtml(user.display_name || user.username)}</span>
        <span class="account-handle">@${escHtml(user.username)}</span>
        <span class="account-status ${escHtml(user.status)}">${escHtml(user.status)}</span>
      </div>
      <div class="account-meta">Registered ${escHtml(when)}</div>
      ${
        (user.grants ?? []).includes('offload')
          ? '<div class="account-meta">Can offload models from VRAM</div>'
          : ''
      }
      ${
        (user.grants ?? []).includes('train')
          ? '<div class="account-meta">Can train LoRAs (Tab 2)</div>'
          : ''
      }
      ${
        (user.grants ?? []).includes('render')
          ? '<div class="account-meta">Can render pictures in ComfyUI</div>'
          : ''
      }
      ${
        (user.grants ?? []).includes('caption')
          ? '<div class="account-meta">Can caption LoRA datasets</div>'
          : ''
      }
      ${user.referral ? `<div class="account-referral">${escHtml(user.referral)}</div>` : ''}
      <div class="account-actions">${actions}</div>
    </div>`;
}

export async function refreshAccounts() {
  const host = $('#accounts-list');
  host.innerHTML = '<p class="field-note">Loading…</p>';
  try {
    const res = await rawFetch('/api/admin/users');
    if (!res.ok) {
      host.innerHTML = `<p class="field-note">Could not load accounts (${res.status}).</p>`;
      return;
    }
    const { users } = await res.json();
    const pending = users.filter((u) => u.status === 'pending');
    const decided = users.filter((u) => u.status !== 'pending');

    // Two sections rather than one list: the top is a queue you empty, the
    // bottom is a register you maintain. They are different jobs and the
    // destructive actions belong only to the second.
    host.innerHTML =
      `<div class="accounts-section">
         <div class="accounts-heading">
           Waiting for approval${pending.length ? ` <span class="pending-pip">${pending.length}</span>` : ''}
         </div>
         ${
           pending.length
             ? pending.map((u) => accountRow(u, 'pending')).join('')
             : '<p class="field-note">Nothing waiting.</p>'
         }
       </div>
       <div class="accounts-section">
         <div class="accounts-heading">All accounts</div>
         ${
           decided.length
             ? decided.map((u) => accountRow(u, 'manage')).join('')
             : '<p class="field-note">No accounts yet.</p>'
         }
       </div>`;
    refreshPendingCount();
  } catch (err) {
    host.innerHTML = `<p class="field-note">Could not load accounts — ${escHtml(err.message)}</p>`;
  }
}

/**
 * Render a freshly generated password into its row. The server does not store
 * it, so this is the only time it can ever be read — which is why it replaces
 * the row's actions and stays there until the panel is refreshed by hand,
 * rather than appearing in a toast that times out mid-copy.
 */
export function showTemporaryPassword(username, password) {
  const row = $(`.account-row[data-row="${CSS.escape(username)}"]`);
  if (!row) return;
  const actions = $('.account-actions', row);
  actions.innerHTML = `
    <div class="temp-password">
      <div class="temp-password-label">New password for ${escHtml(username)} — shown once, send it to them now</div>
      <div class="temp-password-row">
        <code>${escHtml(password)}</code>
        <button class="ghost" data-copy="${escHtml(password)}">Copy</button>
        <button class="ghost" data-act="dismiss-temp">Done</button>
      </div>
    </div>`;
}

// Your own preferences, fetched once at boot so the model selectors can
// honour them, and re-read whenever the account panel opens.
export let PREFS = null;

/**
 * Why the last loadAccount() failed, for the panel to show.
 *
 * It returned a bare null, and every caller treated that as "nothing to do"
 * and stopped. Reported 5 Sep 2026 as an account panel with empty dropdowns —
 * no error in the console, nothing in the server log, because there was no
 * failure anywhere: the panel had simply given up at its first line and said
 * nothing about it. A silent bail is the hardest kind of bug to be told about,
 * which is the whole reason this exists.
 */
let accountLoadError = null;

export async function loadAccount() {
  accountLoadError = null;
  try {
    const res = await rawFetch('/api/account');
    if (!res.ok) {
      accountLoadError = `the server answered ${res.status} for /api/account`;
      return null;
    }
    const data = await res.json();
    PREFS = data.preferences ?? null;
    paintPromptTool();
    // The account is the authority on language, and this is the first moment
    // it is known. Until now the interface has been in whatever this browser
    // last cached — which is right for the login wall and wrong the instant
    // there is an account saying otherwise. A no-op when they already agree.
    if (PREFS?.language) setLanguage(PREFS.language);
    // The account is the authority on appearance too, and this is the first
    // moment it is known. index.html already painted from this browser's
    // cache before first paint; this corrects it when they disagree — which
    // is exactly what happens on someone else's machine, or after changing it
    // from a phone.
    if (PREFS) applyAppearance(PREFS);
    return data;
  } catch (err) {
    accountLoadError = `the request for /api/account failed — ${err.message}`;
    return null;
  }
}

/** Populate the account panel from the server rather than from stale state. */
export async function fillAccountPanel() {
  const problem = (text) => {
    const box = $('#acct-message');
    if (!box) return;
    box.hidden = false;
    box.textContent = text;
  };

  const data = await loadAccount();
  if (!data) {
    problem(
      `Your settings could not be loaded — ${accountLoadError ?? 'the reason is not known'}. ` +
        'Nothing here is saved or lost; reopening usually works.'
    );
    return;
  }

  try {
    await fillAccountFields(data);
  } catch (err) {
    // A throw halfway leaves every selector below it empty and every one above
    // it filled, which reads as "the settings are broken" rather than as one
    // failure with a name. Naming it costs nothing and is the difference
    // between a bug report and a diagnosis.
    problem(`Part of your settings could not be filled in — ${err.message}`);
    throw err;
  }
}

async function fillAccountFields(data) {

  $('#acct-display').value = data.user?.display_name ?? '';

  // The standing instruction. Its cap comes from /api/status rather than
  // being written here, so the textarea and the validator cannot disagree
  // about the number — the same rule the chat temperature slider follows.
  const instruction = $('#acct-instruction');
  if (instruction) {
    let max = 500;
    try {
      max = (await fetch('/api/status').then((r) => r.json()))?.custom_instruction_max ?? 500;
    } catch {
      // The server's own default. An unbounded textarea would let someone
      // write past the cap and have the whole thing dropped on save.
    }
    instruction.maxLength = max;
    instruction.value = data.preferences?.custom_instruction ?? '';
    const count = $('#acct-instruction-count');
    const paint = () => {
      if (count) count.textContent = instruction.value.length
        ? `${instruction.value.length} / ${max}`
        : '';
    };
    instruction.oninput = paint;
    paint();
  }
  $('#acct-username-note').textContent = `Signed in as @${data.user?.username ?? '?'} — usernames cannot be changed.`;

  // Registry-driven, like every other selector in this file: no model is
  // named here. Grouped by type with <optgroup> so ten entries in one list
  // stay readable — the groups come from the registry's own `type` field
  // rather than a hardcoded pair.
  const sel = $('#acct-model');
  sel.innerHTML = '';
  const types = [...new Set(REGISTRY.models.map((m) => m.type))];
  for (const type of types) {
    const group = document.createElement('optgroup');
    group.label = `${prettify(type)} models`;
    for (const m of REGISTRY.models.filter((x) => x.type === type)) {
      const opt = document.createElement('option');
      opt.value = m.key;
      opt.textContent = m.label;
      if (m.key === PREFS?.default_model) opt.selected = true;
      group.appendChild(opt);
    }
    sel.appendChild(group);
  }

  // 'both' is what an account that never chose carries: the server's default.
  const taggerOpts = ['both', ...(TAGGERS?.taggers ?? []).map((t) => t.key)];
  fillSelect($('#acct-tagger'), taggerOpts, PREFS?.default_tagger, (k) =>
    k === 'both' ? `Default — ${(TAGGERS?.taggers ?? []).find((t) => t.default)?.name ?? 'the server\'s choice'}` : (TAGGERS?.taggers ?? []).find((t) => t.key === k)?.name ?? k
  );

  await fillReferenceAnalysis();
  await fillPromptLlm();
  await fillChatTemperature();
  await fillLanguage();
  await fillAppearance();
}

// ── appearance, per person ───────────────────────────────────
//
// Colour scheme, typeface and text size. All three change only what THIS
// account sees: they live in that person's preferences record and are applied
// by setting an attribute on <html>, so nothing about them reaches another
// session, another user, or the server's own output.
//
// Names are written out here rather than derived from the keys because
// "tokyo" should read "Tokyo Night" and "paper" should say what it is. The
// server owns the LIST — /api/status serves it from the same constant the
// validator enforces — and this only owns how each entry reads. An unknown
// key falls back to its own name rather than vanishing, so adding a theme
// server-side is never invisible.
const THEME_NAMES = {
  midnight: 'Midnight — the original',
  lime: 'Lime',
  nord: 'Nord — arctic, low contrast',
  dracula: 'Dracula — purple',
  gruvbox: 'Gruvbox — warm, retro',
  tokyo: 'Tokyo Night — indigo',
  sakura: 'Sakura — pink on black',
  paper: 'Paper — light',
};
const FONT_NAMES = {
  // Not 'Inter' — no @font-face loads it, so this is the system UI font on
  // every box here. Naming a face the app never ships was the reason three
  // options looked identical and only one of them said so.
  default: 'Default — system UI',
  grotesk: 'Grotesk — Arial',
  humanist: 'Humanist — Verdana, wider',
  serif: 'Serif',
  mono: 'Monospace — everything',
};
const TEXT_SIZE_NAMES = { small: 'Small', normal: 'Normal', large: 'Large' };

/**
 * Put the chosen appearance on <html>, and cache it for the next load.
 *
 * The cache is what stops a flicker: index.html reads it inline before first
 * paint, because waiting for /api/account would render the default palette
 * for a few hundred milliseconds and then swap it on every single load. The
 * account stays the authority and corrects the cache when they disagree.
 *
 * 'midnight' and 'default' mean REMOVE the attribute — those palettes live in
 * styles.css :root, so that a browser which never loads themes.css renders
 * the app exactly as it did before any of this existed.
 */
function applyAppearance({ theme, font, text_size: textSize } = {}) {
  const root = document.documentElement;
  // Only ever set an attribute for a value there is a palette for. Found the
  // hard way: real accounts on this box carry `theme: "dark"`, written by
  // setPrefs back when DEFAULT_PREFS said so and the key was accepted by
  // nothing. There is no [data-theme="dark"] block, so it rendered the
  // default palette by accident rather than by design — which is the kind of
  // thing that looks fine until someone adds a "dark" theme and it lands on
  // every old account at once.
  const set = (attr, value, none, known) => {
    if (!value || value === none || !known.includes(value)) root.removeAttribute(attr);
    else root.setAttribute(attr, value);
  };
  set('data-theme', theme, 'midnight', Object.keys(THEME_NAMES));
  set('data-font', font, 'default', Object.keys(FONT_NAMES));
  set('data-textsize', textSize, 'normal', Object.keys(TEXT_SIZE_NAMES));
  // A benchmark sheet is in an iframe with its own <html>, so themes.css —
  // which keys off data-theme on the root — cannot reach it. Its palette is
  // copied in instead, and this is where a theme change has to re-copy it.
  // Safe when the tab has never been opened: the frame is empty and the
  // function returns without touching anything.
  paintBenchmarkFrame();
  paintThemeInto($('#layout-frame iframe'));
  try {
    localStorage.setItem('promptforge-appearance', JSON.stringify({ theme, font, text_size: textSize }));
  } catch { /* private mode */ }
}

// ── which output segments you want, per model ────────────────
//
// A cell in the builder's control row, beside Quality preset and Length,
// because that is where the person is looking when they care — the owner's
// call after seeing it buried in the profile panel. It still SAVES to the
// account, so it is a standing choice rather than something to re-tick every
// generation; the builder is just where the choice is made and shown.
//
// The negative prompt and the "explain yourself" segments are the only ones
// that can be switched off. server/segments.mjs decides that and is the only
// place that does, which is why each model arrives carrying its own
// `optional_segments` instead of app.js re-deriving the rule.
//
// Per model, not one global switch: krea2's "What changed" says what it
// rewrote, and Reasoning on a booru tag list explains a list you can already
// read. One switch would throw those out together.
/**
 * The segments this account has switched off for a model.
 *
 * Absent and empty mean different things: no entry is "never touched, use the
 * default", an empty entry is "ticked them all on". The default is config's
 * — optional_segments_default — and the server resolves it identically, so a
 * checkbox always shows what the generation will actually do.
 *
 * One function because there were briefly two, and only the one behind the
 * checkboxes learned about the default: the boxes read OFF while the negative
 * prompt box stayed on screen.
 */
function omittedSegments(model) {
  const stored = (PREFS?.omit_segments ?? {})[model?.key];
  if (Array.isArray(stored)) return stored;
  const off = String(REGISTRY?.defaults?.optional_segments_default ?? 'on').toLowerCase() === 'off';
  return off ? (model?.optional_segments ?? []) : [];
}
export function renderSegmentToggles(mount, model) {
  const block = $('[data-bind="slider_block"]', mount);
  if (!block) return;
  // A model switch re-renders the row, so a previous model's cell has to go
  // with it — the same reason renderSliders clears the Length field.
  $('.field.segments', mount)?.remove();

  const optional = model?.optional_segments ?? [];
  if (!optional.length) return;

  const wrap = document.createElement('div');
  wrap.className = 'field segments';

  const head = document.createElement('span');
  head.className = 'slider-title';
  head.textContent = 'Include';
  wrap.appendChild(head);

  const boxes = document.createElement('div');
  boxes.className = 'segment-switches';
  // Absent and empty mean different things: no entry is "never touched, use
  // the default", an empty entry is "ticked them all on". The default is
  // config's — optional_segments_default — and the server resolves it the
  // same way, so the checkbox always shows what the generation will do.
  const omitted = () => omittedSegments(model);

  for (const label of optional) {
    const item = document.createElement('label');
    item.className = 'segment-switch';
    const box = document.createElement('input');
    box.type = 'checkbox';
    box.dataset.segment = label;
    box.checked = !omitted().includes(label);
    const text = document.createElement('span');
    text.textContent = label;
    item.append(box, text);
    box.addEventListener('change', () => saveSegmentToggles(mount, model));
    boxes.appendChild(item);
  }
  wrap.appendChild(boxes);

  const note = document.createElement('span');
  note.className = 'field-note';
  note.textContent = 'Unticked is not asked for, so it is not written.';
  wrap.appendChild(note);

  const out = $('[data-bind="output_block"]', mount);
  if (out) out.appendChild(wrap);
  else block.parentElement.insertBefore(wrap, block);
  applySegmentPrefs(mount, model);
}

/**
 * Persist the switches and apply them to the builder.
 *
 * Written as the OMISSIONS rather than the inclusions, so an account with no
 * preference and a model whose segments change later both mean "give me
 * everything" — the behaviour that predates this control.
 *
 * PREFS is updated before the request rather than after it, because the
 * builder reads PREFS to decide whether to hide the negative box and a
 * round trip between ticking and hiding would read as a stuck checkbox.
 */
async function saveSegmentToggles(mount, model) {
  const omit = [];
  for (const box of $$('.field.segments input[type="checkbox"]', mount)) {
    if (!box.checked) omit.push(box.dataset.segment);
  }
  // Always an entry, even when empty. Deleting it would mean "never touched",
  // which now resolves back to the default — so ticking everything on would
  // switch itself off again on the next reload.
  const next = { ...(PREFS?.omit_segments ?? {}), [model.key]: omit };
  PREFS = { ...(PREFS ?? {}), omit_segments: next };
  applySegmentPrefs(mount, model);

  try {
    await rawFetch('/api/account', {
      method: 'POST',
      headers: { 'content-type': 'application/json' },
      body: JSON.stringify({ preferences: { omit_segments: { [model.key]: omit } } }),
    });
  } catch {
    // The switch still applies to this session. It is a preference, not an
    // instruction that has to reach the server before the next generation —
    // that one reads the stored value, and a failed save simply means the
    // next reload starts from the old one.
    toast('Could not save that preference — it applies until you reload.');
  }
}

/**
 * Hide the negative prompt box when this model's negative is switched off.
 *
 * collectControls() skips any control inside [hidden], so hiding the field is
 * also what stops a stale negative riding along on a request that did not ask
 * for one — the same mechanism the i2v frame fields rely on.
 */
export function applySegmentPrefs(mount, model) {
  const field = $('[data-bind="negative"]', mount)?.closest('.field');
  if (!field) return;
  // The box is the Custom negative now (22 Oct 2026) and stays whether or not
  // Negative prompt is ticked: unticked, what is typed in it is the whole
  // negative (server/verbatim.mjs). It hid with the switch until then, so
  // with segments off by default nobody saw it. Only a model with no negative
  // prompt at all hides it, as data-show already has.
  field.hidden = model?.has_negative === false;
}

async function fillAppearance() {
  const themeSel = $('#acct-theme');
  const fontSel = $('#acct-font');
  const sizeSel = $('#acct-textsize');
  if (!themeSel) return;

  let offered = null;
  try {
    offered = (await fetch('/api/status').then((r) => r.json()))?.appearance;
  } catch {
    // Fall through to what themes.css carries. The two agree unless someone
    // has added a palette to only half the pair.
  }
  const themes = offered?.themes ?? Object.keys(THEME_NAMES);
  const fonts = offered?.fonts ?? Object.keys(FONT_NAMES);
  const sizes = offered?.text_sizes ?? Object.keys(TEXT_SIZE_NAMES);

  fillSelect(themeSel, themes, PREFS?.theme ?? 'midnight', (k) => THEME_NAMES[k] ?? k);
  fillSelect(fontSel, fonts, PREFS?.font ?? 'default', (k) => FONT_NAMES[k] ?? k);
  fillSelect(sizeSel, sizes, PREFS?.text_size ?? 'normal', (k) => TEXT_SIZE_NAMES[k] ?? k);

  // Applied on change rather than on Save, like the language selector and for
  // the same reason: an appearance you cannot see applied is one you cannot
  // judge, and the Save button is itself one of the things that changes
  // colour. Still written to the account on Save, which is what makes it
  // survive to another device.
  const live = () => applyAppearance({
    theme: themeSel.value,
    font: fontSel.value,
    text_size: sizeSel.value,
  });
  themeSel.onchange = live;
  fontSel.onchange = live;
  sizeSel.onchange = live;
}

/**
 * The interface language.
 *
 * Options come from /api/status, from the same constant the server validates
 * against — a selector offering a language the server drops would look like
 * the setting refusing to save, which is the trap the chat temperature slider
 * is bounded to avoid.
 *
 * Each language is named IN ITSELF. Someone hunting for German is looking for
 * "Deutsch", and a list reading "German" is a list they have to translate in
 * their head first — which is a strange thing to ask of the one control that
 * exists because they would rather not read English.
 *
 * Applied on change rather than on save. The rest of this panel waits for the
 * Save button, but a language you cannot see applied is a language you cannot
 * confirm you picked correctly — and the Save button itself is one of the
 * things that changes. It is still written to the account on save.
 */
const LANGUAGE_NAMES = { en: 'English', fr: 'Français', de: 'Deutsch' };

async function fillLanguage() {
  const sel = $('#acct-language');
  if (!sel) return;

  let offered = null;
  try {
    offered = (await fetch('/api/status').then((r) => r.json()))?.languages;
  } catch {
    // Fall through to what the module itself carries dictionaries for. The
    // two agree unless someone has added one to only half the pair.
  }
  const langs = Array.isArray(offered) && offered.length ? offered : uiLanguages();

  fillSelect(sel, langs, PREFS?.language ?? uiLanguage(), (k) => LANGUAGE_NAMES[k] ?? k);
  sel.onchange = () => setLanguage(sel.value);
}

/**
 * Chat temperature.
 *
 * The range is served by /api/status rather than written here, so the slider
 * cannot offer a value validatePreferences will drop — which would look like
 * the setting refusing to save.
 */
/**
 * Who reads a reference image: the taggers, or the model you write with.
 *
 * The options come from /api/status rather than being written here, from the
 * same constant the server validates against — a selector offering a value
 * the server drops looks exactly like a setting that will not save.
 *
 * `llm_available` is a different question from the list. It says whether THIS
 * server can do it at all — the instruction file has to be on disk and the
 * config switch has to be on — and when it cannot, the option is disabled
 * with the reason under it rather than quietly missing.
 */
async function fillReferenceAnalysis() {
  const sel = $('#acct-reference-analysis');
  const note = $('#acct-reference-analysis-note');
  if (!sel) return;

  let info = null;
  try {
    info = (await fetch('/api/status').then((r) => r.json()))?.reference_analysis;
  } catch {
    // Fall through to the two the server ships with. Both are real values;
    // the worst case is offering the LLM on a box that has it switched off,
    // which falls back to the taggers and says so on the card.
  }
  const options = info?.options?.length ? info.options : ['taggers', 'llm'];
  const available = info?.llm_available !== false;

  fillSelect(sel, options, PREFS?.reference_analysis ?? 'taggers', (k) =>
    k === 'llm' ? 'The model you write prompts with' : 'The taggers (animetimm + EVA02)'
  );
  for (const opt of sel.options) {
    if (opt.value === 'llm') opt.disabled = !available;
  }

  const paint = () => {
    if (!note) return;
    note.textContent = !available
      ? 'The LLM reader is switched off on this server, so references are read by the taggers.'
      : sel.value === 'llm'
        ? 'Slower and uses the graphics card, and it sees light, framing and surface the taggers cannot score.'
        : 'Fast, runs on the CPU, and the only thing here that can name a character.';
  };
  paint();
  // Bound once — fillAccountPanel runs on every open.
  if (!sel.dataset.bound) {
    sel.addEventListener('change', paint);
    sel.dataset.bound = '1';
  }
}

async function fillChatTemperature() {
  const sel = $('#acct-chat-temp');
  const out = $('#acct-chat-temp-value');
  if (!sel) return;

  let range = null;
  try {
    range = (await fetch('/api/status').then((r) => r.json()))?.chat?.temperature_range;
  } catch {
    // Fall through to the same numbers the server ships with. Leaving the
    // slider unbounded would let it produce a value the server drops.
  }
  const { min = 0, max = 1.5, step = 0.05, default: fallback = 0.7 } = range ?? {};
  sel.min = min;
  sel.max = max;
  sel.step = step;
  sel.value = PREFS?.chat_temperature ?? fallback;

  const paint = () => {
    if (out) out.textContent = Number(sel.value).toFixed(2);
  };
  paint();
  // Bound once. fillAccountPanel runs every time the panel opens, and a
  // listener added per open would fire once per open thereafter.
  if (!sel.dataset.bound) {
    sel.addEventListener('input', paint);
    sel.dataset.bound = '1';
  }
}

/**
 * Which LLM writes your prompts.
 *
 * Listed from what Ollama actually has installed rather than from a written
 * list, so it can never offer something that is not there — and so a model
 * pulled after this shipped appears without a code change.
 *
 * The reason this control exists is worth stating in the panel: the default
 * model declines some of what people here actually make, and switching used to
 * mean editing config and restarting the server for everybody.
 */
async function fillPromptLlm() {
  const sel = $('#acct-prompt-llm');
  const note = $('#acct-prompt-llm-note');
  if (!sel) return;

  let status = null;
  try {
    status = await fetch('/api/status').then((r) => r.json());
  } catch {
    // Fall through: the control still offers the default, which always works.
  }
  const installed = status?.llm?.installed ?? [];
  const configured = status?.llm?.model ?? null;

  sel.innerHTML = '';
  const asDefault = document.createElement('option');
  asDefault.value = '';
  asDefault.textContent = configured ? `Default — ${readableModel(configured)}` : 'Default';
  sel.appendChild(asDefault);

  for (const name of installed) {
    if (name === configured) continue;   // already the default entry
    const opt = document.createElement('option');
    opt.value = name;
    opt.textContent = readableModel(name);
    sel.appendChild(opt);
  }

  const chosen = PREFS?.prompt_llm ?? '';
  // A saved choice for a model that has since been removed: keep it visible
  // rather than silently reverting to default, or the setting appears not to
  // have saved.
  if (chosen && !installed.includes(chosen)) {
    const missing = document.createElement('option');
    missing.value = chosen;
    missing.textContent = `${readableModel(chosen)} — not installed`;
    sel.appendChild(missing);
  }
  sel.value = chosen;

  // Targets that pin their own LLM, named from the registry rather than
  // hardcoded, because a personal setting must not quietly override a measured
  // requirement without saying so.
  fillPictureLlm(status);

  const pinned = REGISTRY.models.filter((m) => m.llm_model).map((m) => m.label);
  if (note) {
    note.textContent =
      'Some models decline requests the others handle. This is where you pick a ' +
      'different one for prompt writing.' +
      (pinned.length
        ? ` ${pinned.join(' and ')} always ${pinned.length > 1 ? 'use' : 'uses'} the model set for ` +
          `${pinned.length > 1 ? 'them' : 'it'} in the registry, whatever you choose here.`
        : '');
  }
}

/**
 * Which model reads pictures on h3: Cast cards, Scan, and the reads at
 * Generate (28 Oct 2026, the owner's call). Empty is the model writing your
 * prompts, usually the one already loaded, so nothing else has to load. Only
 * models that can see are offered; one that is unknown either way is left
 * in, as Written by does.
 */
function fillPictureLlm(status) {
  const sel = $('#acct-picture-llm');
  if (!sel) return;
  const groups = chatModelGroups(status?.llm);
  const rows = [...groups.loaded, ...groups.available].filter((r) => r.vision !== false);
  sel.innerHTML = '';
  const same = document.createElement('option');
  same.value = '';
  same.textContent = 'Same as prompt assistance';
  sel.appendChild(same);
  for (const r of rows) {
    const opt = document.createElement('option');
    opt.value = r.model;
    opt.textContent = `${readableModel(r.model)}${r.loaded ? ' · in VRAM' : ''}${r.vision ? ` · ${VISION_MARK}` : ''}`;
    sel.appendChild(opt);
  }
  const chosen = PREFS?.picture_llm ?? '';
  if (chosen && !rows.some((r) => r.model === chosen)) {
    const missing = document.createElement('option');
    missing.value = chosen;
    missing.textContent = `${readableModel(chosen)} — not installed`;
    sel.appendChild(missing);
  }
  sel.value = chosen;
}

// Another file cannot assign to a variable it imports, so those that need to call these.
export function replacePrefs(value) { return (PREFS = value); }
export function setMe(value) { return (ME = value); }
