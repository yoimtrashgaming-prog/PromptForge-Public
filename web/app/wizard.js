// The setup wizard and the Setup panel.
import { startI18n } from '../i18n.js';
import {
  applyIdentity, escHtml, initMonitoringButton, ME, rawFetch, refreshAccounts, setAuthMode, setMe,
  showTemporaryPassword, showWall, submitAuth,
} from './account.js';
import { $, toast } from './core.js';
import { loadEditOptions } from './edit.js';
import { forgetWork } from './keep.js';
import {
  initBackendPanel, initRandomizer, initRequestsPanel, initUsagePanel, loadNetwork, loadTaggers,
  refreshModelRequests, saveBackend, testBackend,
} from './randomizer.js';
import { init } from './start.js';
import { CAN_CAPTION, CAN_TRAIN, refreshStatus } from './status.js';
import { initPasswordPanel, initTagDbPanel, refreshTagDb } from './tour-and-usage.js';
import { loraMode, setLoraMode } from './training.js';

// ── Rendering and LoRA training in the Setup panel and the wizard (4 Oct 2026) ──
// Both off until someone chooses them; see server/featuresetup.mjs.

function featureMessage(id, text, kind = 'error') {
  const msg = $(id);
  msg.hidden = !text;
  msg.className = `auth-message ${kind}`;
  msg.textContent = text || '';
}

// What the server last said about each, for the wizard's summary.
const FEATURE_STATE = { comfyui: null, training: null, h3guides: null };

// MiniMax's H3 guides (20 Oct 2026): downloaded only on the owner's
// agreement to MiniMax's licence. See server/h3guides.mjs.
function paintH3Guides(info) {
  FEATURE_STATE.h3guides = info;
  const text = info.restart_needed
    ? 'Downloaded. Restart PromptForge for H3 to use them.'
    : info.installed
      ? '✓ Installed. H3 is using them.'
      : '';
  featureMessage('#h3guides-status', text, info.restart_needed ? 'error' : 'ok');
  $('#h3guides-download').hidden = info.installed;
  if (info.licence_url) $('#h3guides-licence').href = info.licence_url;
  if (info.guide_urls?.[0]) $('#h3guides-guide-base').href = info.guide_urls[0];
  if (info.guide_urls?.[1]) $('#h3guides-guide-ref').href = info.guide_urls[1];
}

async function downloadH3Guides(btn) {
  btn.disabled = true;
  featureMessage('#h3guides-message', 'Downloading from MiniMax…', 'ok');
  try {
    const res = await fetch('/api/admin/setup/guides', {
      method: 'POST',
      headers: { 'content-type': 'application/json' },
      body: JSON.stringify({ accept: true }),
    });
    const body = await res.json().catch(() => ({}));
    if (!res.ok) return featureMessage('#h3guides-message', body.message || `Failed (${res.status})`);
    featureMessage('#h3guides-message', body.message || '');
    paintH3Guides(body);
  } catch (e) {
    featureMessage('#h3guides-message', `Failed — ${e.message}`);
  } finally {
    btn.disabled = false;
  }
}

function paintComfy(info) {
  FEATURE_STATE.comfyui = info;
  const managed = info.source === 'local_config' || info.source === 'environment';
  let text = '';
  let kind = 'ok';
  if (managed) text = 'Set in config/server.local.yaml on this machine, not here.';
  else if (info.restart_needed) {
    text = 'Saved. Restart PromptForge for this to take effect.';
    kind = 'error';
  } else if (info.enabled) {
    text = `✓ On — ${info.dir ? `ComfyUI in ${info.dir}, started when someone renders` : `using the ComfyUI at ${info.url}`}${info.running ? ' (running now)' : ''}.`;
  }
  featureMessage('#comfy-status', text, kind);
  for (const id of ['#comfy-folder', '#comfy-connect', '#comfy-url', '#comfy-connect-url']) $(id).disabled = managed;
  $('#comfy-off').hidden = managed || !(info.saved?.enabled ?? info.enabled);
  if (info.in_container && !$('#comfy-url').value) $('#comfy-url').value = 'http://host.docker.internal:8188';
  if (info.dir && !$('#comfy-folder').value) $('#comfy-folder').value = info.dir;
}

