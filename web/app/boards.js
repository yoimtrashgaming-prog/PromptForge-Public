// The Benchmarks tab and the Pinboard.
import { $, $$, copyText, currentModel, fillSelect, modelsOfType, REGISTRY, toast } from './core.js';
import { adoptImageReference } from './image-reference.js';
import { USER_HEADER } from './library.js';
import { IS_OWNER } from './status.js';

// NOTE: this block sits at MODULE scope deliberately.
//
// It was first inserted inside init(), which made paintBenchmarkFrame
// invisible to applyAppearance — and applyAppearance calls it on every
// theme change. The ReferenceError was swallowed by loadAccount's catch,
// which returned null, which made fillAccountPanel bail at its first line.
// The symptom was an account panel of empty dropdowns with nothing in the
// console and nothing in the server log. Reported 5 Sep 2026.

// ── Benchmarks tab ───────────────────────────────────────────
//
// Reads the sheets server/benchmarks.mjs serves. Runs nothing: there is no
// button here that starts a generation, and that is deliberate — a benchmark
// run costs 27B time on a queue five people share, which is a different
// feature with a different price.
//
// The sheets are shown in an iframe rather than injected into the panel.
// p40-bench-2026-09-03.html was hand-written with its own stylesheet and
// twelve classes of bar chart, and inlining that would restyle the whole app.

/**
 * The palette handed to a sheet, by variable name.
 *
 * The sheets carry no colours of their own — see the note on STYLE in
 * server/benchmarks.mjs. These are copied from the live document, so whichever
 * of the seven themes is on is the one a sheet renders in, including the ones
 * that did not exist when the sheet was written.
 *
 * Copied rather than linked because a stylesheet cannot follow a `data-theme`
 * set on a DIFFERENT document's root: the iframe has its own <html>, and
 * themes.css keys off that attribute. Reading the computed values out of the
 * parent and writing them in as inline custom properties is the version that
 * needs no coordination between the two documents at all.
 */
const BENCH_VARS = [
  '--bg-deep', '--bg-base', '--bg-surface', '--bg-elevated', '--bg-input',
  '--border', '--border-light',
  '--text-primary', '--text-secondary', '--text-muted',
  '--accent', '--accent-dim', '--accent-glow', '--accent-glow-strong',
  '--accent-blue', '--accent-purple', '--accent-amber', '--accent-rose',
  '--on-accent', '--radius', '--radius-lg', '--mono', '--sans',
];

/**
 * Push the current palette into the sheet frame.
 *
 * Same-origin, so contentDocument is reachable; wrapped anyway, because a
 * frame mid-navigation throws and a benchmark sheet is not worth an exception
 * that stops the tab handler.
 */
export function paintBenchmarkFrame() {
  paintThemeInto($('#bench-frame'));
}

/**
 * The palette, font and text size into any same-origin frame: the benchmark
 * sheet, and the MOSS Layout Studio, whose stylesheet maps these variables
 * onto its own.
 */
export function paintThemeInto(frame) {
  const doc = (() => {
    try { return frame?.contentDocument ?? null; } catch { return null; }
  })();
  if (!doc?.documentElement) return;
  const from = getComputedStyle(document.documentElement);
  for (const name of BENCH_VARS) {
    const value = from.getPropertyValue(name).trim();
    if (value) doc.documentElement.style.setProperty(name, value);
  }
  // Light or dark, so the frame's own form controls and scrollbars match.
  doc.documentElement.style.colorScheme = from.colorScheme || 'dark';
  // data-theme as well, so a sheet that keys off it directly — p40-bench has
  // its own [data-theme="dark"] block — agrees with the variables it is given.
  // Text size the same way: it is a rule on body, not a variable.
  for (const attr of ['data-theme', 'data-textsize']) {
    const value = document.documentElement.getAttribute(attr);
    if (value) doc.documentElement.setAttribute(attr, value);
    else doc.documentElement.removeAttribute(attr);
  }
}

let benchLoaded = false;
let benchSheets = [];

// ── Tab 6: the pinboard ────────────────────────────────────────────────────
//
// A picture and the prompt that made it, uploaded by anybody and visible to
// everybody. The whole tab is two jobs: put a pair in, and take one back out
// into the builder.
//
// Taking one out reuses Tab 3's hand-off — `adoptImageReference` — rather
// than growing a second way to put a picture on a reference card. That path
// has been carrying cropped bytes from Image Analysis into Tab 1 since it
// shipped, and a shared picture is the same move from a different shelf.
//
// The saved prompt REPLACES the brief. The randomizer next door offers Add
// and Replace because a roll is something you bolt onto what you already
// wrote; this is the opposite — the saved prompt is the starting point and
// you edit it in the brief, which is the owner's call, 19 Sep 2026.
let sharedLoaded = false;
let sharedEntries = [];
let sharedLimits = { max_image_mb: 20, accepted_types: [], text_max: 20000 };

