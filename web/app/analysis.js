// The Media Analysis tab.
import { createFramePicker } from '../frame-picker.js';
import { makeZip } from '../zip.js';
import { PREFS } from './account.js';
import { chatModelGroups } from './chat.js';
import {
  $, $$, copyText, currentModel, fillSelect, REGISTRY, toast, readableModel,
} from './core.js';
import { frameSends } from './edit.js';
import { adoptImageReference, renderTagPills, selectedTags, setActiveTagIndex } from './image-reference.js';
import { paintRoleHint } from './library.js';

// ── wiring ───────────────────────────────────────────────────
// ── Tab 3: image analysis ────────────────────────────────────
//
// Same rule as the model registry: nothing here names a tagger. The selector,
// the limits, the accepted types and which analysis modes are usable all come
// from GET /api/taggers.

export let TAGGERS = null;
let analysisFile = null;
let analysisResult = null;
let analysing = false;

// The spec lists five analysis modes and four of them need a captioning vision
// model. That model was dropped on 21 Aug rather than deferred — WD covers
// tagging, which is what this tab is for — so the four are gone with it rather
// than sitting in a dropdown as permanently disabled entries. See the context
// doc under "Caption modes, dropped rather than deferred".
//
// Nothing read the selected mode: it was never sent to /api/analyze, which
// only ever does the tag pass. Removing it changed no behaviour at all.

// ── cropping before the tagger sees it ───────────────────────
//
// The tagger reads everything in frame. Asked about an outfit, a full-body
// shot comes back with the face, the background, the pose and the weather as
// well, and the useful tags sit among them at the same confidence. Cropping
// to the part being asked about is the fix, and it is the one piece of a user's
// reference card the app did not have.
//
// The crop is held in NATURAL image pixels, not screen pixels: the preview
// box is responsive, so a rect stored in CSS pixels would mean something
// different after a window resize. Everything on screen is derived from the
// natural rect at paint time, which is also why the resize listener only has
// to repaint.
let analysisCrop = null;     // {x, y, w, h} in natural pixels, or null
let analysisCropped = null;  // the cropped File, cached until the crop changes
let analysisImg = null;      // the <img> in the preview, for its rendered rect

const clampTo = (v, lo, hi) => Math.min(hi, Math.max(lo, v));

/**
 * The bytes to tag: the crop if there is one, the original if there is not.
 *
 * Re-encoded in the file's own type so the server's content-type stays honest
 * and `analysisValidate` still passes on the far side. Canvas silently falls
 * back to PNG for a type it cannot encode, so the blob's type is read back
 * rather than assumed.
 *
 * Cached, because this runs on every Analyse press and again on every send to
 * Tab 1, and re-encoding a 4K crop is not free.
 */
async function analysisBytes() {
  if (!analysisCrop || !analysisImg) return analysisFile;
  if (analysisCropped) return analysisCropped;

  const canvas = document.createElement('canvas');
  canvas.width = Math.max(1, Math.round(analysisCrop.w));
  canvas.height = Math.max(1, Math.round(analysisCrop.h));
  canvas
    .getContext('2d')
    .drawImage(
      analysisImg,
      analysisCrop.x, analysisCrop.y, analysisCrop.w, analysisCrop.h,
      0, 0, canvas.width, canvas.height
    );

  const blob = await new Promise((resolve) =>
    canvas.toBlob(resolve, analysisFile.type, 0.95)
  );
  if (!blob) return analysisFile; // encoder refused; tag the whole picture
  analysisCropped = new File([blob], analysisFile.name, { type: blob.type });
  return analysisCropped;
}

/** Paint the selection over the image. Natural pixels in, CSS pixels out. */
function renderCropBox() {
  const box = $('#analysis-crop-box');
  if (!box) return;
  if (!analysisCrop || !analysisImg?.naturalWidth) {
    box.hidden = true;
    return;
  }
  const p = $('#analysis-preview').getBoundingClientRect();
  const i = analysisImg.getBoundingClientRect();
  const scale = i.width / analysisImg.naturalWidth;
  box.hidden = false;
  box.style.left = `${i.left - p.left + analysisCrop.x * scale}px`;
  box.style.top = `${i.top - p.top + analysisCrop.y * scale}px`;
  box.style.width = `${analysisCrop.w * scale}px`;
  box.style.height = `${analysisCrop.h * scale}px`;
}

function updateCropBar() {
  const bar = $('#analysis-crop-bar');
  if (!bar) return;
  bar.hidden = !analysisFile;
  const cropped = Boolean(analysisCrop && analysisImg?.naturalWidth);
  $('#analysis-crop-reset').hidden = !cropped;
  $('#analysis-crop-hint').textContent = cropped
    ? `Tagging ${Math.round(analysisCrop.w)} × ${Math.round(analysisCrop.h)} of ` +
      `${analysisImg.naturalWidth} × ${analysisImg.naturalHeight}`
    : 'Drag a frame on the image to tag only part of it';
}

/**
 * Called whenever the crop settles. Any result on screen was computed from
 * different bytes, so it goes — the same rule as the output panel clearing on
 * a model switch, for the same reason: nobody should read one picture's tags
 * under another picture's frame.
 */