function paintTraining(info) {
  FEATURE_STATE.training = info;
  const managed = info.source === 'local_config';
  featureMessage(
    '#training-status',
    managed ? 'Set in config/server.local.yaml on this machine, not here.' : info.enabled ? `✓ Connected to TrainFlow at ${info.url}.` : '',
    'ok'
  );
  $('#training-url').disabled = managed;
  $('#training-connect').disabled = managed;
  $('#training-off').hidden = managed || !info.enabled;
  if (!$('#training-url').value) {
    $('#training-url').value = info.url || (info.in_container ? 'http://host.docker.internal:8900' : 'http://127.0.0.1:8900');
  }
  paintLoraTab(info.enabled);
}

export async function loadFeatureSetup() {
  const [c, t, h] = await Promise.all([
    fetch('/api/admin/setup/comfyui').then((r) => (r.ok ? r.json() : null)).catch(() => null),
    fetch('/api/admin/setup/training').then((r) => (r.ok ? r.json() : null)).catch(() => null),
    fetch('/api/admin/setup/guides').then((r) => (r.ok ? r.json() : null)).catch(() => null),
  ]);
  if (c) paintComfy(c);
  if (t) paintTraining(t);
  if (h) paintH3Guides(h);
}

/** POST to a setup route, painting the result or the error. Returns true on success. */
async function postFeature(kind, payload, btn) {
  const msgId = kind === 'comfyui' ? '#comfy-message' : '#training-message';
  if (btn) btn.disabled = true;
  featureMessage(msgId, payload.enabled === false ? 'Saving…' : 'Checking…', 'ok');
  try {
    const res = await fetch(`/api/admin/setup/${kind}`, {
      method: 'POST',
      headers: { 'content-type': 'application/json' },
      body: JSON.stringify(payload),
    });
    const body = await res.json().catch(() => ({}));
    if (!res.ok) {
      featureMessage(msgId, body.message || `Failed (${res.status})`);
      return false;
    }
    featureMessage(msgId, '');
    (kind === 'comfyui' ? paintComfy : paintTraining)(body);
    // Editing rides on rendering, so its tab follows the switch.
    if (kind === 'comfyui') loadEditOptions();
    return true;
  } catch (e) {
    featureMessage(msgId, `Failed — ${e.message}`);
    return false;
  } finally {
    if (btn) btn.disabled = false;
  }
}

export function initFeatureSetup() {
  // "I have it" / "I don't have it yet": one shows the connect boxes, the
  // other the installer link.
  for (const kind of ['comfy', 'training']) {
    for (const radio of document.querySelectorAll(`input[name="${kind}-have"]`)) {
      radio.addEventListener('change', () => {
        const need = radio.value === 'need' && radio.checked;
        $(`#${kind}-have`).hidden = need;
        $(`#${kind}-need`).hidden = !need;
      });
    }
  }
  $('#comfy-connect').addEventListener('click', (e) => {
    const folder = $('#comfy-folder').value.trim();
    if (!folder) return featureMessage('#comfy-message', 'Paste the folder ComfyUI is in first.');
    postFeature('comfyui', { folder }, e.currentTarget);
  });
  $('#comfy-connect-url').addEventListener('click', (e) => {
    const url = $('#comfy-url').value.trim() || $('#comfy-url').placeholder;
    postFeature('comfyui', { url }, e.currentTarget);
  });
  $('#comfy-off').addEventListener('click', (e) => postFeature('comfyui', { enabled: false }, e.currentTarget));
  $('#training-connect').addEventListener('click', (e) => {
    const url = $('#training-url').value.trim() || $('#training-url').placeholder;
    postFeature('training', { url }, e.currentTarget);
  });
  $('#training-off').addEventListener('click', (e) => postFeature('training', { enabled: false }, e.currentTarget));
  $('#h3guides-download').addEventListener('click', (e) => downloadH3Guides(e.currentTarget));
  initWizard();
}

