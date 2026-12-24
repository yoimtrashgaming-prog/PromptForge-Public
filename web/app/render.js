// Rendering a finished prompt: pictures and songs.
import { chatRenderModels } from './chat.js';
import { $, currentModel, fillSelect, lastResult, toast } from './core.js';
import { isReplacing, pictureAway, saveSoon } from './keep.js';
import { flagTab, readSessionHistory, renderSessionHistory, writeSessionHistory } from './generate.js';
import { USER_HEADER } from './library.js';
import { CAN_RENDER, IS_OWNER } from './status.js';

// ── render from PromptForge ──────────────────────────────────
//
// Stages 1-2 of docs/render-plan.md: the finished prompt goes to ComfyUI on
// the server through the model's own workflow and the picture comes back here.
// Everything — whether a model can render, its presets, the sampler lists,
// the sizes, the model files, LoRAs and their triggers — comes from
// GET /api/render/options. Nothing here names a model.

export let renderOptions = null;   // GET /api/render/options for renderModel(), or null
export let renderSettings = null;  // what the next render sends, per model
export let renderAbort = null;     // the running render's AbortController
// The running render: { key, result, label, controller, status, bar, preview,
// ended }. It belongs to the model it was started on and goes on when you look
// at another one; only that model's page shows it (paintJob).
let renderJob = null;
export let lastRender = null;      // { id, url, model, settings, ms }
// Bumped on every model switch, so options that arrive for a model the person
// has already left are thrown away rather than painted under the wrong name.
export let renderEpoch = 0;

// Chat's Render button (30 Nov 2026) opens this same pop-out for a model of
// its own while the Prompt tab keeps its own: the model the pop-out is about
// is this one while it is set, else the Prompt tab's. See openChatRender.
export let renderModelOverride = null;
const renderModel = () => renderModelOverride ?? currentModel;

// Workflows other people uploaded that wait for the owner (from the status
// poll; always 0 for anyone else). Shown on the two buttons that lead to the
// approval list, and announced once when a new one arrives.
let renderPending = 0;
export function setRenderPending(n) {
  const count = Number(n) || 0;
  if (count > renderPending && IS_OWNER) {
    toast(`${count} uploaded workflow${count === 1 ? '' : 's'} waiting for you in Render models`);
  }
  renderPending = count;
  const tag = count ? ` · ${count} waiting` : '';
  const settings = $('#btn-render-settings');
  if (settings) settings.textContent = `⚙ Settings${tag}`;
  const manage = $('#btn-render-manage');
  if (manage) manage.textContent = count ? `Manage models… (${count} waiting)` : 'Manage models…';
}

// Settings are kept per model AND per workflow (stage 3): two workflows for
// one model rarely want the same steps. The starter keeps the old key, so
// what people saved before stage 3 is still there.
const RENDER_SETTINGS_KEY = (model, workflow) =>
  workflow ? `promptforge:render:${model}:${workflow}` : `promptforge:render:${model}`;
// Which workflow was picked last, per model.
const RENDER_WORKFLOW_KEY = (model) => `promptforge:render-workflow:${model}`;
const RENDER_FIELDS = ['steps', 'cfg', 'sampler', 'scheduler', 'model_file'];

export function readRenderPrefs(model, workflow) {
  try {
    return JSON.parse(localStorage.getItem(RENDER_SETTINGS_KEY(model, workflow)) ?? 'null');
  } catch {
    return null;
  }
}

export function saveRenderPrefs() {
  if (!renderOptions || !renderSettings) return;
  // The Aspect is kept with the rest since 16 Nov 2026: it lives here now,
  // not in the builder.
  try {
    localStorage.setItem(RENDER_SETTINGS_KEY(renderOptions.model, renderOptions.workflow_id), JSON.stringify(renderSettings));
  } catch {
    /* a private window; the settings still apply until reload */
  }
}

export function rememberWorkflow(model, id) {
  try {
    if (id) localStorage.setItem(RENDER_WORKFLOW_KEY(model), id);
    else localStorage.removeItem(RENDER_WORKFLOW_KEY(model));
  } catch {
    /* per-tab only, then */
  }
}

export function pickedWorkflow(model) {
  try {
    return localStorage.getItem(RENDER_WORKFLOW_KEY(model)) || null;
  } catch {
    return null;
  }
}

/** The model's presets, then your own, as one list the selects index into. */
export function allPresets() {
  return [
    ...(renderOptions?.presets ?? []),
    ...(renderOptions?.my_presets ?? []).map((p) => ({ ...p, mine: true, label: `Mine: ${p.name}` })),
  ];
}

/** The builder's own Aspect control, which the render size follows. */
function builderAspect() {
  // Only MOSS Layout JSON shows one (its Canvas); a hidden one is not a choice.
  const el = $('[data-bind="aspect_ratio"]');
  return el && !el.closest('[hidden]') ? el.value : '';
}

/** Width × height for the current settings: the aspect at the chosen tier, or the workflow's size. */
function renderSize() {
  const o = renderOptions;
  const s = renderSettings;
  const size = o?.sizes?.[s?.aspect]?.[s?.tier];
  return size ?? { width: o?.defaults.width, height: o?.defaults.height };
}