function cropChanged() {
  analysisCropped = null;
  if (analysisResult) {
    analysisResult = null;
    $('#analysis-mount').replaceChildren();
    $('#analysis-output-title').textContent = 'Results';
  }
  describeReset();
  renderCropBox();
  updateCropBar();
  analysisSetEnabled();
}

/**
 * Draw, move and resize, bound to the preview rather than to the image,
 * because a drag that leaves the picture still has to be followed. Pointer
 * events cover mouse and touch in one path; the preview sets
 * `touch-action: none` so a drag on a phone crops instead of scrolling.
 */
function initCrop() {
  const preview = $('#analysis-preview');
  if (!preview) return;

  let mode = null;      // 'draw' | 'move' | a corner name
  let origin = null;    // where the drag started, in natural pixels
  let startCrop = null; // the crop as it was when the drag started

  const toNatural = (e) => {
    const i = analysisImg.getBoundingClientRect();
    const scale = analysisImg.naturalWidth / i.width;
    return {
      x: clampTo((e.clientX - i.left) * scale, 0, analysisImg.naturalWidth),
      y: clampTo((e.clientY - i.top) * scale, 0, analysisImg.naturalHeight),
    };
  };

  preview.addEventListener('pointerdown', (e) => {
    if (!analysisImg?.naturalWidth) return;
    const i = analysisImg.getBoundingClientRect();
    // Letterboxing means part of the preview is not the picture. A press
    // there is not a crop.
    const onImage =
      e.clientX >= i.left && e.clientX <= i.right &&
      e.clientY >= i.top && e.clientY <= i.bottom;
    if (!onImage) return;

    const handle = e.target.closest?.('.crop-handle');
    mode = handle
      ? handle.dataset.corner
      : e.target.closest?.('.crop-box') ? 'move' : 'draw';
    origin = toNatural(e);
    startCrop = analysisCrop ? { ...analysisCrop } : null;
    if (mode === 'draw') analysisCrop = { x: origin.x, y: origin.y, w: 0, h: 0 };
    preview.setPointerCapture(e.pointerId);
    e.preventDefault();
  });

  preview.addEventListener('pointermove', (e) => {
    if (!mode) return;
    const at = toNatural(e);

    if (mode === 'draw') {
      analysisCrop = {
        x: Math.min(origin.x, at.x),
        y: Math.min(origin.y, at.y),
        w: Math.abs(at.x - origin.x),
        h: Math.abs(at.y - origin.y),
      };
    } else if (mode === 'move') {
      // Clamped as a whole rather than per-edge, so dragging into a corner
      // slides the frame along it instead of squashing it.
      const dx = clampTo(at.x - origin.x, -startCrop.x, analysisImg.naturalWidth - startCrop.x - startCrop.w);
      const dy = clampTo(at.y - origin.y, -startCrop.y, analysisImg.naturalHeight - startCrop.y - startCrop.h);
      analysisCrop = { ...startCrop, x: startCrop.x + dx, y: startCrop.y + dy };
    } else {
      // A corner drag pivots on the opposite corner, which is what lets a
      // drag past it flip the frame rather than invert its size.
      const anchorX = mode.includes('w') ? startCrop.x + startCrop.w : startCrop.x;
      const anchorY = mode.includes('n') ? startCrop.y + startCrop.h : startCrop.y;
      analysisCrop = {
        x: Math.min(anchorX, at.x),
        y: Math.min(anchorY, at.y),
        w: Math.abs(at.x - anchorX),
        h: Math.abs(at.y - anchorY),
      };
    }
    renderCropBox();
    updateCropBar();
  });

  const settle = (e) => {
    if (!mode) return;
    mode = null;
    preview.releasePointerCapture?.(e.pointerId);
    // A click, or a twitch. Too small to be a frame anyone meant, and reading
    // it as "clear the crop" is the behaviour that needs no extra button.
    if (analysisCrop && (analysisCrop.w < 16 || analysisCrop.h < 16)) analysisCrop = null;
    cropChanged();
  };
  preview.addEventListener('pointerup', settle);
  preview.addEventListener('pointercancel', settle);

  // Held in natural pixels precisely so this is a repaint, not a conversion.
  window.addEventListener('resize', renderCropBox);

  $('#analysis-crop-reset')?.addEventListener('click', () => {
    analysisCrop = null;
    cropChanged();
  });
}

export function analysisSetEnabled() {
  const ready = Boolean(analysisFile) && !analysing && Boolean(TAGGERS?.available);
  $('#analysis-run').disabled = !ready;
  const has = Boolean(analysisResult);
  $('#analysis-copy-all').disabled = !has;
  $('#analysis-copy-general').disabled = !has;
  $('#analysis-to-builder').disabled = !has || !currentModel;
  paintDescribe();

  // The as-a-reference panel appears only once there is something to send,
  // and only where the target model actually has a reference list — the video
  // templates have H3's own uploader, which is a different contract and not
  // something this can hand to.
  const asRef = $('#analysis-asref');
  if (asRef) {
    const canTakeReferences = Boolean($('[data-bind="imgref_upload"]', $('#builder-mount')));
    asRef.hidden = !has || !currentModel || !canTakeReferences;
    const btn = $('#analysis-to-reference');
    if (btn) btn.disabled = asRef.hidden;
  }
}