// The tab itself is always there since 17 Oct 2026: its Caption half needs no
// TrainFlow, and the people most likely to want captions are the ones who
// train somewhere else. Only the Train half depends on TrainFlow being
// connected and on the "train" grant, so that is what hides.
let TRAINING_ON = null;
export function paintLoraTab(enabled) {
  if (typeof enabled === 'boolean') TRAINING_ON = enabled;
  const train = $('#lora-mode button[data-mode="train"]');
  const caption = $('#lora-mode button[data-mode="caption"]');
  if (!train || !caption) return;
  // CAN_TRAIN, not just "signed in": the Train half is empty without it,
  // because the TrainFlow panel itself stays hidden (loadLoraTab). Caption
  // has its own grant since 17 Oct 2026; the server checks it on every call.
  const canTrain = TRAINING_ON !== false && CAN_TRAIN;
  const canCaption = CAN_CAPTION;
  train.hidden = !canTrain;
  caption.hidden = !canCaption;
  // A switch with one side is just a label; drop it and that side is the tab.
  $('#lora-mode').hidden = !(canTrain && canCaption);
  // Neither half: no tab, rather than a tab that can only say no.
  const tab = $('.main-tab[data-tab="lora"]');
  if (tab) tab.hidden = !canTrain && !canCaption;
  if (!canTrain && loraMode === 'train' && canCaption) setLoraMode('caption');
  if (!canCaption && loraMode === 'caption' && canTrain) setLoraMode('train');
}

// ── The setup wizard (4 Oct 2026) ──
// The Setup panel one step at a time. Each section step borrows that
// section's element from the panel and puts it back on the way out, so the
// panel's own handlers do all the work and there is one copy of each control.
const WIZARD = { steps: [], at: 0 };
const WIZARD_LABELS = {
  llm: 'LLM server',
  network: 'Who can connect',
  taggers: 'Image taggers',
  comfyui: 'Render pictures',
  training: 'LoRA training',
  h3guides: 'MiniMax H3 guides',
};

function wizardSection(name) {
  return document.querySelector(`.setup-sec[data-sec="${name}"]`);
}

/** Put every borrowed section back where it lives in the Setup panel. */
function returnWizardSections() {
  for (const sec of document.querySelectorAll('#wizard-slot .setup-sec')) {
    const home = sec._home;
    if (home) home.parent.insertBefore(sec, home.next);
  }
}

export function openWizard() {
  $('#backend-modal').hidden = true;
  WIZARD.steps = ['welcome'];
  WIZARD.at = 0;
  $('#wizard-modal').hidden = false;
  loadNetwork();
  loadTaggers();
  loadFeatureSetup();
  // Fill the LLM step the way the panel does, testing a saved address at once.
  fetch('/api/admin/models/backend')
    .then((r) => (r.ok ? r.json() : null))
    .then((info) => {
      if (!info) return;
      $('#backend-select').value = info.backend || 'ollama';
      $('#backend-url').value = info.base_url || '';
      $('#backend-modal').dataset.currentModel = info.model || '';
      if (info.base_url && info.backend !== 'mock') testBackend();
    })
    .catch(() => {});
  showWizardStep();
}

function closeWizard() {
  returnWizardSections();
  $('#backend-save').hidden = false;
  $('#wizard-modal').hidden = true;
}