const fitsCap = (size) => size && size.width * size.height <= renderOptions.caps.max_megapixels * 1e6;

/**
 * The text that goes to ComfyUI, from the CLEANED result (the done event),
 * never the stream. Positive = the first segment that is neither the
 * negative nor an explanation; the negative segment when the model wrote one.
 * The server assembles the rest (prefix, LoRA triggers, which negative).
 */
function renderTexts() {
  const segs = lastResult?.segments ?? [];
  const meta = new Set(currentModel?.meta_segments ?? []);
  const neg = segs.find((s) => /^negative prompt$/i.test(s.label));
  const pos = segs.find((s) => s !== neg && !meta.has(s.label) && String(s.body ?? '').trim());
  return {
    positive: String(pos?.body ?? '').trim(),
    negativeSegment: renderOptions?.has_negative ? String(neg?.body ?? '').trim() : '',
  };
}

/** The picked model file's own preset, or {}. */
function currentFilePreset() {
  const file = renderSettings?.model_file ?? renderOptions?.defaults.model_file;
  return renderOptions?.model_files?.find((f) => f.file === file) ?? {};
}

/** Trigger words of the LoRAs switched on, in row order. */
function activeTriggers() {
  return (renderSettings?.loras ?? [])
    .filter((l) => l.on && l.file)
    .flatMap((l) => renderOptions.loras?.find((x) => x.file === l.file)?.triggers ?? []);
}

/** Pick a model file and load its own preset — the most specific one wins. */
export function applyFilePreset(file) {
  renderSettings.model_file = file;
  const p = renderOptions.model_files?.find((f) => f.file === file) ?? {};
  for (const k of ['steps', 'cfg', 'sampler', 'scheduler']) if (p[k] !== undefined) renderSettings[k] = p[k];
}

/** Index of the preset the settings match, or -1 for "Custom". */
export function matchingPreset() {
  return allPresets().findIndex((p) =>
    RENDER_FIELDS.every((k) => p[k] === undefined || p[k] === renderSettings[k])
  );
}

export function applyPreset(i) {
  const p = allPresets()[i];
  if (!p) return;
  // A preset naming a file loads that file's own settings first, then its own
  // values on top: a model preset is chosen on purpose, so it has the last word.
  if (p.model_file) applyFilePreset(p.model_file);
  for (const k of RENDER_FIELDS) if (p[k] !== undefined) renderSettings[k] = p[k];
}

function fillPresetSelect(sel) {
  if (!sel || !renderOptions) return;
  const at = matchingPreset();
  const list = allPresets();
  const names = list.map((p, i) => i);
  fillSelect(sel, at === -1 ? [...names, 'custom'] : names, at === -1 ? 'custom' : at, (v) =>
    v === 'custom' ? 'Custom' : list[v].label ?? list[v].name
  );
}

function renderSummaryText() {
  const s = renderSettings;
  const { width, height } = renderSize();
  return [
    renderOptions.workflow,
    s.model_file ? s.model_file.replace(/\.safetensors$/, '') : null,
    `${s.steps} steps`,
    `CFG ${s.cfg}`,
    `${s.sampler} / ${s.scheduler}`,
    `${width}×${height}`,
    s.seed_mode === 'random' ? 'seed random' : `seed ${s.seed}${s.seed_mode === 'increment' ? ' +1' : ''}`,
    (() => {
      const n = (s.loras ?? []).filter((l) => l.on && l.file).length;
      return n ? `${n} LoRA${n === 1 ? '' : 's'}` : null;
    })(),
  ].filter(Boolean).join(' · ');
}

/** Show LoRAs for every model, not just the ones that match. Per tab. */
export let renderLoraAll = false;

/** The LoRA rows: on, file, strength, remove; triggers underneath. */
function paintLoraRows() {
  const o = renderOptions;
  const host = $('#render-loras');
  $('#render-loras-field').hidden = !o.loras;
  if (!o.loras) return;
  host.innerHTML = '';
  const rows = renderSettings.loras;
  if (!rows.length) {
    const none = document.createElement('div');
    none.className = 'field-note';
    const matching = o.loras.filter((l) => l.matches).length;
    none.textContent = o.loras.length
      ? `None added. ${matching} of ${o.loras.length} installed LoRA${o.loras.length === 1 ? '' : 's'} match this model.`
      : 'No LoRAs installed in ComfyUI.';
    host.append(none);
  }
  rows.forEach((row, i) => {
    const el = document.createElement('div');
    el.className = 'render-lora';
    el.dataset.i = String(i);
    const on = document.createElement('input');
    on.type = 'checkbox';
    on.checked = row.on;
    on.dataset.k = 'on';
    on.title = 'Use this LoRA';
    const sel = document.createElement('select');
    sel.dataset.k = 'file';
    const offered = o.loras.filter((l) => renderLoraAll || l.matches || l.file === row.file).map((l) => l.file);
    fillSelect(sel, row.file ? offered : ['', ...offered], row.file, (f) =>
      f ? f.replace(/\.safetensors$/, '') + (o.loras.find((l) => l.file === f)?.matches ? '' : ' (other model)') : 'Pick a LoRA…'
    );
    const range = document.createElement('input');
    range.type = 'range';
    range.min = '-1';
    range.max = '2';
    range.step = '0.05';
    range.value = String(row.strength);
    range.dataset.k = 'strength';
    const val = document.createElement('span');
    val.className = 'val';
    val.textContent = Number(row.strength).toFixed(2);
    const del = document.createElement('button');
    del.className = 'ghost';
    del.type = 'button';
    del.textContent = '✕';
    del.title = 'Remove';
    del.dataset.k = 'remove';
    el.append(on, sel, range, val, del);
    const trig = o.loras.find((l) => l.file === row.file)?.triggers ?? [];
    if (trig.length) {
      const t = document.createElement('div');
      t.className = 'render-lora-trig';
      t.textContent = `Trigger words, added when on: ${trig.join(', ')}`;
      el.append(t);
    }
    host.append(el);
  });
  $('#btn-render-add-lora').disabled = rows.length >= o.max_loras;
  $('#render-lora-all').checked = renderLoraAll;
}