/**
 * Role and fidelity for "send as reference", from the same registry vocabulary
 * Tab 1's cards use.
 *
 * Built once the registry has loaded rather than at boot, and refilled on
 * model switch, for the same reason every other selector here is: the
 * vocabulary is config, and a list written into index.html would be a second
 * copy that goes stale the first time the owner rewords a role.
 */
export function fillAnalysisReferenceControls() {
  const roleSel = $('#analysis-ref-role');
  const fidSel = $('#analysis-ref-fidelity');
  const hint = $('#analysis-ref-hint');
  if (!roleSel || !fidSel || !REGISTRY) return;

  const roles = REGISTRY.defaults?.image_reference_roles ?? {};
  const fidelities = REGISTRY.defaults?.reference_fidelity ?? {};
  if (!Object.keys(roles).length) return;

  // Keep whatever was already chosen across a model switch — someone sending
  // three outfit references in a row should not have to reselect each time.
  const keptRole = roleSel.value || REGISTRY.defaults?.default_image_reference_role;
  const keptFid = fidSel.value || REGISTRY.defaults?.default_reference_fidelity;

  fillSelect(roleSel, Object.keys(roles), keptRole, (k) => roles[k]?.label ?? k);
  fillSelect(fidSel, Object.keys(fidelities), keptFid, (k) => fidelities[k]?.label ?? k);

  const paint = () => {
    if (hint) paintRoleHint(hint, roles[roleSel.value]);
  };
  roleSel.onchange = paint;
  paint();
}

/**
 * Send this analysis to Tab 1 as a configured reference.
 *
 * The difference from `sendAnalysisToBuilder` is the claim being made, not the
 * data: that one says "put these tags in the prompt", this one says "this
 * picture is a character sheet, follow it closely". The second is what people
 * mean most of the time, and until now the app had no way to express it.
 *
 * The file travels with it, so Tab 1 shows the same thumbnail rather than an
 * anonymous card — and it still never leaves the browser: `addImageReference`
 * re-reads it locally and only the tags go up.
 */
async function sendAnalysisAsReference() {
  if (!analysisResult || !analysisFile || !currentModel) return;
  const roleSel = $('#analysis-ref-role');
  const fidSel = $('#analysis-ref-fidelity');

  const ok = adoptImageReference({
    // The cropped bytes, so Tab 1's card shows the frame that was tagged
    // rather than the picture it was cut from. The tags below already
    // describe the crop; a thumbnail of the original would disagree with
    // them.
    file: await analysisBytes(),
    role: roleSel?.value,
    fidelity: fidSel?.value,
    // Already analysed here — handing the result over means Tab 1 does not
    // pay a second CPU pass on the same picture, which is ~2.5s on the EVA02
    // weights and would look like the button doing nothing.
    analysis: analysisResult,
  });
  if (!ok) return;

  $$('.main-tab').forEach((t) => t.classList.toggle('active', t.dataset.tab === 'prompt'));
  $$('.tab-panel').forEach((p) => p.classList.toggle('active', p.id === 'panel-prompt'));
  const label = REGISTRY.defaults?.image_reference_roles?.[roleSel?.value]?.label ?? 'reference';
  toast(`Sent to ${currentModel.name} as a ${label.toLowerCase()} reference`);
}

/**
 * WD returns danbooru underscore form. Rewrite it into whatever the target
 * model's tag_style asks for, deriving it from the registry rather than
 * naming any model here.
 *
 * The `space` case gives real spaces, matching what pony.md, sdxl.md and
 * anima.md all ask for. It used to give dashes, because that was the variant
 * the tag database served those models and the two paths must never inject
 * two different spellings of the same tag. The search path now serves `space`
 * out of the underscore rows, so both sides produce the same thing.
 *
 * The conversion is from the **underscore** form, never from dash. Dash
 * collapses word-internal hyphens and space separators into the same
 * character, so `t-shirt` and `long-hair` are indistinguishable and a naive
 * `-` to space gives `t shirt`. WD returns underscore form, so there is
 * nothing lossy in the path. Measured 20 Aug 2026 — see "Open: Pony gets
 * dashes" in the context doc.
 */
export function tagForModel(tag, model) {
  // ^_^ and o_o are faces, not two words.
  if (/^._.$/.test(tag)) return tag;
  switch (model?.tag_style) {
    case 'underscore': return tag;
    case 'space': return tag.replace(/_/g, ' ');
    // Prose models have no tag_style. Underscores read badly in a sentence,
    // so they become real spaces on the way into the brief.
    default: return tag.replace(/_/g, ' ');
  }
}

/**
 * Send the analysis into Tab 1. Where it lands depends on the target model:
 * a booru template has a tag list that carries weights through to generation,
 * so tags go there. Every other template has only a brief, so they are
 * appended as text rather than silently dropped.
 */