function showWizardStep() {
  returnWizardSections();
  const step = WIZARD.steps[WIZARD.at];
  const isSection = Boolean(WIZARD_LABELS[step]);
  for (const el of document.querySelectorAll('#wizard-modal .wizard-step')) {
    el.hidden = el.dataset.step !== (isSection ? 'section' : step);
  }
  if (isSection) {
    const sec = wizardSection(step);
    sec._home ??= { parent: sec.parentNode, next: sec.nextSibling };
    $('#wizard-slot').append(sec);
  }
  if (step === 'done') paintWizardSummary();

  // The panel's Save button is the wizard's Next on the LLM step.
  $('#backend-save').hidden = step === 'llm';
  const last = WIZARD.at === WIZARD.steps.length - 1 && step === 'done';
  $('#wizard-back').hidden = WIZARD.at === 0 || last;
  // The LLM step cannot be skipped: without it nothing works.
  $('#wizard-skip').hidden = !isSection || step === 'llm';
  $('#wizard-next').textContent = last ? 'Start using PromptForge' : step === 'llm' ? 'Save and continue' : 'Next';

  const dots = $('#wizard-dots');
  dots.replaceChildren();
  // On the welcome step the route is not chosen yet, so it is one dot.
  const total = WIZARD.steps.length > 1 ? WIZARD.steps.length : 1;
  for (let i = 0; i < total; i++) {
    const d = document.createElement('span');
    if (i <= WIZARD.at) d.className = 'on';
    dots.append(d);
  }
}

function paintWizardSummary() {
  const rows = [];
  const row = (label, text) => rows.push(`<p class="wizard-summary-row"><strong>${escHtml(label)}</strong> — ${escHtml(text)}</p>`);
  const model = $('#backend-modal').dataset.currentModel;
  row('Prompt writing', model ? `ready, default model ${model}` : 'ready');
  row('Who can connect', $('#network-remote').checked ? 'other devices too' : 'only this PC');
  const h = FEATURE_STATE.h3guides;
  row('MiniMax H3 guides', h?.installed ? 'downloaded' : 'not downloaded — H3 runs in a reduced mode');
  const taggers = $('#tagger-rows').textContent;
  const ready = (taggers.match(/✓ ready/g) ?? []).length;
  const busy = /downloading/.test(taggers);
  row('Image taggers', busy ? 'downloading — they switch on by themselves when done' : ready ? `${ready} ready` : 'off');
  const c = FEATURE_STATE.comfyui;
  row('Render pictures', c?.enabled || c?.saved?.enabled ? 'on' : 'off');
  const t = FEATURE_STATE.training;
  row('LoRA training', t?.enabled ? 'connected' : 'off');
  $('#wizard-summary').innerHTML = rows.join('');
  const restart =
    Boolean(c?.restart_needed) || Boolean(h?.restart_needed) || /Restart PromptForge/.test($('#network-message').textContent);
  featureMessage('#wizard-restart', restart ? 'Restart PromptForge once so every choice takes effect.' : '');
}

async function wizardNext({ skip = false } = {}) {
  const step = WIZARD.steps[WIZARD.at];
  if (step === 'welcome') {
    WIZARD.steps = [
      'welcome',
      'llm',
      'network',
      // Asked whenever they are not on this machine yet: H3 is part of prompt
      // writing, which is always on, so this is not an optional extra.
      ...(FEATURE_STATE.h3guides?.installed ? [] : ['h3guides']),
      ...($('#wizard-want-taggers').checked ? ['taggers'] : []),
      ...($('#wizard-want-comfyui').checked ? ['comfyui'] : []),
      ...($('#wizard-want-training').checked ? ['training'] : []),
      'done',
    ];
  } else if (step === 'llm' && !skip) {
    const btn = $('#wizard-next');
    btn.disabled = true;
    const saved = await saveBackend();
    btn.disabled = false;
    if (!saved) return;
  } else if (step === 'done') {
    closeWizard();
    refreshStatus();
    return;
  }
  WIZARD.at = Math.min(WIZARD.at + 1, WIZARD.steps.length - 1);
  showWizardStep();
}