/** Repaint the compact section and, when open, the pop-out, from renderSettings. */
export function paintRender() {
  const section = $('#render-section');
  if (!section) return;
  if (!renderOptions) {
    section.hidden = true;
    return;
  }
  section.hidden = false;
  fillPresetSelect($('#render-preset'));
  $('#render-summary').textContent = renderSummaryText();
  const tooBig = !fitsCap(renderSize());
  const waiting = renderOptions.runnable === false;
  $('#btn-render').disabled = Boolean(renderAbort) || !lastResult?.segments?.length || isReplacing() || tooBig || waiting;
  // Another model's picture is on the card: say whose, rather than a grey button.
  const away = renderJob && !here(renderJob);
  $('#btn-render').textContent = away ? `Rendering ${renderJob.label}…` : 'Render';
  $('#btn-render').title = waiting
    ? 'This workflow is waiting for the owner to approve it'
    : tooBig ? 'Over the size cap — pick a lower resolution in Settings' : '';
  if (!$('#render-modal').hidden) paintRenderModal();
}

export function paintRenderModal() {
  const o = renderOptions;
  const s = renderSettings;
  const chatMode = Boolean(renderModelOverride);
  $('#render-modal').classList.toggle('chat-mode', chatMode);
  $('#render-modal-title').textContent = chatMode ? 'Render settings for chat' : `Render settings · ${currentModel?.label ?? ''}`;
  const chatPick = $('#render-chat-model');
  if (chatPick) {
    const models = chatRenderModels();
    fillSelect(chatPick, models.map((m) => m.key), renderModelOverride?.key ?? '', (k) => models.find((m) => m.key === k)?.label ?? k);
  }
  fillSelect($('#render-workflow'), o.workflows.map((w) => w.id ?? ''), o.workflow_id ?? '', (id) => {
    const w = o.workflows.find((x) => (x.id ?? '') === id);
    return w.approved ? w.name : `${w.name} (waiting for approval)`;
  });
  const wnote = $('#render-workflow-note');
  wnote.hidden = o.runnable !== false;
  wnote.textContent = 'This workflow is waiting for the owner to approve it. You can set it up now; it renders once approved.';
  $('#btn-render-delete-workflow').hidden = !o.workflow_id;
  fillPresetSelect($('#render-modal-preset'));
  $('#render-delete-preset').hidden = !allPresets()[matchingPreset()]?.mine;
  $('#btn-render-manage').hidden = !IS_OWNER;

  const strip = (f) => String(f).replace(/\.safetensors$/, '');
  const files = (o.model_files ?? []).map((f) => f.file);
  fillSelect($('#render-model-file'), files, s.model_file ?? o.defaults.model_file, strip);
  $('#render-model-file').disabled = files.length < 2;
  $('#render-te-field').hidden = !o.text_encoders?.length;
  fillSelect($('#render-text-encoder'), o.text_encoders ?? [], s.text_encoder, strip);
  $('#render-vae-field').hidden = !o.vaes?.length;
  fillSelect($('#render-vae'), o.vaes ?? [], s.vae, strip);
  const fp = currentFilePreset();
  $('#render-file-note').textContent =
    [
      files.length < 2 ? (IS_OWNER ? 'Add more model files with Manage models.' : null) : 'Picking a model file loads its own settings.',
      fp.prefix ? `This file adds "${fp.prefix}" in front of the prompt.` : null,
      fp.negative ? 'This file has its own negative.' : null,
    ].filter(Boolean).join(' ');
  paintLoraRows();

  const aspects = renderModel()?.aspect_ratios ?? [];
  fillSelect($('#render-aspect'), aspects, s.aspect, (a) => (o.sizes?.[a]?.native ? a : `${a} (workflow size)`));
  const tiers = ['native', ...o.tiers];
  fillSelect($('#render-tier'), tiers, s.tier, (t) => {
    const z = o.sizes?.[s.aspect]?.[t];
    const name = t === 'native' ? 'Native' : `${t}p`;
    if (!z) return t === 'native' ? `Workflow · ${o.defaults.width}×${o.defaults.height}` : `${name} (needs an aspect)`;
    return `${name} · ${z.width}×${z.height}${fitsCap(z) ? '' : ' (over the cap)'}`;
  });
  for (const opt of $('#render-tier').options) {
    const z = o.sizes?.[s.aspect]?.[opt.value];
    opt.disabled = opt.value !== 'native' && (!z || !fitsCap(z));
  }
  $('#render-seed').value = s.seed;
  $('#render-seed').disabled = s.seed_mode === 'random';
  $('#render-seed-mode').value = s.seed_mode;
  const { width, height } = renderSize();
  $('#render-sizeline').textContent =
    `→ ${width} × ${height}` +
    (s.tier === 'native' || !o.sizes?.[s.aspect]?.[s.tier]
      ? ' (the workflow’s own pixel count)'
      : ` (short side ${s.tier}p, multiples of 16)`) +
    (fitsCap({ width, height }) ? '' : ' — over this server’s cap');
  $('#render-steps').value = s.steps;
  $('#render-steps').max = o.caps.max_steps;
  $('#render-cfg').value = s.cfg;
  fillSelect($('#render-sampler'), o.samplers, s.sampler);
  fillSelect($('#render-scheduler'), o.schedulers, s.scheduler);
  $('#render-caps').textContent =
    `Sampler and scheduler lists come from ComfyUI itself${o.running ? '' : ' (as last seen; it is asleep)'}. ` +
    `Server caps: ${o.caps.max_steps} steps, ~${o.caps.max_megapixels} MP.`;

  // The parts in the order the server joins them. Tags already in the prompt
  // are not repeated on a tag model; the server does that, so the preview
  // says so rather than pretending to.
  const { positive, negativeSegment } = renderTexts();
  const sent = $('#render-sent');
  sent.innerHTML = '';
  const line = (label, text) => {
    const b = document.createElement('b');
    b.textContent = `[${label}] `;
    sent.append(b, document.createTextNode(`${text}\n`));
  };
  if (fp.prefix) line('model-file prefix', fp.prefix);
  const trig = activeTriggers();
  if (trig.length) line('LoRA trigger', trig.join(', '));
  line('PromptForge', positive || '(generate a prompt first)');
  // The negative box: filled automatically, then the person's to change.
  $('#render-negative-field').hidden = !o.has_negative;
  if (o.has_negative) {
    const auto = autoNegative(negativeSegment, fp);
    const box = $('#render-negative');
    // Not while they are typing in it: rewriting a focused box moves the caret.
    if (document.activeElement !== box) box.value = currentNegative(negativeSegment, fp);
    $('#render-negative-note').textContent =
      renderNegativeEdit === null ? `Filled with ${auto.source}. Change it as you like.` : 'Your own edit; it is sent as it is.';
    $('#render-negative-auto').hidden = renderNegativeEdit === null;
  }

  if (!o.has_negative) line('negative', `${currentModel?.label ?? 'This model'} takes no negative`);
  else line(renderNegativeEdit === null ? `negative, ${autoNegative(negativeSegment, fp).source}` : 'negative, your edit',
    currentNegative(negativeSegment, fp) || '(empty)');
  if (o.tag_model && (fp.prefix || trig.length)) {
    sent.append(document.createTextNode('(Tags already in the prompt are not added twice.)'));
  }
}