function sendAnalysisToBuilder() {
  if (!analysisResult || !currentModel) return;

  const picked = [
    ...(analysisResult.character ?? []),
    ...(analysisResult.general ?? []),
  ];
  if (!picked.length) {
    toast('Nothing to send — no tags passed the thresholds');
    return;
  }

  const mount = $('#builder-mount');
  const hasTagList = Boolean($('[data-bind="tag_pills"]', mount));
  const converted = picked.map((t) => ({
    tag: tagForModel(t.tag, currentModel),
    category_name: t.category_name ?? 'general',
  }));

  let added = 0;
  if (hasTagList) {
    for (const t of converted) {
      if (selectedTags.some((s) => s.tag === t.tag)) continue;
      selectedTags.push({ tag: t.tag, category_name: t.category_name, weight: 1.0 });
      added++;
    }
    setActiveTagIndex(selectedTags.length - 1);
    renderTagPills(mount, currentModel);
  } else {
    const brief = $('[data-bind="brief"]', mount);
    if (!brief) {
      toast(`${currentModel.name} has nowhere to put tags`);
      return;
    }
    const text = converted.map((t) => t.tag).join(', ');
    brief.value = brief.value.trim() ? `${brief.value.trim()}, ${text}` : text;
    brief.dispatchEvent(new Event('input', { bubbles: true }));
    added = converted.length;
  }

  $$('.main-tab').forEach((t) => t.classList.toggle('active', t.dataset.tab === 'prompt'));
  $$('.tab-panel').forEach((p) => p.classList.toggle('active', p.id === 'panel-prompt'));

  toast(
    added
      ? `${added} tag${added === 1 ? '' : 's'} sent to ${currentModel.name}`
      : `Already in ${currentModel.name}`
  );
}

function analysisError(code, message, onRetry) {
  const box = document.createElement('div');
  box.className = 'error-box';
  const msg = document.createElement('div');
  msg.innerHTML = `<span class="code"></span><br>`;
  msg.querySelector('.code').textContent = code;
  msg.append(message);
  box.appendChild(msg);
  if (onRetry) {
    const retry = document.createElement('button');
    retry.className = 'ghost';
    retry.textContent = 'Retry';
    retry.style.marginTop = '10px';
    retry.addEventListener('click', onRetry);
    box.appendChild(retry);
  }
  return box;
}

/**
 * What the model saw in the reference pictures, before it wrote the prompt.
 *
 * Collapsed, because on an ordinary good generation nobody needs it and it is
 * longer than the prompt. Open when something came out wrong: a pose that
 * missed is either a bad reading or a good reading badly compiled, and those
 * two have completely different fixes — one is the analysis prompt, the other
 * is the model's own file. Without this on screen they are the same bug.
 *
 * Not a segment. It is not part of the prompt, nothing copies it, and it must
 * never end up in the clipboard alongside something that is.
 */
export function referenceReadEl(text, title = 'What the model saw in your references') {
  const box = document.createElement('details');
  box.className = 'segment reference-read';

  const head = document.createElement('summary');
  head.className = 'segment-head';
  const label = document.createElement('span');
  label.className = 'segment-label';
  label.textContent = title;
  head.appendChild(label);

  const body = document.createElement('div');
  body.className = 'segment-body';
  // The analyst's own layout — REFERENCE 1, USE, IGNORE — carries meaning in
  // its line breaks, so it is shown as written rather than reflowed.
  body.style.whiteSpace = 'pre-wrap';
  body.textContent = text;

  box.append(head, body);
  return box;
}

function tagSection(title, tags, cls) {
  const wrap = document.createElement('div');
  wrap.className = 'segment';

  const head = document.createElement('div');
  head.className = 'segment-head';
  const label = document.createElement('span');
  label.className = 'segment-label';
  // Same rule as the generated segments above: these are the tagger's own
  // category names, and they travel with the tags.
  label.dataset.noI18n = '';
  label.textContent = `${title} — ${tags.length}`;
  const copy = document.createElement('button');
  copy.className = 'ghost';
  copy.textContent = 'Copy';
  copy.addEventListener('click', () =>
    copyText(tags.map((t) => t.tag).join(', '), `${title} copied`));
  head.append(label, copy);

  const grid = document.createElement('div');
  grid.className = 'tag-grid';
  for (const t of tags) {
    const pill = document.createElement('span');
    pill.className = `tag-pill ${cls}`;
    pill.append(t.tag);
    const conf = document.createElement('span');
    conf.className = 'tag-conf';
    conf.textContent = t.confidence.toFixed(2);
    pill.appendChild(conf);
    grid.appendChild(pill);
  }
  wrap.append(head, grid);
  return wrap;
}

function renderAnalysis(result) {
  const mount = $('#analysis-mount');
  mount.replaceChildren();

  $('#analysis-output-title').textContent = `Results — ${result.model}`;

  const top = result.ratings?.[0];
  if (top) mount.appendChild(tagSection('Rating', [top], 'meta'));
  if (result.character?.length) mount.appendChild(tagSection('Character', result.character, 'character'));
  if (result.general?.length) mount.appendChild(tagSection('General', result.general, 'general'));

  if (!result.general?.length && !result.character?.length) {
    const p = document.createElement('p');
    p.className = 'placeholder-tab';
    p.textContent =
      `Nothing scored above the thresholds (general ${result.thresholds.general}, ` +
      `character ${result.thresholds.character}). Lower them and run it again.`;
    mount.appendChild(p);
  }

  const note = document.createElement('p');
  note.className = 'field-note';
  note.textContent = `${result.took_ms} ms on the CPU.`;
  mount.appendChild(note);
}