function initWizard() {
  $('#wizard-next').addEventListener('click', () => wizardNext());
  $('#wizard-skip').addEventListener('click', () => wizardNext({ skip: true }));
  $('#wizard-back').addEventListener('click', () => {
    WIZARD.at = Math.max(0, WIZARD.at - 1);
    showWizardStep();
  });
  $('#wizard-rerun').addEventListener('click', openWizard);
  // Never a trap: a first run closed early opens again on the next load,
  // because the server still says setup is needed.
  document.addEventListener('keydown', (e) => {
    if (e.key === 'Escape' && !$('#wizard-modal').hidden) closeWizard();
  });
}

function initAccountsPanel() {
  const modal = $('#accounts-modal');
  $('#btn-accounts').addEventListener('click', () => {
    modal.hidden = false;
    refreshAccounts();
    refreshModelRequests();
    refreshTagDb();
  });
  initTagDbPanel();
  initRequestsPanel();
  initUsagePanel();
  $('#accounts-close').addEventListener('click', () => { modal.hidden = true; });
  modal.addEventListener('click', (e) => { if (e.target === modal) modal.hidden = true; });
  document.addEventListener('keydown', (e) => {
    if (e.key === 'Escape' && !modal.hidden) modal.hidden = true;
  });

  // Delegated: the rows are rebuilt on every refresh.
  $('#accounts-list').addEventListener('click', async (e) => {
    const copyBtn = e.target.closest('button[data-copy]');
    if (copyBtn) {
      navigator.clipboard.writeText(copyBtn.dataset.copy).then(
        () => toast('Password copied'),
        () => toast('Could not copy — select it by hand')
      );
      return;
    }
    const btn = e.target.closest('button[data-act]');
    if (!btn) return;
    if (btn.dataset.act === 'dismiss-temp') return refreshAccounts();
    const { act, user } = btn.dataset;
    if (act === 'deny' && !confirm(`Block ${user}? They will not be able to sign in.`)) return;
    // Remove is the one irreversible action here, and it takes the person's
    // saved prompt library with it — name them, then say that.
    if (
      act === 'remove' &&
      !confirm(
        `Are you sure you want to remove ${user}?\n\n` +
          `This deletes their account AND every prompt they have saved. It cannot be undone.\n\n` +
          `To block them without deleting anything, use Revoke access instead.`
      )
    ) {
      return;
    }
    if (act === 'reset') {
      const self = user === ME?.user?.username;
      const warning = self
        ? `Reset your own password?\n\nYou will be signed out immediately and have to sign back in with the new one.`
        : `Reset the password for ${user}?\n\nTheir current password stops working straight away, and they will be signed out. You will get a new one to send them.`;
      if (!confirm(warning)) return;
    }

    // grant and ungrant are the same route with a different body, because the
    // permission being toggled is data rather than a verb — a second grant
    // later is a string, not two more endpoints.
    const granting = act === 'grant' || act === 'ungrant';
    const grant = btn.dataset.grant ?? 'offload';
    const GRANT_ASK = {
      offload:
        `Let ${user} offload models?\n\n` +
        `They will be able to drop any model out of VRAM, including one somebody else is generating with. That request finishes first, and the next one reloads the model.`,
      train:
        `Let ${user} train LoRAs?\n\n` +
        `They get Tab 2 and TrainFlow, which reads and writes whatever paths are typed into it. ` +
        `Only grant this once TrainFlow runs as a box user that cannot reach anything but its own folders.`,
      render: `Let ${user} render pictures?\n\nTheir renders use the same graphics cards as everybody else's.`,
      caption: `Let ${user} caption LoRA pictures?\n\nThey get the Caption half of LoRA Training, but not Train.`,
    };
    if (act === 'grant' && !confirm(GRANT_ASK[grant] ?? `Grant "${grant}" to ${user}?`)) {
      return;
    }

    btn.disabled = true;
    try {
      const res = await rawFetch(
        `/api/admin/users/${encodeURIComponent(user)}/${granting ? 'grant' : act}`,
        granting
          ? {
              method: 'POST',
              headers: { 'content-type': 'application/json' },
              body: JSON.stringify({ grant, on: act === 'grant' }),
            }
          : { method: 'POST' }
      );
      const data = await res.json().catch(() => ({}));
      if (!res.ok) {
        toast(data.message ?? 'Failed');
      } else if (act === 'reset') {
        // Shown once and never again — it is not stored anywhere. Rendered
        // into the row rather than a toast for exactly that reason: a toast
        // vanishes on a timer and this has to survive being copied.
        showTemporaryPassword(user, data.password);
        return;
      } else if (granting) {
        // The person's own page reads its permissions at sign-in, so a grant
        // handed out while they are looking at the app appears on their next
        // reload. Said here rather than left to be noticed.
        const what = { train: 'train LoRAs', render: 'render pictures' }[grant] ?? 'offload models';
        toast(act === 'grant' ? `${user} can ${what} — on their next page load` : `${user} can no longer ${what}`);
      } else {
        toast(act === 'remove' ? `${user} removed` : `${user}: ${data.user?.status}`);
      }
    } finally {
      if (act !== 'reset') refreshAccounts();
    }
  });

}