// The negative the box holds: null while it follows the automatic one, the
// person's text once they edit it. Reset on a new prompt or model switch
// (clearRenderResult), so an edit made for one picture never rides along to
// a different one. Owner's call, 4 Oct 2026.
export let renderNegativeEdit = null;

/** The good basic negative: what the model wrote, else the model file's, else the model's basic one. */
function autoNegative(negativeSegment, fp) {
  if (negativeSegment) return { text: negativeSegment, source: 'the negative the model wrote' };
  if (fp?.negative) return { text: fp.negative, source: 'this model file’s own negative' };
  return { text: renderOptions?.defaults.negative ?? '', source: 'the model’s basic negative' };
}

function currentNegative(negativeSegment, fp) {
  return renderNegativeEdit ?? autoNegative(negativeSegment, fp).text;
}

/**
 * Forget the picture and any progress. On Clear and a new generation, which
 * also stop this model's running render: its prompt is gone. A model switch
 * (`keepJob`) only takes it off the screen, and another model's is never
 * touched.
 */
export function clearRenderResult({ keepJob = false } = {}) {
  if (!keepJob && renderJob && here(renderJob)) {
    renderAbort?.abort();
    renderAbort = null;
    renderJob = null;
  }
  lastRender = null;
  // A new prompt (or model) means a new automatic negative.
  renderNegativeEdit = null;
  const result = $('#render-result');
  if (result) result.hidden = true;
  const progress = $('#render-progress');
  if (progress) progress.hidden = true;
  paintRender();
}