/** Client-side mirror of the server's check, so an oversized file is refused
 *  before it is uploaded. The server enforces it again regardless.
 *
 *  `limits` is injectable so scripts/test-app.mjs can check the messages
 *  actually name the limit — the spec's requirement for this row is not just
 *  that the file is refused, but that the refusal says what the limit is.
 *  In the app it always comes from GET /api/taggers. */
export function analysisValidate(file, limits = TAGGERS?.limits ?? {}) {
  const allowed = limits.allowed_image_types ?? [];
  const maxMb = limits.max_image_mb ?? 20;
  if (allowed.length && !allowed.includes(file.type)) {
    return `${file.type || 'That file'} is not accepted. Allowed: ${allowed.join(', ')}.`;
  }
  if (file.size > maxMb * 1024 * 1024) {
    return `Image is ${(file.size / 1048576).toFixed(1)} MB. The limit is ${maxMb} MB.`;
  }
  return null;
}

export function analysisSetFile(file) {
  const problem = analysisValidate(file);
  if (problem) {
    $('#analysis-mount').replaceChildren(analysisError('rejected', problem));
    return;
  }
  analysisFile = file;
  analysisResult = null;
  describeReset();
  loadComfyMeta(file);

  const preview = $('#analysis-preview');
  const img = document.createElement('img');
  img.alt = file.name;
  img.src = URL.createObjectURL(file);
  img.addEventListener('load', () => URL.revokeObjectURL(img.src), { once: true });
  // The hint names the picture's real dimensions, which are not known until
  // it has decoded.
  img.addEventListener('load', updateCropBar, { once: true });
  // A damaged file, or something else renamed to .png.
  img.addEventListener('error', () => {
    if (analysisImg !== img) return;
    analysisFile = null;
    analysisImg = null;
    preview.replaceChildren();
    updateCropBar();
    analysisSetEnabled();
    $('#analysis-mount').replaceChildren(analysisError('rejected', `${file.name} could not be opened as a picture. It may be damaged.`));
  }, { once: true });

  // The selection box is mounted with the image and stays hidden until there
  // is a crop, rather than being created on first drag: one element, one id,
  // and renderCropBox can assume it exists.
  const box = document.createElement('div');
  box.className = 'crop-box';
  box.id = 'analysis-crop-box';
  box.hidden = true;
  for (const corner of ['nw', 'ne', 'sw', 'se']) {
    const handle = document.createElement('span');
    handle.className = `crop-handle ${corner}`;
    handle.dataset.corner = corner;
    box.appendChild(handle);
  }
  preview.replaceChildren(img, box);

  // A crop belongs to the picture it was drawn on. A new picture starts
  // uncropped, always.
  analysisImg = img;
  analysisCrop = null;
  analysisCropped = null;
  updateCropBar();

  $('#analysis-mount').replaceChildren();
  $('#analysis-output-title').textContent = 'Results';
  analysisSetEnabled();
}

async function runAnalysis() {
  if (!analysisFile || analysing) return;
  analysing = true;
  analysisSetEnabled();

  const mount = $('#analysis-mount');
  const note = document.createElement('p');
  note.className = 'field-note';
  note.textContent = 'Analysing…';
  mount.replaceChildren(note);

  const params = new URLSearchParams({ tagger: $('#tagger-select').value });
  const g = $('#analysis-general').value;
  const c = $('#analysis-character').value;
  if (g !== '') params.set('general_threshold', g);
  if (c !== '') params.set('character_threshold', c);

  try {
    // The crop if there is one, the original if not. Re-encoding can change
    // the type, so the header comes from the bytes actually being sent.
    const bytes = await analysisBytes();
    const res = await fetch(`/api/analyze?${params}`, {
      method: 'POST',
      headers: { 'content-type': bytes.type },
      body: bytes,
    });
    const data = await res.json().catch(() => ({
      error: 'bad_response',
      message: `The server returned ${res.status} with no JSON body.`,
    }));

    if (!res.ok) {
      mount.replaceChildren(analysisError(data.error ?? `http_${res.status}`, data.message ?? 'Analysis failed.', runAnalysis));
      return;
    }
    analysisResult = data;
    renderAnalysis(data);
  } catch (err) {
    // Server unreachable mid-request. Same shape as every other failure here.
    mount.replaceChildren(analysisError('unreachable', `Could not reach the server: ${err.message}`, runAnalysis));
  } finally {
    analysing = false;
    analysisSetEnabled();
  }
}

// ── Describe it: the picture in words (22 Sep 2026) ─────────
//
// Tags AND natural language from one picture, either or both. The words come
// from the "Written by" model through /api/analyze/describe; the tags, when
// there are any, go with it so it can say what they missed or got wrong.
let describeText = '';
let describeAbort = null;

function describeReset() {
  describeAbort?.abort();
  describeAbort = null;
  describeText = '';
  $('#analysis-describe-text')?.replaceChildren();
  paintDescribe();
}