// The server's rule for turning a typed name into a filename, mirrored so the
// hint under the field can show what the file will actually be called. Kept
// deliberately identical to slugify() in server/sharedimages.mjs — the server
// is still the one that decides, and this only predicts.
function sharedSlug(name) {
  return String(name ?? '')
    .trim()
    .toLowerCase()
    .replace(/['’]/g, '')
    .replace(/[^a-z0-9]+/g, '-')
    .replace(/-{2,}/g, '-')
    .replace(/^-+|-+$/g, '')
    .slice(0, 64)
    .replace(/-+$/, '');
}

const SHARED_EXT = { 'image/png': '.png', 'image/jpeg': '.jpg', 'image/webp': '.webp' };

/**
 * Fill a "made with" selector from the registry, image models only.
 *
 * Built from REGISTRY rather than from three names written here — the rule
 * CLAUDE.md states as a non-negotiable, and the reason a fourth image model
 * needs one registry entry and no edit to this file. The blank first option
 * is the normal case: plenty of what goes up is a reference photo that no
 * model made.
 */
function fillSharedModels(sel, chosen = '') {
  if (!sel) return;
  const models = modelsOfType('image');
  fillSelect(sel, ['', ...models.map((m) => m.key)], chosen ?? '', (k) =>
    k === '' ? 'Not set' : (models.find((m) => m.key === k)?.label ?? k)
  );
}

/** A model key as its registry label, for a badge. Unknown keys show as-is. */
const sharedModelLabel = (key) =>
  key ? (REGISTRY?.models?.find((m) => m.key === key)?.label ?? key) : '';

export async function loadSharedImages({ force = false } = {}) {
  if (sharedLoaded && !force) return;
  sharedLoaded = true;
  try {
    // Both in one go: the weight links are shared and somebody else may have
    // added one since this tab was last opened, exactly like the pins.
    const [data, links] = await Promise.all([
      fetch('/api/shared-images', { headers: USER_HEADER }).then((r) => r.json()),
      fetch('/api/weight-links', { headers: USER_HEADER })
        .then((r) => (r.ok ? r.json() : { links: {} }))
        .catch(() => ({ links: {} })),
    ]);
    sharedEntries = data.entries ?? [];
    sharedWeightLinks = links.links ?? {};
    if (data.limits) sharedLimits = { ...sharedLimits, ...data.limits };
  } catch {
    // An unreachable library is an empty grid with a note, not an error
    // banner over a tab whose other half — the upload form — still works.
    sharedEntries = [];
  }
  renderSharedGrid();
}

function renderSharedGrid() {
  const grid = $('#shared-grid');
  const empty = $('#shared-empty');
  const count = $('#shared-count');
  const tpl = $('#shared-card');
  if (!grid || !tpl) return;

  const needle = ($('#shared-search')?.value ?? '').trim().toLowerCase();
  const shown = needle
    ? sharedEntries.filter((e) =>
        // The model matches on its label as well as its key, because what is
        // on screen is "Illustrious XL" and typing that should find it.
        [e.name, e.text, e.author, e.model, sharedModelLabel(e.model)]
          .some((f) => String(f ?? '').toLowerCase().includes(needle))
      )
    : sharedEntries;

  if (count) {
    count.textContent = needle
      ? `${shown.length} of ${sharedEntries.length}`
      : `${sharedEntries.length} shared`;
  }
  if (empty) {
    empty.hidden = shown.length > 0;
    empty.textContent = sharedEntries.length
      ? 'Nothing matches that.'
      : 'Nothing pinned yet. Put the first one up.';
  }

  grid.innerHTML = '';
  for (const entry of shown) {
    const card = tpl.content.firstElementChild.cloneNode(true);
    card.dataset.name = entry.name;

    const thumb = $('[data-bind="shared_thumb"]', card);
    if (thumb) {
      thumb.src = `/api/shared-images/${encodeURIComponent(entry.name)}/file`;
      thumb.alt = entry.name;
    }
    $('[data-bind="shared_card_name"]', card).textContent = entry.name;
    // "added by hand" rather than blank for a pair somebody dropped in over
    // SSH — it never went through the button, so there is nobody to credit,
    // and saying so is more honest than attributing it to no one.
    const by = $('[data-bind="shared_card_by"]', card);
    if (by) {
      const who = entry.author ?? 'added by hand';
      by.textContent = entry.at ? `${who} · ${entry.at.slice(0, 10)}` : who;
    }

    // The model as a corner badge. Hidden when nothing was set, which is the
    // normal case for a reference photo that no model made.
    const badge = $('[data-bind="shared_card_model"]', card);
    if (badge) {
      const label = sharedModelLabel(entry.model);
      badge.textContent = label;
      badge.hidden = !label;
    }

    card.addEventListener('click', () => openSharedDetail(entry.name));
    grid.appendChild(card);
  }
}

// Which entry the detail modal is showing. By name rather than by object so a
// refresh underneath it cannot leave the modal editing a stale copy.
let sharedOpen = null;

// Which of a pin's two texts goes into the builder: 'brief' or 'prompt'.
// Re-decided per pin when the modal opens, rather than remembered, because
// not every pin has both.
let sharedTakeWhich = 'brief';

/**
 * The Brief / Final prompt toggle.
 *
 * A half the pin does not have is disabled rather than hidden — a control
 * that changes shape between pins is harder to learn than one that greys out,
 * and the greyed half says the pin is missing something.
 */
function paintTakeWhich(entry) {
  const wrap = $('#shared-take-which');
  const briefBlock = $('#shared-brief-block');
  if (briefBlock) briefBlock.hidden = !entry.brief?.trim() && entry.can_edit === false;
  if (!wrap) return;
  const have = { brief: Boolean(entry.brief?.trim()), prompt: Boolean(entry.text?.trim()) };
  for (const b of $$('button', wrap)) {
    const which = b.dataset.which;
    b.disabled = !have[which];
    b.classList.toggle('active', which === sharedTakeWhich);
  }
}

// The KSampler fields worth a row of their own, in the order somebody reading
// them would want: what to set first, then how hard, then with what. The rest
// of a node's inputs — tile_width, seam_fix_mask_blur, fifteen more on an
// UltimateSDUpscale — go in the copied text but not on screen, where they
// would bury the six numbers this is for.
const COMFY_FIELDS = [
  ['seed', 'Seed'],
  ['noise_seed', 'Seed'],
  ['steps', 'Steps'],
  ['cfg', 'CFG'],
  ['sampler_name', 'Sampler'],
  ['scheduler', 'Scheduler'],
  ['denoise', 'Denoise'],
];

/** Everything, as a block somebody can paste back into ComfyUI or a comment. */
function comfyText(comfy) {
  if (!comfy) return '';
  const lines = [];
  for (const s of comfy.samplers ?? []) {
    lines.push(comfy.samplers.length > 1 ? `${s.type} (node ${s.node})` : s.type);
    for (const [k, v] of Object.entries(s.settings ?? {})) lines.push(`  ${k}: ${v}`);
  }
  for (const c of comfy.checkpoints ?? []) lines.push(`checkpoint: ${c}`);
  for (const l of comfy.loras ?? []) {
    const strengths = [l.model, l.clip].filter((n) => n !== null).join(' / ');
    lines.push(`lora: ${l.name}${strengths ? `  ${strengths}` : ''}`);
  }
  return lines.join('\n');
}

/**
 * The settings block in the detail modal, or nothing at all.
 *
 * Hidden rather than empty when a picture has no ComfyUI graph in it. Most
 * pictures will not — a JPEG, a screenshot, anything re-encoded on its way
 * here — and a "From ComfyUI" heading over an empty list reads as a broken
 * parser rather than as a picture from somewhere else.
 */
/** One label/value row into a <dl>. */
function comfyRow(list, label, value, mono = false) {
  const dt = document.createElement('dt');
  dt.textContent = label;
  const dd = document.createElement('dd');
  dd.textContent = String(value);
  if (mono) dd.classList.add('mono');
  list.append(dt, dd);
}

// Where each weight lives, pasted in by hand and shared by everyone. Keyed on
// the bare filename, so a link added once serves every pin that names it —
// including ones pinned before the link existed.
let sharedWeightLinks = {};

/** The key the server files a weight under: no folder, no extension, lower. */
const weightKey = (name) =>
  String(name ?? '')
    .replace(/\\/g, '/')
    .split('/')
    .pop()
    .replace(/\.(safetensors|ckpt|pt|sft|gguf|bin)$/i, '')
    .trim()
    .toLowerCase();

/**
 * Civitai's search page for a weight. A helper for FINDING the thing, never
 * presented as the model's own page.
 *
 * Civitai resolves a file to its page by SHA256, and ComfyUI records no
 * hashes in the PNG, so nothing in the picture says which model it is.
 * Guessing from the filename and calling the top hit "the" model would be
 * wrong often and confidently — people rename these, and half of what this
 * group loads is self-trained and has no page at all. So the real link is
 * typed in by a person, and this is the button that helps them find it.
 */
const civitaiSearchUrl = (name) =>
  `https://civitai.com/search/models?query=${encodeURIComponent(weightKey(name))}`;

/**
 * A resource row: the weight's name, its link if anybody has added one, and
 * the means to add one if not.
 *
 * Re-rendered in place on save rather than by repainting the whole card,
 * because the card is inside an open modal somebody is reading.
 */
function resourceRow(list, label, name, suffix = '') {
  const dt = document.createElement('dt');
  dt.textContent = label;
  const dd = document.createElement('dd');
  dd.className = 'shared-weight';
  list.append(dt, dd);

  const paint = () => {
    dd.textContent = '';
    const known = sharedWeightLinks[weightKey(name)];

    if (known?.url) {
      const a = document.createElement('a');
      a.href = known.url;
      a.target = '_blank';
      a.rel = 'noreferrer noopener';
      a.textContent = name;
      a.className = 'shared-weight-link';
      a.title = `${known.url}${known.by ? ` — added by ${known.by}` : ''}`;
      dd.appendChild(a);
    } else {
      dd.append(document.createTextNode(name));
    }
    if (suffix) dd.append(document.createTextNode(` — ${suffix}`));

    const edit = document.createElement('button');
    edit.type = 'button';
    edit.className = 'ghost shared-weight-add';
    edit.textContent = known?.url ? 'edit link' : '+ link';
    edit.addEventListener('click', () => editor(known?.url ?? ''));
    dd.appendChild(edit);
  };

  const editor = (current) => {
    dd.textContent = '';
    const input = document.createElement('input');
    input.type = 'url';
    input.className = 'shared-weight-input';
    input.placeholder = 'https://civitai.com/models/…';
    input.value = current;

    const save = document.createElement('button');
    save.type = 'button';
    save.className = 'ghost';
    save.textContent = 'Save';

    const find = document.createElement('a');
    find.href = civitaiSearchUrl(name);
    find.target = '_blank';
    find.rel = 'noreferrer noopener';
    find.className = 'shared-weight-link';
    find.textContent = 'find it';

    const cancel = document.createElement('button');
    cancel.type = 'button';
    cancel.className = 'ghost';
    cancel.textContent = 'Cancel';
    cancel.addEventListener('click', paint);

    const commit = async () => {
      const url = input.value.trim();
      if (!url) return paint();
      save.disabled = true;
      try {
        const res = await fetch(`/api/weight-links/${encodeURIComponent(name)}`, {
          method: 'PUT',
          headers: { 'content-type': 'application/json', ...USER_HEADER },
          body: JSON.stringify({ url }),
        });
        const body = await res.json();
        if (!res.ok) throw new Error(body.message ?? 'Could not save it.');
        // Into the shared map, so every other row naming this weight — in
        // this modal and in the next one opened — picks it up without a
        // refetch.
        sharedWeightLinks[body.key] = body;
        toast(`Link saved for ${name.split('/').pop()}`);
        paint();
      } catch (err) {
        toast(err.message);
        save.disabled = false;
      }
    };
    save.addEventListener('click', commit);
    input.addEventListener('keydown', (e) => {
      if (e.key === 'Enter') commit();
      if (e.key === 'Escape') paint();
    });

    dd.append(input, save, cancel, find);
    input.focus();
  };

  paint();
}

function renderComfy(comfy) {
  const host = $('#shared-comfy');
  const list = $('#shared-comfy-list');
  const resHost = $('#shared-resources');
  const resList = $('#shared-resources-list');
  const negHost = $('#shared-negative-block');
  const negText = $('#shared-negative-text');
  if (!host || !list) return;

  for (const el of [host, resHost, negHost]) if (el) el.hidden = true;
  list.innerHTML = '';
  if (resList) resList.innerHTML = '';
  if (!comfy) return;

  // ── Generation: the settings somebody would retype ──
  const lead = comfy.samplers?.[0];
  if (lead) {
    const seen = new Set();
    for (const [key, label] of COMFY_FIELDS) {
      const v = lead.settings?.[key];
      if (v === undefined || seen.has(label)) continue;
      seen.add(label);
      // The seed arrives as a string when it was too long for a double to
      // hold exactly — see quoteLongSeeds in server/comfymeta.mjs. Either way
      // it is digits to be copied, so it gets the monospace column.
      comfyRow(list, label, v, label === 'Seed');
    }
  }
  // Named rather than folded in silently: a second pass has its own seed, and
  // somebody reproducing this needs to know the one on screen is not the only
  // one. The full set is in Copy settings.
  if ((comfy.samplers?.length ?? 0) > 1) {
    comfyRow(list, 'Also', comfy.samplers.slice(1).map((s) => s.type).join(', '));
  }
  host.hidden = !list.children.length;

  // ── Resources: the weights, which is a different question ──
  //
  // Split from the settings above because they are answers to different
  // questions — "what numbers do I set" and "what do I need installed" — and
  // because a graph with four LoRAs would otherwise bury the seed.
  if (resList) {
    for (const c of comfy.checkpoints ?? []) resourceRow(resList, 'Checkpoint', c);
    for (const l of comfy.loras ?? []) {
      const strengths = [l.model, l.clip].filter((n) => n !== null).join(' / ');
      resourceRow(resList, 'LoRA', l.name, strengths);
    }
    if (resHost) resHost.hidden = !resList.children.length;
  }

  // ── The negative, to read and copy, never to save as the entry's text ──
  if (negHost && negText) {
    negText.textContent = comfy.negative ?? '';
    negHost.hidden = !comfy.negative;
  }
}

function closeSharedDetail() {
  sharedOpen = null;
  const modal = $('#shared-modal');
  if (modal) modal.hidden = true;
}

function openSharedDetail(name) {
  const entry = sharedEntries.find((e) => e.name === name);
  const modal = $('#shared-modal');
  if (!entry || !modal) return;
  sharedOpen = name;

  $('#shared-modal-title').textContent = entry.name;
  const img = $('#shared-detail-img');
  if (img) {
    img.src = `/api/shared-images/${encodeURIComponent(entry.name)}/file`;
    img.alt = entry.name;
  }
  const by = $('#shared-detail-by');
  if (by) {
    const who = entry.author ?? 'added by hand, not through the app';
    by.textContent = entry.at ? `${who} · ${entry.at.slice(0, 10)}` : who;
  }
  const text = $('#shared-detail-text');
  if (text) text.value = entry.text ?? '';
  const briefBox = $('#shared-detail-brief');
  if (briefBox) briefBox.value = entry.brief ?? '';
  // Default to whichever half this pin actually has, preferring the brief:
  // it is the one somebody else can adapt without rewriting every tag.
  sharedTakeWhich = entry.brief?.trim() ? 'brief' : 'prompt';
  paintTakeWhich(entry);
  const modelSel = $('#shared-detail-model');
  fillSharedModels(modelSel, entry.model ?? '');
  const save = $('#shared-detail-save');
  if (save) save.hidden = true;

  // What somebody pinned is theirs. `can_edit` is computed server-side — it
  // needs the owner gate, and a second copy of that rule in the browser is a
  // second chance to get it subtly different — and the server refuses the
  // PATCH regardless. This half only stops the UI offering something that
  // would bounce.
  const mine = entry.can_edit !== false;
  if (text) text.readOnly = !mine;
  if (modelSel) modelSel.disabled = !mine;
  const remove = $('#shared-detail-remove');
  if (remove) remove.hidden = !mine;
  const locked = $('#shared-detail-locked');
  if (locked) {
    locked.hidden = mine;
    locked.textContent = `${entry.author ?? 'Whoever put this up'} owns this one. Take it into the builder to change the prompt — the copy in your brief is yours.`;
  }
  if (text) {
    text.placeholder = mine
      ? 'No prompt saved with this one. Write it in and press Save.'
      : 'No prompt was saved with this one.';
  }

  // Painted from what the listing already knows, then refreshed from the
  // entry's own route. The listing deliberately carries only `has_comfy` —
  // a grid of thirty tiles must not be thirty graphs — and a pair copied in
  // over SSH has not been parsed at all until something asks for it.
  renderComfy(entry.comfy ?? null);
  fetch(`/api/shared-images/${encodeURIComponent(entry.name)}`, { headers: USER_HEADER })
    .then((r) => (r.ok ? r.json() : null))
    .then((full) => {
      if (!full || sharedOpen !== entry.name) return;   // modal moved on
      entry.comfy = full.comfy ?? null;
      renderComfy(entry.comfy);
    })
    .catch(() => { /* the settings are a bonus; the picture and prompt are the entry */ });

  // Says up front what "Image only" would do here, so nobody presses it on a
  // video model and wonders why nothing arrived on a reference card.
  //
  // Asked of the DOM rather than of adoptImageReference, which answers false
  // for a missing file as readily as for a missing block and so can never be
  // a capability probe. The mounted block IS the switch — app.js returns
  // early when it is absent and no model decides it — so that is the thing
  // to look at.
  // Careful with the wording. The video models DO take reference pictures —
  // h3 through the Director's own rows, wan through its frame pair — they
  // just do not take them through this block, and a note claiming otherwise
  // would be flatly wrong to anyone who has used the h3 panel.
  const note = $('#shared-take-note');
  if (note) {
    const takesRefs = !!$('[data-bind="image_reference"]', $('#builder-mount'));
    note.textContent = takesRefs
      ? ''
      : `${currentModel?.name ?? 'This model'} takes its references on its own panel, not here — Image and Both will bring only the prompt.`;
  }

  modal.hidden = false;
}

/**
 * Take one entry into the builder. `want` is 'image', 'prompt' or 'both'.
 *
 * The two halves are independent on purpose, and not only because the buttons
 * ask for them separately: a model with no reference block — the video ones —
 * still gets the prompt, because a saved prompt is worth having whether or not
 * this model can take the picture. The toast says what actually happened
 * rather than what was asked for.
 */
async function useSharedEntry(name, want = 'both') {
  const entry = sharedEntries.find((e) => e.name === name);
  if (!entry) return;
  // Whichever of the two texts the toggle is on, taken from the box rather
  // than from the entry, so an edit typed in the modal travels even if Save
  // was not pressed. The disk copy is a separate decision.
  const box = sharedTakeWhich === 'brief' ? '#shared-detail-brief' : '#shared-detail-text';
  const fallback = sharedTakeWhich === 'brief' ? entry.brief : entry.text;
  const body = String($(box)?.value ?? fallback ?? '').trim();

  let file = null;
  if (want !== 'prompt') {
    try {
      const res = await fetch(`/api/shared-images/${encodeURIComponent(entry.name)}/file`, {
        headers: USER_HEADER,
      });
      if (!res.ok) throw new Error(`${res.status}`);
      const blob = await res.blob();
      const type = blob.type || entry.type || 'image/png';
      file = new File([blob], `${entry.name}${SHARED_EXT[type] ?? '.png'}`, { type });
    } catch (err) {
      // Not fatal to the whole action — on 'both' the prompt is still worth
      // having, and the toast below will not claim the picture arrived.
      console.warn(`[shared-images] could not fetch ${entry.name}: ${err.message}`);
    }
  }

  closeSharedDetail();
  $$('.main-tab').forEach((t) => t.classList.toggle('active', t.dataset.tab === 'prompt'));
  $$('.tab-panel').forEach((p) => p.classList.toggle('active', p.id === 'panel-prompt'));

  const attached = file ? adoptImageReference({ file }) : false;

  // Straight replace. The saved prompt is the starting point and the brief is
  // where it gets edited — see the note at the top of this section.
  const field = $('[data-bind="brief"]', $('#builder-mount'));
  const wrote = want !== 'image' && body && field;
  if (wrote) {
    field.value = body;
    // The word counter and the generate button both listen for this; setting
    // .value in script fires nothing on its own.
    field.dispatchEvent(new Event('input', { bubbles: true }));
  }

  // Names WHICH of the two texts travelled. With a toggle on screen the
  // difference matters, and "its prompt is in the brief" would be ambiguous
  // in exactly the case somebody chose deliberately.
  const model = currentModel?.name ?? 'this model';
  const which = sharedTakeWhich === 'brief' ? 'brief' : 'final prompt';
  if (attached && wrote) toast(`${entry.name} attached, and its ${which} is in the brief box`);
  else if (attached) toast(`${entry.name} attached as a reference`);
  else if (wrote && want === 'prompt') toast(`The ${which} from ${entry.name} is in the brief box`);
  else if (wrote) toast(`The ${which} is in the brief box — ${model} takes its references on its own panel`);
  else if (want === 'prompt') toast(`No ${which} saved with ${entry.name}`);
  else toast(`Nothing to take from ${entry.name}`);
}

export function wireSharedDetail() {
  const modal = $('#shared-modal');
  if (!modal) return;

  $('#shared-modal-close')?.addEventListener('click', closeSharedDetail);
  // Backdrop click and Escape, the same two ways out every other modal here
  // offers. A picture opened full size is the easiest thing in the app to get
  // stuck behind.
  modal.addEventListener('click', (e) => {
    if (e.target === modal) closeSharedDetail();
  });
  document.addEventListener('keydown', (e) => {
    if (e.key === 'Escape' && !modal.hidden) closeSharedDetail();
  });

  const text = $('#shared-detail-text');
  const briefBox = $('#shared-detail-brief');
  const save = $('#shared-detail-save');
  const modelSel = $('#shared-detail-model');

  // Shown the moment either field differs from what is saved. Both are one
  // Save, because they are one entry.
  const dirty = () => {
    const entry = sharedEntries.find((e) => e.name === sharedOpen);
    if (!entry || !save) return;
    if (entry.can_edit === false) return;             // never offer what would bounce
    save.hidden =
      text.value === (entry.text ?? '') &&
      (briefBox?.value ?? '') === (entry.brief ?? '') &&
      (modelSel?.value ?? '') === (entry.model ?? '');
  };
  text?.addEventListener('input', dirty);
  briefBox?.addEventListener('input', dirty);
  modelSel?.addEventListener('change', dirty);

  save?.addEventListener('click', async () => {
    const entry = sharedEntries.find((e) => e.name === sharedOpen);
    if (!entry || !text) return;
    save.disabled = true;
    try {
      const res = await fetch(`/api/shared-images/${encodeURIComponent(entry.name)}`, {
        method: 'PATCH',
        headers: { 'content-type': 'application/json', ...USER_HEADER },
        body: JSON.stringify({
          text: text.value,
          brief: briefBox?.value ?? '',
          model: modelSel?.value || null,
        }),
      });
      const body = await res.json();
      if (!res.ok) throw new Error(body.message ?? 'Could not save it.');
      entry.text = body.text ?? '';
      entry.brief = body.brief ?? '';
      entry.model = body.model ?? null;
      save.hidden = true;
      renderSharedGrid();                             // the tile badge follows
      toast(`Saved ${entry.name}`);
    } catch (err) {
      toast(err.message);
    } finally {
      save.disabled = false;
    }
  });

  for (const b of $$('#shared-take-which button')) {
    b.addEventListener('click', () => {
      if (b.disabled) return;
      sharedTakeWhich = b.dataset.which;
      const entry = sharedEntries.find((e) => e.name === sharedOpen);
      if (entry) paintTakeWhich(entry);
    });
  }

  $('#shared-detail-brief-copy')?.addEventListener('click', () => {
    const body = $('#shared-detail-brief')?.value ?? '';
    if (!body.trim()) return toast('No brief saved with this one');
    copyText(body, `${sharedOpen} brief copied`);
  });

  $('#shared-detail-copy')?.addEventListener('click', () => {
    const body = text?.value ?? '';
    if (!body.trim()) return toast('No prompt saved with this one');
    copyText(body, `${sharedOpen} copied`);
  });

  $('#shared-detail-remove')?.addEventListener('click', async () => {
    const name = sharedOpen;
    if (!name) return;
    if (!confirm(`Take ${name} off the pinboard? The picture and its prompt both go.`)) return;
    try {
      const res = await fetch(`/api/shared-images/${encodeURIComponent(name)}`, {
        method: 'DELETE',
        headers: USER_HEADER,
      });
      const body = await res.json();
      if (!res.ok) throw new Error(body.message ?? 'Could not remove it.');
      sharedEntries = sharedEntries.filter((e) => e.name !== name);
      closeSharedDetail();
      renderSharedGrid();
      toast(`${name} removed`);
    } catch (err) {
      toast(err.message);
    }
  });

  $('#shared-negative-copy')?.addEventListener('click', () => {
    const body = $('#shared-negative-text')?.textContent ?? '';
    if (!body.trim()) return;
    copyText(body, 'Negative copied');
  });

  $('#shared-comfy-copy')?.addEventListener('click', () => {
    const entry = sharedEntries.find((e) => e.name === sharedOpen);
    const body = comfyText(entry?.comfy);
    if (!body) return toast('No ComfyUI settings in that one');
    copyText(body, 'Settings copied');
  });

  $('#shared-take-both')?.addEventListener('click', () => useSharedEntry(sharedOpen, 'both'));
  $('#shared-take-image')?.addEventListener('click', () => useSharedEntry(sharedOpen, 'image'));
  $('#shared-take-prompt')?.addEventListener('click', () => useSharedEntry(sharedOpen, 'prompt'));
}

export function wireSharedAdd() {
  const nameInput = $('#shared-name');
  const fileInput = $('#shared-file');
  const textInput = $('#shared-text');
  const briefInput = $('#shared-brief');
  const preview = $('#shared-preview');
  const saveBtn = $('#shared-save');
  const resetBtn = $('#shared-reset');
  const status = $('#shared-add-status');
  const hint = $('#shared-name-hint');
  const search = $('#shared-search');
  if (!nameInput || !fileInput || !saveBtn) return;

  const modelSel = $('#shared-model');
  fillSharedModels(modelSel, '');

  let picked = null;
  let previewUrl = null;
  let detected = null;      // the ComfyUI data read off the picked file

  // The negative never goes in the prompt box — this app writes negatives in
  // code (server/negative.mjs) and a negative pasted into a positive prompt
  // is a prompt defect. It is offered to the clipboard instead, for whoever
  // wants it in their ComfyUI graph.
  $('#shared-add-usenegative')?.addEventListener('click', () => {
    if (!detected?.negative) return;
    copyText(detected.negative, 'Negative copied');
  });

  // The fragments of a prompt the file only half holds, for whoever wants
  // them anyway. A button rather than automatic, because what goes in is
  // wildcard syntax and half a prompt — see inspectPicked.
  $('#shared-add-usepartial')?.addEventListener('click', () => {
    if (!detected?.prompt) return;
    textInput.value = detected.prompt;
    toast('Fragments pasted — this workflow builds the rest at run time');
  });

  const paint = () => {
    const slug = sharedSlug(nameInput.value);
    if (hint) {
      hint.textContent = !nameInput.value.trim()
        ? ''
        : slug
          ? `Saved as ${slug}${SHARED_EXT[picked?.type] ?? ''} and ${slug}.txt`
          : 'Letters and numbers, at least one.';
    }
    saveBtn.disabled = !slug || !picked;
  };

  nameInput.addEventListener('input', paint);

  /**
   * Read the picture's ComfyUI data and fill the form in, Civitai-style.
   *
   * Only the front of the file goes up — ComfyUI's text chunks sit before the
   * pixels — so this costs a slice rather than a second upload of a 20MB PNG.
   *
   * **Only ever fills an EMPTY box.** Whatever somebody has typed outranks
   * whatever the file says: the point is to save them pasting, not to
   * overrule them. Same rule the name field already follows.
   */
  async function inspectPicked(file) {
    detected = null;
    renderDetected(null);
    if (!file) return;
    try {
      const head = file.slice(0, 1024 * 1024);
      const image = await new Promise((resolve, reject) => {
        const reader = new FileReader();
        reader.onload = () => resolve(String(reader.result));
        reader.onerror = () => reject(new Error('unreadable'));
        // The slice loses the original media type, so it is restated — the
        // server reads the type off the data URI to decide what it is.
        reader.readAsDataURL(new File([head], file.name, { type: file.type }));
      });
      const res = await fetch('/api/shared-images/inspect', {
        method: 'POST',
        headers: { 'content-type': 'application/json', ...USER_HEADER },
        body: JSON.stringify({ image }),
      });
      if (!res.ok) return;
      const body = await res.json();
      if (picked !== file) return;              // they picked another one meanwhile
      detected = body.comfy ?? null;
      renderDetected(detected);
      // Filled in only when the file actually HOLDS the prompt.
      //
      // A workflow that assembles its prompt at run time — concatenation
      // nodes, a wildcard processor — stores the pieces and not the result,
      // so what came back is a fragment plus template syntax like
      // `{dark background|neon city}`. Dropping that into the box and calling
      // it the prompt would put braces nothing understands into somebody's
      // brief two clicks later. It is shown instead, with a button.
      if (detected?.prompt && !detected.prompt_partial && !textInput.value.trim()) {
        textInput.value = detected.prompt;
        toast('Prompt read from the file');
      }
    } catch {
      // A file that cannot be read is still perfectly pinnable by hand.
    }
  }

  /** The panel under the preview: what came out of the file, or nothing. */
  function renderDetected(comfy) {
    const host = $('#shared-add-detected');
    const list = $('#shared-add-detected-list');
    const negBtn = $('#shared-add-usenegative');
    if (!host || !list) return;
    if (!comfy) {
      host.hidden = true;
      list.innerHTML = '';
      if (negBtn) negBtn.hidden = true;
      return;
    }
    list.innerHTML = '';
    const row = (label, value, mono = false) => {
      const dt = document.createElement('dt');
      dt.textContent = label;
      const dd = document.createElement('dd');
      dd.textContent = String(value);
      if (mono) dd.classList.add('mono');
      list.append(dt, dd);
    };
    const lead = comfy.samplers?.[0];
    const seen = new Set();
    for (const [key, label] of COMFY_FIELDS) {
      const v = lead?.settings?.[key];
      if (v === undefined || seen.has(label)) continue;
      seen.add(label);
      row(label, v, label === 'Seed');
    }
    for (const c of comfy.checkpoints ?? []) resourceRow(list, 'Checkpoint', c);
    for (const l of comfy.loras ?? []) {
      const strengths = [l.model, l.clip].filter((n) => n !== null).join(' / ');
      resourceRow(list, 'LoRA', l.name, strengths);
    }
    // A prompt the file only half holds. Shown as a row rather than pushed
    // into the box, with a way to take it if you want the fragment.
    const partialBtn = $('#shared-add-usepartial');
    if (comfy.prompt && comfy.prompt_partial) {
      row('Prompt', 'built at run time — only fragments are in the file');
      if (partialBtn) partialBtn.hidden = false;
    } else if (partialBtn) {
      partialBtn.hidden = true;
    }
    if (negBtn) negBtn.hidden = !comfy.negative;
    host.hidden = false;
  }

  /** Shared by the file input and the drop target. */
  function take(file) {
    if (previewUrl) URL.revokeObjectURL(previewUrl);
    previewUrl = null;
    if (preview) preview.hidden = true;
    picked = file ?? null;

    if (picked) {
      const maxMb = sharedLimits.max_image_mb ?? 20;
      const types = sharedLimits.accepted_types ?? [];
      if (types.length && !types.includes(picked.type)) {
        toast(`${picked.type || 'That file'} is not an image this box accepts.`);
        fileInput.value = '';
        picked = null;
      } else if (picked.size > maxMb * 1024 * 1024) {
        // Refused here as well as on the server, so an oversized file is
        // stopped before it goes over the tailnet rather than after.
        toast(`${picked.name} is ${(picked.size / 1048576).toFixed(1)} MB. The limit is ${maxMb} MB.`);
        fileInput.value = '';
        picked = null;
      } else {
        previewUrl = URL.createObjectURL(picked);
        if (preview) {
          preview.src = previewUrl;
          preview.hidden = false;
        }
        // The filename is the obvious name and nobody wants to retype it, so
        // it seeds an empty field and never overwrites one somebody filled.
        if (!nameInput.value.trim()) {
          nameInput.value = picked.name.replace(/\.[^.]+$/, '');
        }
        inspectPicked(picked);
      }
    }
    if (!picked) renderDetected(null);
    paint();
  }

  fileInput.addEventListener('change', () => take(fileInput.files?.[0] ?? null));

  // Drop anywhere on the panel, not just on the input. Civitai's upload is a
  // drop target and this is the same gesture; the file input stays for
  // anybody who would rather click.
  const drop = $('#shared-drop') ?? fileInput.parentElement;
  const panel = $('.shared-add');
  if (panel && drop) {
    let over = 0;
    panel.addEventListener('dragenter', (e) => {
      e.preventDefault();
      over += 1;
      drop.classList.add('dragging');
    });
    panel.addEventListener('dragover', (e) => e.preventDefault());
    panel.addEventListener('dragleave', () => {
      // Counted rather than cleared on the first leave: dragging across a
      // child element fires leave on the parent, and a hint that flickers
      // while the file is still over the panel reads as a rejection.
      over = Math.max(0, over - 1);
      if (!over) drop.classList.remove('dragging');
    });
    panel.addEventListener('drop', (e) => {
      e.preventDefault();
      over = 0;
      drop.classList.remove('dragging');
      const file = e.dataTransfer?.files?.[0];
      if (file) take(file);
    });
  }

  const clear = () => {
    nameInput.value = '';
    textInput.value = '';
    if (briefInput) briefInput.value = '';
    fileInput.value = '';
    if (modelSel) modelSel.value = '';
    picked = null;
    detected = null;
    renderDetected(null);
    if (previewUrl) URL.revokeObjectURL(previewUrl);
    previewUrl = null;
    if (preview) preview.hidden = true;
    if (status) status.textContent = '';
    paint();
  };
  resetBtn?.addEventListener('click', clear);

  saveBtn.addEventListener('click', async () => {
    if (!picked) return;
    saveBtn.disabled = true;
    if (status) status.textContent = 'Uploading…';
    try {
      // Read as a data URI rather than downscaled through a canvas the way
      // references are: the library holds the picture somebody actually made,
      // and the folder is meant to be usable as a training dataset directly.
      const image = await new Promise((resolve, reject) => {
        const reader = new FileReader();
        reader.onload = () => resolve(String(reader.result));
        reader.onerror = () => reject(new Error('Could not read that file.'));
        reader.readAsDataURL(picked);
      });
      const res = await fetch('/api/shared-images', {
        method: 'POST',
        headers: { 'content-type': 'application/json', ...USER_HEADER },
        body: JSON.stringify({
          name: nameInput.value,
          text: textInput.value,
          brief: briefInput?.value ?? '',
          model: modelSel?.value || null,
          image,
        }),
      });
      const body = await res.json();
      if (!res.ok) throw new Error(body.message ?? 'Could not add it.');
      sharedEntries = [body, ...sharedEntries];
      renderSharedGrid();
      clear();
      // Named, because the server may have renamed it around a collision and
      // finding out later by not seeing your name is worse.
      toast(`Added as ${body.name}`);
    } catch (err) {
      if (status) status.textContent = err.message;
      toast(err.message);
    } finally {
      saveBtn.disabled = false;
      paint();
    }
  });

  search?.addEventListener('input', renderSharedGrid);
  paint();
}

// The sheets are this box's own measurements and never ship (22 Sep 2026), so
// on most installs there are none - and a tab that only ever says "nothing
// here" is noise. Hidden until the list says otherwise.
export async function showBenchTabIfSheets() {
  const tab = $('.main-tab[data-tab="bench"]');
  if (!tab) return;
  // The owner always sees it: that is where Run benchmark lives, and a fresh
  // install has no sheets until it is pressed.
  if (IS_OWNER) {
    tab.hidden = false;
    return;
  }
  try {
    const data = await fetch('/api/benchmarks', { headers: USER_HEADER }).then((r) => r.json());
    tab.hidden = !(data.sheets ?? []).length;
  } catch {
    tab.hidden = true;
  }
}

// ── Run benchmark (owner) ────────────────────────────────────
let benchRunPoll = null;
let benchRunWired = false;

function paintBenchRun(info) {
  const box = $('#bench-run');
  box.hidden = false;
  const running = info.state === 'running';
  const list = $('#bench-run-models');

  // The checklist is drawn once and left alone while running, so a poll
  // never unticks what the owner chose.
  if (!list.dataset.drawn && info.available) {
    list.replaceChildren();
    for (const m of info.available) {
      const row = document.createElement('label');
      row.className = 'field';
      row.style.cssText = 'flex-direction:row;align-items:center;gap:8px;margin:2px 0';
      const cb = document.createElement('input');
      cb.type = 'checkbox';
      cb.value = m;
      cb.checked = true;
      const name = document.createElement('span');
      name.textContent = m.replace(/^hf\.co\//, '');
      name.style.cssText = 'font-size:12px;word-break:break-all';
      row.append(cb, name);
      list.append(row);
    }
    list.dataset.drawn = '1';
    if (!info.available.length) list.textContent = 'No models found — check Setup.';
  }
  for (const cb of $$('input', list)) cb.disabled = running;
  $('#bench-run-start').disabled = running;
  $('#bench-run-cancel').hidden = !running;

  const status = $('#bench-run-status');
  if (running) {
    status.textContent = `Running ${info.done + 1} of ${info.total}: ${String(info.current ?? '…').replace(/^hf\.co\//, '')}. You can close this; it keeps going.`;
  } else if (info.state === 'done' || info.state === 'cancelled') {
    status.textContent = info.sheet
      ? `${info.state === 'done' ? 'Finished' : 'Cancelled'} — the result is at the top of the list.`
      : 'Cancelled before any model finished.';
  } else if (info.state === 'failed') {
    status.textContent = `Stopped: ${info.error}`;
  } else {
    status.textContent = '';
  }

  clearTimeout(benchRunPoll);
  if (running) benchRunPoll = setTimeout(refreshBenchRun, 3000);
  // A run just ended: show its sheet.
  if (!running && box.dataset.wasRunning === '1' && info.sheet) {
    benchLoaded = false;
    loadBenchmarks();
  }
  box.dataset.wasRunning = running ? '1' : '';
}

async function refreshBenchRun() {
  try {
    const res = await fetch('/api/admin/benchmark');
    if (res.ok) paintBenchRun(await res.json());
  } catch { /* try again on the next open */ }
}

function wireBenchRun() {
  if (benchRunWired) return;
  benchRunWired = true;
  $('#bench-run-start').addEventListener('click', async () => {
    const models = $$('#bench-run-models input:checked').map((cb) => cb.value);
    const res = await fetch('/api/admin/benchmark/run', {
      method: 'POST',
      headers: { 'content-type': 'application/json' },
      body: JSON.stringify({ models }),
    }).catch(() => null);
    const body = await res?.json().catch(() => ({}));
    if (!res?.ok) {
      $('#bench-run-status').textContent = body?.message || 'Could not start.';
      return;
    }
    paintBenchRun(body);
  });
  $('#bench-run-cancel').addEventListener('click', async () => {
    const res = await fetch('/api/admin/benchmark/cancel', { method: 'POST' }).catch(() => null);
    if (res?.ok) {
      $('#bench-run-status').textContent = 'Cancelling after the current generation…';
    }
  });
}

export async function loadBenchmarks() {
  if (IS_OWNER) {
    wireBenchRun();
    refreshBenchRun();
  }
  if (benchLoaded) return;
  benchLoaded = true;

  const index = $('#bench-index');
  const empty = $('#bench-empty');
  const frame = $('#bench-frame');
  if (!index || !frame) return;

  try {
    const data = await fetch('/api/benchmarks', { headers: USER_HEADER }).then((r) => r.json());
    benchSheets = data.sheets ?? [];
  } catch {
    benchSheets = [];
  }

  if (!benchSheets.length) {
    // The sheets live in docs/ and travel with the repo, so an empty list
    // means a checkout without them rather than a failure worth alarming
    // about. Say which state it is.
    if (empty) empty.hidden = false;
    frame.hidden = true;
    return;
  }
  if (empty) empty.hidden = true;

  const show = (sheet) => {
    for (const el of $$('.bench-item', index)) {
      el.classList.toggle('active', el.dataset.id === sheet.id);
    }
    $('#bench-title').textContent = `${sheet.title} · ${sheet.date}`;
    const open = $('#bench-open');
    if (open) {
      open.href = `/api/benchmarks/${sheet.id}`;
      open.hidden = false;
    }
    frame.hidden = false;
    frame.src = `/api/benchmarks/${sheet.id}`;
  };

  index.innerHTML = '';
  for (const sheet of benchSheets) {
    const item = document.createElement('button');
    item.type = 'button';
    item.className = 'bench-item';
    item.dataset.id = sheet.id;
    const title = document.createElement('span');
    title.className = 'bench-item-title';
    title.textContent = sheet.title;
    const date = document.createElement('span');
    date.className = 'bench-item-date';
    date.textContent = sheet.date;
    const summary = document.createElement('span');
    summary.className = 'bench-item-summary';
    summary.textContent = sheet.summary;
    item.append(title, date, summary);
    item.addEventListener('click', () => show(sheet));
    index.appendChild(item);
  }

  // Repainted on every load, because the frame gets a fresh document each
  // time and inline properties do not survive a navigation.
  frame.addEventListener('load', paintBenchmarkFrame);
  show(benchSheets[0]);
}