/** Fetch what this model can render with. Hides the section when it cannot. */
export async function loadRenderOptions() {
  const epoch = ++renderEpoch;
  renderOptions = null;
  renderSettings = null;
  paintRender();
  const model = renderModel();
  if (!CAN_RENDER || !model?.can_render) return;
  let data;
  try {
    const wf = pickedWorkflow(model.key);
    const res = await fetch(
      `/api/render/options?model=${encodeURIComponent(model.key)}${wf ? `&workflow=${encodeURIComponent(wf)}` : ''}`,
      { headers: USER_HEADER }
    );
    data = await res.json();
    if (!res.ok) data = { available: false, message: data.message };
  } catch {
    return;
  }
  if (epoch !== renderEpoch) return;
  if (!data.available) {
    // Rendering switched off on this server: no section at all. A model whose
    // workflow does not load is a fault the owner should see, so it says so.
    if (data.message && IS_OWNER) console.warn(`[render] ${data.message}`);
    return;
  }
  renderOptions = data;
  // A remembered workflow the server no longer has (deleted, or refused by
  // the owner) came back as the starter; forget it.
  rememberWorkflow(data.model, data.workflow_id);
  const saved = readRenderPrefs(data.model, data.workflow_id) ?? {};
  renderSettings = {
    steps: data.defaults.steps,
    cfg: data.defaults.cfg,
    sampler: data.defaults.sampler,
    scheduler: data.defaults.scheduler,
    model_file: data.defaults.model_file ?? null,
    text_encoder: data.defaults.text_encoder ?? null,
    vae: data.defaults.vae ?? null,
    loras: [],
    tier: 'native',
    seed: Math.floor(Math.random() * 2 ** 32),
    seed_mode: 'random',
  };
  // The starter opens on the model's first preset; your own workflow opens on
  // its own values, which is the point of having uploaded it.
  if (!data.workflow_id && data.presets.length && !Object.keys(saved).length) applyPreset(0);
  for (const k of [...RENDER_FIELDS, 'text_encoder', 'vae', 'loras', 'tier', 'seed', 'seed_mode']) {
    if (saved[k] !== undefined && saved[k] !== null) renderSettings[k] = saved[k];
  }
  // A saved choice the server no longer offers falls back to the workflow's:
  // the owner may have removed a file, or a LoRA may have been deleted.
  if (!data.samplers.includes(renderSettings.sampler)) renderSettings.sampler = data.defaults.sampler;
  if (!data.schedulers.includes(renderSettings.scheduler)) renderSettings.scheduler = data.defaults.scheduler;
  if (!data.model_files?.some((f) => f.file === renderSettings.model_file)) renderSettings.model_file = data.defaults.model_file ?? null;
  if (!data.text_encoders?.includes(renderSettings.text_encoder)) renderSettings.text_encoder = data.defaults.text_encoder ?? null;
  if (!data.vaes?.includes(renderSettings.vae)) renderSettings.vae = data.defaults.vae ?? null;
  renderSettings.loras = (Array.isArray(renderSettings.loras) ? renderSettings.loras : [])
    .filter((l) => data.loras?.some((x) => x.file === l.file))
    .slice(0, data.max_loras ?? 8);
  // The Render panel owns the Aspect (16 Nov 2026): the saved one, else the
  // builder Canvas on a layout, else the model default (N/A = workflow size).
  // Chat's pop-out has no builder beside it, so no Canvas to follow.
  const aspects = model?.aspect_ratios ?? [];
  renderSettings.aspect = [saved.aspect, renderModelOverride ? null : builderAspect(), model?.default_aspect_ratio]
    .find((a) => a && aspects.includes(a)) ?? aspects[0] ?? '';
  paintRender();
}

function renderStatus(text) {
  $('#render-status').textContent = text;
}

/** One frame at a time from an SSE response, as [event, data]. */
export async function* sseFrames(res) {
  const reader = res.body.getReader();
  const dec = new TextDecoder();
  let buf = '';
  for (;;) {
    const { done, value } = await reader.read();
    if (done) return;
    buf += dec.decode(value, { stream: true });
    let i;
    while ((i = buf.indexOf('\n\n')) !== -1) {
      const frame = buf.slice(0, i);
      buf = buf.slice(i + 2);
      const ev = /^event: (.+)$/m.exec(frame);
      const da = /^data: (.+)$/m.exec(frame);
      if (ev && da) yield [ev[1], JSON.parse(da[1])];
    }
  }
}

const RENDER_PHASES = {
  starting: 'Starting ComfyUI — it sleeps when nobody renders…',
  freeing_llm: 'Unloading the LLM to make room on the card…',
  waiting: 'Queued in ComfyUI…',
  loading: 'Loading the model…',
  saving: 'Saving the picture…',
};

const here = (job) => currentModel?.key === job.key;

/** A running render or song on screen, when its model is the one showing. */
function paintJob(job, prefix = 'render') {
  if (!here(job)) return;
  if (!job.ended) $(`#${prefix}-result`).hidden = true;
  $(`#${prefix}-progress`).hidden = false;
  $(`#${prefix}-progress`).classList.toggle('ended', job.ended);
  $(`#${prefix}-status`).textContent = job.status;
  const bar = $(`#${prefix}-bar`);
  bar.parentElement.classList.toggle('indeterminate', job.bar == null);
  bar.style.width = job.bar == null ? '' : `${job.bar}%`;
  const pv = $(`#${prefix}-preview`);
  if (!pv) return;
  // The last render's preview must not sit under this one.
  pv.hidden = !job.preview;
  if (job.preview) pv.src = job.preview;
  else pv.removeAttribute('src');
}