// init() builds the whole app and must run exactly once — a second sign-in in
// the same tab (after a session ends and is renewed) must not mount every
// template and event listener a second time.
let appStarted = false;

/**
 * Is this a different person from the last one signed in on this browser?
 * Then what the last one left goes: signing out clears it, but a session that
 * simply ended does not, and the next person was shown their brief and chats.
 */
function newPerson(username) {
  try {
    const last = localStorage.getItem('promptforge:person');
    localStorage.setItem('promptforge:person', username);
    if (!last || last === username) return false;
    forgetWork({ newPerson: true });
    sessionStorage.clear();
    return true;
  } catch { return false; /* storage off: nothing was kept either */ }
}

export async function startApp(user) {
  // The page still holds the last person's work: start it again, clean.
  if (user?.username && newPerson(user.username) && appStarted) return location.reload();
  // ME has to track the *current* identity, not just whatever /api/auth/me
  // said at boot. The 401 interceptor keys off it, so leaving it stale after
  // a sign-in means a revoked session silently does nothing instead of
  // putting the wall back.
  setMe({ ...(ME ?? {}), authenticated: true, user });
  applyIdentity(user);
  $('#auth-wall').hidden = true;
  if (!appStarted) {
    appStarted = true;
    await init();
  }
}

// The wall is visible in the markup rather than shown from here: app.js is a
// module and therefore deferred, so anything switched on at this point has
// already let the app render behind it for a frame.
export async function boot() {
  // First, before anything renders. The login wall is in the markup rather
  // than switched on by script, so it is already on screen — and it is the
  // one surface that has to be readable before any account is known. i18n
  // falls back to this browser's last choice, then to the browser's own
  // language list, for exactly that moment.
  startI18n();

  initAccountsPanel();
  initBackendPanel();
  initMonitoringButton();
  initRandomizer();
  initPasswordPanel();
  $('#auth-form').addEventListener('submit', submitAuth);
  $('#auth-toggle').addEventListener('click', (e) => {
    const btn = e.target.closest('button[data-mode]');
    if (btn) setAuthMode(btn.dataset.mode);
  });
  $('#auth-pending-back').addEventListener('click', () => showWall('login'));

  try {
    setMe(await rawFetch('/api/auth/me').then((r) => r.json()));
  } catch (err) {
    showWall('login', `Cannot reach the server — ${err.message}`);
    return;
  }

  // A server running with accounts disabled has no one to be; boot straight
  // into the app the way it behaved before accounts existed.
  if (!ME.auth_enabled || ME.authenticated) {
    return startApp(ME.user ?? null);
  }
  showWall('login');
}