function paintDescribe() {
  const box = $('#analysis-describe');
  if (!box) return;
  box.hidden = !analysisFile;
  const running = Boolean(describeAbort);
  const has = Boolean(describeText.trim()) && !running;
  $('#analysis-describe-run').disabled = !analysisFile || running;
  $('#analysis-describe-run').textContent = running ? 'Describing…' : describeText ? 'Describe again' : 'Describe it';
  $('#analysis-describe-copy').disabled = !has;
  $('#analysis-describe-send').disabled = !has || !currentModel;
  $('#analysis-describe-both').disabled = !has || !analysisResult || !currentModel;
}

/** Just the description paragraph(s) — not the character line or the check. */
function describeParagraph() {
  const m = /Description:\s*([\s\S]*?)(?:\n\s*(?:Characters|Tagger check):|$)/i.exec(describeText);
  return (m ? m[1] : describeText).trim();
}


let describeUnknown = [];

// Describe's own model (26 Sep 2026). Empty = "same as Written by", the old
// behaviour. Kept apart from PREFS.prompt_llm on purpose: comparing models on
// one picture must not change the model that writes everyone's prompts.
let describeModel = '';
let describeModelSignature = null;   // null, not '': an empty vision list must still build the default row

export function renderDescribeLlm(llm) {
  const sel = $('#analysis-describe-model');
  if (!sel || !llm) return;
  const groups = chatModelGroups(llm);
  // Vision only: a model that cannot see has nothing to say about a picture,
  // and offering it would just end in the no_vision error.
  const rows = [...groups.loaded, ...groups.available].filter((r) => r.vision);
  const signature = rows.map((r) => r.model).join(',');
  if (signature === describeModelSignature) return;
  describeModelSignature = signature;
  sel.replaceChildren(new Option('Same as Written by', ''));
  for (const r of rows) sel.appendChild(new Option(readableModel(r.model), r.model));
  sel.value = rows.some((r) => r.model === describeModel) ? describeModel : '';
  describeModel = sel.value;
}

function paintDescribeText(extra) {
  const host = $('#analysis-describe-text');
  const pre = document.createElement('div');
  pre.className = 'field-note';
  pre.style.cssText = 'white-space:pre-wrap;font-size:13px;line-height:1.55;margin-top:8px';
  pre.textContent = describeText || extra || '';
  host.replaceChildren(pre);
  // Suggested tags danbooru does not have. The model writes plausible ones,
  // and a tag the image model never saw in training does nothing in a prompt.
  if (describeUnknown.length) {
    const warn = document.createElement('p');
    warn.className = 'auth-message';
    warn.style.marginTop = '10px';
    warn.textContent = `Not real danbooru tags, so they will do nothing in a prompt: ${describeUnknown.join(', ')}`;
    host.appendChild(warn);
  }
}

async function runDescribe() {
  if (!analysisFile || describeAbort) return;
  describeAbort = new AbortController();
  const abort = describeAbort;
  describeText = '';
  describeUnknown = [];
  let failed = false;
  paintDescribeText('Waiting for the model…');
  paintDescribe();

  const tags = analysisResult
    ? [...(analysisResult.character ?? []), ...(analysisResult.general ?? [])].map((t) => t.tag).join(',')
    : '';
  try {
    const bytes = await analysisBytes();
    const query = new URLSearchParams({
      tags,
      ...(describeModel ? { model: describeModel } : {}),
      temperature: $('#analysis-describe-temp')?.value ?? '0.2',
      presence_penalty: $('#analysis-describe-penalty')?.value ?? '0',
    });
    const res = await fetch(`/api/analyze/describe?${query}`, {
      method: 'POST',
      headers: { 'content-type': bytes.type },
      body: bytes,
      signal: abort.signal,
    });
    if (!res.ok) {
      const body = await res.json().catch(() => ({}));
      paintDescribeText(`Could not describe it — ${body.message ?? body.error ?? res.status}`);
      return;
    }
    // Same SSE shape as the reference read-back.
    const reader = res.body.getReader();
    const decoder = new TextDecoder();
    let buffer = '';
    for (;;) {
      const { done, value } = await reader.read();
      if (done) break;
      buffer += decoder.decode(value, { stream: true });
      const frames = buffer.split('\n\n');
      buffer = frames.pop() ?? '';
      for (const frame of frames) {
        let event = 'message';
        let data = '';
        for (const line of frame.split('\n')) {
          if (line.startsWith('event:')) event = line.slice(6).trim();
          else if (line.startsWith('data:')) data += line.slice(5).trim();
        }
        if (!data) continue;
        let payload;
        try { payload = JSON.parse(data); } catch { continue; }
        if (event === 'queued') {
          paintDescribeText(`Waiting for the card — ${payload.position} ahead…`);
        } else if (event === 'token') {
          describeText += payload.text ?? '';
          paintDescribeText();
        } else if (event === 'done') {
          describeUnknown = payload.unknown ?? [];
          paintDescribeText();
        } else if (event === 'error') {
          failed = true;
          paintDescribeText(`${describeText}\n\nStopped — ${payload.message ?? payload.error}`);
        }
      }
    }
    if (!describeText.trim() && !failed) paintDescribeText('The model returned nothing. Try again, or pick a different model above.');
  } catch (err) {
    if (!abort.signal.aborted) paintDescribeText(`Could not describe it — ${err.message}`);
  } finally {
    if (describeAbort === abort) describeAbort = null;
    paintDescribe();
  }
}