/** Back on a model: what is still running for it, and the song it made. */
export function bringRendersBack() {
  if (renderJob) paintJob(renderJob);
  if (audioJob) paintJob(audioJob, 'audio-render');
  const song = lastResult && !(audioJob && here(audioJob)) ? songs.get(lastResult) : null;
  if (song) showAudioResult(song);
}

export async function startRender({ again = false } = {}) {
  if (renderAbort || !renderOptions || !lastResult?.segments?.length) return;
  const { positive, negativeSegment } = renderTexts();
  if (!positive) return toast('This result has no prompt to render');
  const s = renderSettings;
  if (again && lastRender) {
    s.seed = lastRender.settings.seed + 1;
  } else if (s.seed_mode === 'random') {
    s.seed = Math.floor(Math.random() * 2 ** 32);
  } else if (s.seed_mode === 'increment' && lastRender?.model === renderOptions.model) {
    s.seed = lastRender.settings.seed + 1;
  }
  saveRenderPrefs();
  const { width, height } = renderSize();
  const sessionId = lastResult.sessionId ?? null;
  const model = renderOptions.model;

  const controller = new AbortController();
  renderAbort = controller;
  const job = { key: currentModel.key, result: lastResult, label: currentModel.label, status: 'Sending…', bar: null, preview: null, ended: false };
  renderJob = job;
  // Nothing once it was cleared away; nothing while another model shows.
  const paint = () => { if (renderJob === job) paintJob(job); };
  $('#render-result').hidden = true;
  paint();
  paintRender();
  const t0 = Date.now();
  const secs = () => `${Math.round((Date.now() - t0) / 1000)} s`;
  // The clock ticks on its own. Events only arrive at phase changes, and a
  // cold Krea2 Raw spends 70 s loading between two of them — measured 3 Oct
  // 2026, the line sat at "Loading the model… 10 s" for over a minute.
  let phase = 'Sending…';
  const say = (text) => {
    phase = text;
    job.status = `${phase} ${secs()}`;
    paint();
  };
  const clock = setInterval(() => say(phase), 1000);

  let finished = false;
  try {
    const res = await fetch('/api/render', {
      method: 'POST',
      headers: { 'content-type': 'application/json', ...USER_HEADER },
      signal: controller.signal,
      body: JSON.stringify({
        model,
        workflow: renderOptions.workflow_id,
        positive,
        negative_segment: negativeSegment,
        // Exactly what the Negative box holds, edited or not.
        ...(renderOptions.has_negative ? { negative: currentNegative(negativeSegment, currentFilePreset()) } : {}),
        settings: {
          steps: s.steps,
          cfg: s.cfg,
          sampler: s.sampler,
          scheduler: s.scheduler,
          seed: s.seed,
          width,
          height,
          model_file: s.model_file,
          text_encoder: s.text_encoder,
          vae: s.vae,
          // Only the rows switched on and with a file picked go out.
          loras: s.loras.filter((l) => l.on && l.file).map((l) => ({ file: l.file, strength: l.strength })),
        },
      }),
    });
    if (!res.ok) {
      const err = await res.json().catch(() => ({ message: `HTTP ${res.status}` }));
      throw new Error(err.message);
    }
    for await (const [ev, data] of sseFrames(res)) {
      if (ev === 'queued') {
        say(`Waiting for the GPU — ${data.position || 0} ahead of you ·`);
      } else if (ev === 'status') {
        say(RENDER_PHASES[data.state] ?? 'Rendering…');
      } else if (ev === 'node') {
        // Which node ComfyUI is on, by the workflow's own name for it — the
        // stages its own window shows (loading the model, the text encoder,
        // the sampler, decoding). The bar restarts for each node with steps.
        say(`${data.name}…`);
      } else if (ev === 'progress') {
        job.bar = Math.round((100 * data.value) / Math.max(1, data.max));
        say(`${data.node ? `${data.node} · ` : ''}step ${data.value} of ${data.max} ·`);
      } else if (ev === 'preview') {
        job.preview = data.image;
        paint();
      } else if (ev === 'done') {
        clearInterval(clock);
        finished = true;
        if (here(job)) {
          lastRender = data;
          $('#render-progress').hidden = true;
          showRenderResult(data);
          saveSoon();
        } else {
          // Another model is showing: it waits under the prompt it was made
          // from. That one replaced meanwhile, it is in the session list only.
          const waits = pictureAway(job.key, job.result, data);
          toast(`Your ${job.label} picture is ready. It is ${waits ? `on ${job.label}` : 'in your session history'}.`);
        }
        flagTab('done');
        attachRenderToSession(sessionId, data);
      } else if (ev === 'error') {
        throw new Error(data.message);
      }
    }
    if (!finished) throw new Error('The connection closed before the picture arrived.');
  } catch (err) {
    clearInterval(clock);
    // Over: the line stays to say why, but "Rendering", the bar and a Cancel
    // with nothing to cancel do not.
    job.bar = 0;
    job.ended = true;
    job.status = controller.signal.aborted ? 'Cancelled.' : `Render failed: ${err.message}`;
    paint();
    if (renderJob === job && !here(job)) toast(`${job.label}: ${job.status}`);
  } finally {
    clearInterval(clock);
    if (renderAbort === controller) renderAbort = null;
    if (renderJob === job) renderJob = null;
    paintRender();
  }
}

export function showRenderResult(r) {
  const s = r.settings;
  $('#render-img').src = r.url;
  $('#render-img').onerror = () => {
    $('#render-result').hidden = true;
    $('#render-progress').hidden = false;
    renderStatus('That picture is gone from the server — renders are kept for a day.');
  };
  $('#render-open').href = r.url;
  const meta = $('#render-meta');
  meta.innerHTML = '';
  for (const line of [
    [s.model_file?.replace(/\.safetensors$/, ''), `${s.width}×${s.height}`].filter(Boolean).join(' · '),
    `${s.steps} steps · CFG ${s.cfg} · ${s.sampler} / ${s.scheduler} · seed ${s.seed}`,
    s.loras?.length ? `LoRA ${s.loras.map((l) => `${l.file.replace(/\.safetensors$/, '')} ${Number(l.strength).toFixed(2)}`).join(', ')}` : null,
    [r.ms ? `${(r.ms / 1000).toFixed(1)} s` : null, 'prompt + workflow saved in the PNG'].filter(Boolean).join(' · '),
    r.llm_unloaded ? 'The LLM was unloaded to make room.' : null,
  ].filter(Boolean)) {
    const div = document.createElement('div');
    div.textContent = line;
    meta.appendChild(div);
  }
  $('#render-result').hidden = false;
}

// ── Song render (YuE2) ───────────────────────────────────────
// The audio counterpart of the picture render above: the generated Style and
// Lyrics go to /api/render/audio, which streams the same event shape
// (queued / status / node / progress / done / error) back over SSE.
export let audioAbort = null;
let audioJob = null;            // like renderJob
const songs = new WeakMap();    // the prompt -> the song made from it

function audioStatus(text) {
  const el = $('#audio-render-status');
  if (el) el.textContent = text;
}

/** The generated Style and Lyrics, trimmed as the endpoint wants them. */
function audioTexts() {
  const body = (label) => lastResult?.segments?.find((s) => s.label === label)?.body ?? '';
  const style = body('Style').trim();
  const lyrics = body('Lyrics').trim();
  return { style, lyrics: lyrics.toLowerCase() === 'n/a' ? '' : lyrics };
}

/** Repaint the section: shown only for a model that renders audio, and the
    button follows the running render and the Style on screen. */
export function paintAudioRender() {
  const section = $('#audio-render-section');
  if (!section) return;
  // Every signed-in account, not just render-grant holders (owner, 11 Dec 2026).
  section.hidden = !currentModel?.can_render_audio;
  $('#btn-audio-render').disabled = Boolean(audioAbort) || !audioTexts().style || isReplacing();
}

/** Forget the song and any progress, by the same rules as clearRenderResult. */
export function clearAudioRender({ keepJob = false } = {}) {
  if (!keepJob && audioJob && here(audioJob)) {
    audioAbort?.abort();
    audioAbort = null;
    audioJob = null;
  }
  const progress = $('#audio-render-progress');
  if (progress) progress.hidden = true;
  const result = $('#audio-render-result');
  if (result) result.hidden = true;
  const player = $('#audio-render-player');
  if (player) {
    player.pause();
    player.removeAttribute('src');
    player.load();
  }
  paintAudioRender();
}