/** Append text to the current Prompt Assist brief and switch to it. */
function sendToBrief(text, label) {
  const brief = $('[data-bind="brief"]', $('#builder-mount'));
  if (!brief) {
    toast(`${currentModel?.name ?? 'This model'} has no brief to put it in`);
    return false;
  }
  brief.value = brief.value.trim() ? `${brief.value.trim()}\n\n${text}` : text;
  brief.dispatchEvent(new Event('input', { bubbles: true }));
  $$('.main-tab').forEach((t) => t.classList.toggle('active', t.dataset.tab === 'prompt'));
  $$('.tab-panel').forEach((p) => p.classList.toggle('active', p.id === 'panel-prompt'));
  toast(`${label} sent to ${currentModel.name}`);
  return true;
}

// ── What ComfyUI wrote inside the picture ────────────────────
let comfyMeta = null;

function comfyReset() {
  comfyMeta = null;
  const box = $('#analysis-comfy');
  if (box) box.hidden = true;
}

/** Sent the ORIGINAL file, never the crop: re-encoding strips this. */
async function loadComfyMeta(file) {
  comfyReset();
  if (!file || file.type !== 'image/png') return;
  try {
    const res = await fetch('/api/analyze/meta', {
      method: 'POST',
      headers: { 'content-type': file.type },
      body: file,
    });
    if (!res.ok) return;
    const meta = await res.json();
    if (!meta.found) return;
    comfyMeta = meta;
    paintComfyMeta();
  } catch { /* nothing to show */ }
}

function paintComfyMeta() {
  const box = $('#analysis-comfy');
  const body = $('#analysis-comfy-body');
  body.replaceChildren();
  const row = (label, value) => {
    if (!value) return;
    const p = document.createElement('p');
    p.className = 'field-note';
    p.style.margin = '2px 0';
    const b = document.createElement('strong');
    b.textContent = `${label}: `;
    p.append(b, value);
    body.appendChild(p);
  };
  const s = comfyMeta.settings ?? {};
  row('Checkpoint', (comfyMeta.checkpoints ?? []).join(', '));
  row('LoRAs', (comfyMeta.loras ?? []).map((l) => `${l.name}${l.model != null ? ` @ ${l.model}` : ''}`).join(', '));
  row('Seed', comfyMeta.seed != null ? String(comfyMeta.seed) : '');
  row('Sampler', [comfyMeta.sampler, s.sampler_name, s.scheduler].filter(Boolean).join(' · '));
  row('Steps / CFG / denoise', [s.steps, s.cfg, s.denoise].filter((x) => x != null).join(' / '));
  if (comfyMeta.prompt) {
    const p = document.createElement('p');
    p.className = 'field-note';
    p.style.cssText = 'white-space:pre-wrap;margin:8px 0 0';
    p.textContent = `Prompt: ${comfyMeta.prompt}${comfyMeta.prompt_partial ? '  (built at run time — this is only the part that was typed)' : ''}`;
    body.appendChild(p);
  }
  $('#analysis-comfy-copy').disabled = !comfyMeta.prompt;
  $('#analysis-comfy-send').disabled = !comfyMeta.prompt;
  box.hidden = false;
}

function initComfyMeta() {
  $('#analysis-comfy-copy').addEventListener('click', () => copyText(comfyMeta?.prompt ?? '', 'Prompt copied'));
  $('#analysis-comfy-send').addEventListener('click', () => {
    if (comfyMeta?.prompt) sendToBrief(comfyMeta.prompt, 'The original prompt');
  });
}

function initDescribe() {
  initComfyMeta();
  $('#analysis-describe-run').addEventListener('click', runDescribe);
  $('#analysis-describe-model')?.addEventListener('change', (e) => { describeModel = e.target.value; });
  for (const [id, digits] of [['analysis-describe-temp', 2], ['analysis-describe-penalty', 1]]) {
    const input = $(`#${id}`);
    const shown = $(`#${id}-val`);
    input?.addEventListener('input', () => { if (shown) shown.textContent = Number(input.value).toFixed(digits); });
  }
  // copyText has the fallback for plain http, which is how the group reaches
  // the box - navigator.clipboard alone refuses there.
  $('#analysis-describe-copy').addEventListener('click', () => copyText(describeParagraph(), 'Description copied'));
  $('#analysis-describe-send').addEventListener('click', () => sendToBrief(describeParagraph(), 'Description'));
  // Tags first, into the tag list where the model has one (or the brief
  // where it does not), then the description into the brief.
  $('#analysis-describe-both').addEventListener('click', () => {
    sendAnalysisToBuilder();
    sendToBrief(describeParagraph(), 'Tags and description');
  });
  paintDescribe();
}

export async function initAnalysis() {
  initDescribe();
  try {
    TAGGERS = await fetch('/api/taggers').then((r) => r.json());
  } catch {
    TAGGERS = { taggers: [], available: 0, limits: {} };
  }

  const select = $('#tagger-select');
  const badge = $('#tagger-badge');
  select.replaceChildren();

  // The one picked under Your account, where it is one that can run.
  const mine = (TAGGERS.taggers ?? []).find((t) => t.available && t.key === PREFS?.default_tagger)?.key;
  for (const t of TAGGERS.taggers ?? []) {
    const opt = document.createElement('option');
    opt.value = t.key;
    opt.textContent = t.available ? `${t.name} — ${t.device.toUpperCase()}` : `${t.name} — unavailable`;
    opt.disabled = !t.available;
    if (mine ? t.key === mine : t.default) opt.selected = true;
    select.appendChild(opt);
  }

  // All of them at once, merged the way a reference picture's are: animetimm
  // leads and WD EVA02 adds what it lacks (22 Sep 2026). Only worth offering
  // where there is more than one to merge.
  if ((TAGGERS.taggers ?? []).filter((t) => t.available).length > 1) {
    const opt = document.createElement('option');
    opt.value = 'all';
    opt.textContent = 'All taggers — more tags, a little slower';
    select.appendChild(opt);
  }

  if (!TAGGERS.available) {
    const opt = document.createElement('option');
    opt.textContent = 'No tagger available';
    select.replaceChildren(opt);
    select.disabled = true;
    badge.textContent = 'unavailable';
    const why = (TAGGERS.taggers ?? []).find((t) => t.detail)?.detail;
    $('#analysis-mount').replaceChildren(
      analysisError(
        'tagger_unavailable',
        why
          ? `Image taggers are not set up yet. The owner of this server can add them from Setup, in the Menu at the top. (${why})`
          : 'Image taggers are not set up yet. The owner of this server can add them from Setup, in the Menu at the top.'
      )
    );
  } else {
    badge.textContent = `${TAGGERS.available} of ${TAGGERS.total} ready`;
  }

  // The threshold boxes start at the chosen tagger's own tuned cut-offs, and
  // follow it when the choice changes. They were hard-coded to WD's numbers,
  // which hid animetimm's characters - see taggers.mjs list().
  const fillThresholds = () => {
    // "All taggers" runs the primary first, so its numbers are the ones to show.
    const t = select.value === 'all'
      ? (TAGGERS.taggers ?? []).find((x) => x.default && x.available) ?? (TAGGERS.taggers ?? [])[0]
      : (TAGGERS.taggers ?? []).find((x) => x.key === select.value);
    if (t?.general_threshold != null) $('#analysis-general').value = t.general_threshold;
    if (t?.character_threshold != null) $('#analysis-character').value = t.character_threshold;
  };
  fillThresholds();
  select.addEventListener('change', fillThresholds);

  const limits = TAGGERS.limits ?? {};
  if (limits.allowed_image_types) {
    $('#dropzone-limits').textContent =
      `${limits.allowed_image_types.map((t) => t.split('/')[1].toUpperCase()).join(', ')} · up to ${limits.max_image_mb} MB`;
  }

  const dz = $('#analysis-dropzone');
  const input = $('#analysis-file');
  dz.addEventListener('click', () => input.click());
  dz.addEventListener('keydown', (e) => {
    if (e.key === 'Enter' || e.key === ' ') { e.preventDefault(); input.click(); }
  });
  // A video opens the frame picker instead; a frame chosen there comes back
  // through analysisSetFile like any dropped picture.
  const framePicker = createFramePicker({
    mount: $('#analysis-frames'),
    onUse: (file) => {
      analysisSetFile(file);
      $('#analysis-preview').scrollIntoView({ behavior: 'smooth', block: 'center' });
      toast(`${file.name} is the picture now`);
    },
    sends: frameSends,
    makeZip,
    toast,
  });
  const takeFile = (file) => {
    if (file.type.startsWith('video/')) framePicker.open(file);
    else analysisSetFile(file);
  };

  input.addEventListener('change', () => {
    if (input.files?.[0]) takeFile(input.files[0]);
    // So choosing the same video again, after closing it, reopens it.
    input.value = '';
  });

  for (const type of ['dragenter', 'dragover']) {
    dz.addEventListener(type, (e) => { e.preventDefault(); dz.classList.add('dragover'); });
  }
  for (const type of ['dragleave', 'drop']) {
    dz.addEventListener(type, (e) => { e.preventDefault(); dz.classList.remove('dragover'); });
  }
  dz.addEventListener('drop', (e) => {
    const file = e.dataTransfer?.files?.[0];
    if (file) takeFile(file);
  });

  $('#analysis-run').addEventListener('click', runAnalysis);
  initCrop();

  const allTags = () => [
    ...(analysisResult?.character ?? []),
    ...(analysisResult?.general ?? []),
  ].map((t) => t.tag);

  $('#analysis-copy-all').addEventListener('click', () => {
    if (analysisResult) copyText(allTags().join(', '), 'All tags copied');
  });
  $('#analysis-copy-general').addEventListener('click', () => {
    if (analysisResult) copyText((analysisResult.general ?? []).map((t) => t.tag).join(', '), 'General tags copied');
  });
  $('#analysis-to-builder').addEventListener('click', sendAnalysisToBuilder);
  $('#analysis-to-reference')?.addEventListener('click', sendAnalysisAsReference);

  analysisSetEnabled();
}