export async function startAudioRender({ again = false } = {}) {
  if (audioAbort || !lastResult?.segments?.length) return;
  const { style, lyrics } = audioTexts();
  if (!style) return toast('This result has no Style to render a song from');
  // A whole number in the Seed box sticks; "again" and an empty box roll.
  // Number('') is 0, so an empty box has to be caught before it becomes seed 0.
  const seedText = $('#audio-render-seed').value.trim();
  const seedInput = seedText === '' ? NaN : Number(seedText);
  const seed =
    !again && Number.isInteger(seedInput) && seedInput >= 0
      ? seedInput
      : Math.floor(Math.random() * 2 ** 32);
  const durInput = Number($('#audio-render-duration').value);
  const max_duration = Number.isFinite(durInput)
    ? Math.min(360, Math.max(10, Math.round(durInput)))
    : 180;
  const mode = $('#audio-render-mode').value;

  const controller = new AbortController();
  audioAbort = controller;
  const job = { key: currentModel.key, result: lastResult, label: currentModel.label, status: 'Sending…', bar: null, ended: false };
  audioJob = job;
  const paint = () => { if (audioJob === job) paintJob(job, 'audio-render'); };
  $('#audio-render-result').hidden = true;
  paint();
  paintAudioRender();
  const t0 = Date.now();
  const secs = () => `${Math.round((Date.now() - t0) / 1000)} s`;
  // As in startRender, the clock ticks on its own: events only arrive at
  // phase changes, and the line must not sit still between two of them.
  let phase = 'Sending…';
  const say = (text) => {
    phase = text;
    job.status = `${phase} ${secs()}`;
    paint();
  };
  const clock = setInterval(() => say(phase), 1000);

  let finished = false;
  try {
    const res = await fetch('/api/render/audio', {
      method: 'POST',
      headers: { 'content-type': 'application/json', ...USER_HEADER },
      signal: controller.signal,
      body: JSON.stringify({ model: currentModel.key, style, lyrics, seed, mode, max_duration }),
    });
    if (!res.ok) {
      const err = await res.json().catch(() => ({ message: `HTTP ${res.status}` }));
      throw new Error(err.message);
    }
    for await (const [ev, data] of sseFrames(res)) {
      if (ev === 'queued') {
        say(`Waiting for the GPU — ${data.position || 0} ahead of you ·`);
      } else if (ev === 'status') {
        say(data.state === 'saving' ? 'Saving the song…' : (RENDER_PHASES[data.state] ?? 'Rendering…'));
      } else if (ev === 'node') {
        say(`${data.name}…`);
      } else if (ev === 'progress') {
        job.bar = Math.round((100 * data.value) / Math.max(1, data.max));
        say(`${data.node ? `${data.node} · ` : ''}step ${data.value} of ${data.max} ·`);
      } else if (ev === 'done') {
        clearInterval(clock);
        finished = true;
        songs.set(job.result, data);
        if (here(job)) {
          $('#audio-render-progress').hidden = true;
          showAudioResult(data);
        } else toast(`Your ${job.label} song is ready. It is on ${job.label}.`);
        flagTab('done');
      } else if (ev === 'error') {
        throw new Error(data.message);
      }
    }
    if (!finished) throw new Error('The connection closed before the song arrived.');
  } catch (err) {
    clearInterval(clock);
    job.bar = 0;
    job.ended = true;
    job.status = controller.signal.aborted ? 'Cancelled.' : `Render failed: ${err.message}`;
    paint();
    if (audioJob === job && !here(job)) toast(`${job.label}: ${job.status}`);
  } finally {
    clearInterval(clock);
    if (audioAbort === controller) audioAbort = null;
    if (audioJob === job) audioJob = null;
    paintAudioRender();
  }
}

function showAudioResult(r) {
  const s = r.settings;
  const player = $('#audio-render-player');
  player.src = r.url;
  player.onerror = () => {
    $('#audio-render-result').hidden = true;
    $('#audio-render-progress').hidden = false;
    audioStatus('That song is gone from the server — renders are kept for a day.');
  };
  const dl = $('#btn-audio-render-download');
  dl.href = r.url;
  dl.download = `${currentModel?.key ?? 'song'}-${s.seed}.flac`;
  const meta = $('#audio-render-meta');
  meta.innerHTML = '';
  for (const line of [
    `Planning ${s.mode} · max ${s.max_duration} s · seed ${s.seed}`,
    r.ms ? `${(r.ms / 1000).toFixed(1)} s to render` : null,
    r.llm_unloaded ? 'The LLM was unloaded to make room.' : null,
  ].filter(Boolean)) {
    const div = document.createElement('div');
    div.textContent = line;
    meta.appendChild(div);
  }
  $('#audio-render-result').hidden = false;
}

/** A small JPEG of the picture for the session list; sessionStorage cannot hold the PNG. */
function renderThumb(url) {
  return new Promise((resolve) => {
    const img = new Image();
    img.onload = () => {
      const h = 128;
      const w = Math.max(1, Math.round((img.naturalWidth / img.naturalHeight) * h));
      const c = document.createElement('canvas');
      c.width = w;
      c.height = h;
      c.getContext('2d').drawImage(img, 0, 0, w, h);
      try {
        resolve(c.toDataURL('image/jpeg', 0.7));
      } catch {
        resolve(null);
      }
    };
    img.onerror = () => resolve(null);
    img.src = url;
  });
}

/** The render joins its prompt's session entry: the history shows them together. */
async function attachRenderToSession(sessionId, r) {
  if (!sessionId) return;
  const thumb = await renderThumb(r.url);
  const entries = readSessionHistory();
  const e = entries.find((x) => x.id === sessionId);
  if (!e) return;
  e.render = { id: r.id, url: r.url, model: r.model, settings: r.settings, ms: r.ms, thumb };
  writeSessionHistory(entries);
  renderSessionHistory();
}

// Another file cannot assign to a variable it imports, so those that need to call these.
export function setRenderModelOverride(value) { return (renderModelOverride = value); }
export function setRenderEpoch(value) { return (renderEpoch = value); }
export function setRenderOptions(value) { return (renderOptions = value); }
export function setRenderSettings(value) { return (renderSettings = value); }
export function setRenderNegativeEdit(value) { return (renderNegativeEdit = value); }
export function setRenderLoraAll(value) { return (renderLoraAll = value); }
export function setLastRender(value) { return (lastRender = value); }
