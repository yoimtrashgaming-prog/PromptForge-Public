// What every part of the page needs: element lookup, the registry, the current model and result, small helpers.

export const $ = (sel, root = document) => root.querySelector(sel);
/** Inside the ComfyUI window: prompting, chat and analysis, nothing else. */
// Guarded: scripts/test-app.mjs imports this file in Node, where there is no
// document, and an unguarded read at load fails the whole suite.
export const EMBED = typeof document !== 'undefined' && document.documentElement.classList.contains('embed');
export const $$ = (sel, root = document) => [...root.querySelectorAll(sel)];

export let REGISTRY = null;      // { defaults, models: [] }
export let currentType = 'image';
export let currentModel = null;
let templateCache = new Map();
export let lastResult = null;    // { segments: [...], referenceRead, simple }
// Structured or Simple, for models that declare `simple_prompt`. Per browser,
// like the node persists it per workflow. See setupPromptStyle().
export const PROMPT_STYLE_KEY = 'pf.promptStyle';
export let promptStyle = (() => {
  try {
    return localStorage.getItem(PROMPT_STYLE_KEY) === 'simple' ? 'simple' : 'structured';
  } catch {
    return 'structured';
  }
})();
export let history = [];         // for undo
// A continued story: every part in order and the one on screen. Null until
// one is planned: { idea, beats, parts, at }, a part not written yet is null.
// lastResult is always parts[at]. See story.js.
export let story = null;
export let generating = false;

/**
 * "hf.co/someone/Qwen3.8-27B-Uncensored-GGUF:Q6_K" -> "Qwen3.8 27B Uncensored · Q6_K".
 * For reading only: the full id stays the value everywhere, and the tooltip.
 */
export function readableModel(id) {
  const parts = String(id ?? '').split('/');
  const last = parts.pop();
  if (!parts.length) return last;
  const i = last.lastIndexOf(':');
  const maker = parts.pop();
  const name = (i > 0 ? last.slice(0, i) : last).split('-').filter((w) => !/^gguf$/i.test(w) && w !== maker).join(' ');
  return i > 0 ? `${name} · ${last.slice(i + 1)}` : name;
}

// ── toast ────────────────────────────────────────────────────
let toastTimer;
/** Up long enough to read: an error is often two sentences. */
export function toast(message, ms = Math.min(9000, Math.max(1700, String(message).length * 60))) {
  let el = $('#toast');
  if (!el) {
    el = document.createElement('div');
    el.id = 'toast';
    el.className = 'toast';
    el.setAttribute('role', 'status');
    document.body.appendChild(el);
  }
  el.textContent = message;
  el.classList.add('show');
  clearTimeout(toastTimer);
  toastTimer = setTimeout(() => el.classList.remove('show'), ms);
}

// ── a picture, full size ─────────────────────────────────────
// Over the page, from any thumbnail of a picture the person added (12 Oct
// 2026: the tiles are too small to tell which picture is which). A click
// anywhere, the close button or Escape puts it away.
export function openPicture(src, caption = '') {
  if (!src) return;
  let view = $('#picture-view');
  if (!view) {
    view = document.createElement('figure');
    view.id = 'picture-view';
    view.className = 'picture-view';
    view.setAttribute('role', 'dialog');
    view.setAttribute('aria-modal', 'true');
    view.setAttribute('aria-label', 'Picture, full size');
    const close = document.createElement('button');
    close.type = 'button';
    close.textContent = '×';
    close.setAttribute('aria-label', 'Close');
    const img = document.createElement('img');
    img.alt = '';
    const cap = document.createElement('figcaption');
    view.append(close, img, cap);
    view.addEventListener('click', () => { view.hidden = true; });
    document.addEventListener('keydown', (e) => { if (e.key === 'Escape' && !view.hidden) view.hidden = true; });
    document.body.appendChild(view);
  }
  $('img', view).src = src;
  $('img', view).alt = caption;
  $('figcaption', view).textContent = caption;
  view.hidden = false;
  $('button', view).focus();
}

function execCommandCopy(text) {
  const ta = document.createElement('textarea');
  ta.value = text;
  ta.style.position = 'fixed';
  ta.style.opacity = '0';
  document.body.appendChild(ta);
  ta.select();
  const ok = document.execCommand('copy');
  ta.remove();
  return ok;
}

export async function copyText(text, label = 'Copied') {
  // The async clipboard API needs both a secure context and a focused
  // document, and rejects rather than falling back on its own. Plain http://
  // over the tailnet fails the first condition; a click landing while the
  // window is unfocused fails the second. execCommand covers both, so it is
  // the fallback rather than the alternative branch.
  if (navigator.clipboard && window.isSecureContext) {
    try {
      await navigator.clipboard.writeText(text);
      return toast(label);
    } catch {
      /* fall through */
    }
  }
  try {
    if (execCommandCopy(text)) return toast(label);
  } catch {
    /* fall through */
  }
  toast('Copy failed — select the text and copy manually');
}

// ── registry-driven UI ───────────────────────────────────────
export function modelsOfType(type) {
  return REGISTRY.models.filter((m) => m.type === type);
}

// The quality preset, remembered across model switches and starting at None.
//
// Session state rather than a saved preference: it follows you while you work
// and starts clean next time. The registry's default_quality_preset is still
// what a preset MEANS for each model; this is only which one is selected.
export let qualityPreset = '';
// Where that choice sat in its own model's list, captured at selection time.
export let qualityPresetIndex = -1;
export let QUALITY_PRESET_KEYS = [];

/**
 * Which preset to select after a model switch.
 *
 * fillSelect has just marked the registry's default as selected, which is
 * right on a first visit and wrong every time after: switching from
 * Illustrious to Pony would put a ladder back even though you had turned it
 * off.
 *
 * Three rules, in order:
 *
 * 1. **None stays None.** Never turn a deliberate "no quality tags" into tags.
 * 2. **The same name wins** where the new model has it. Illustrious, SDXL and
 *    Anima share masterpiece / standard, so most switches are exact.
 * 3. **Otherwise, the same position.** Pony's presets are score ladders with
 *    their own names - `standard_ladder`, `extended_ladder` - so nothing
 *    matches by name, and falling to None would mean picking a ladder again on
 *    every switch. Position carries the intent that survives translation:
 *    second in the list is the stronger option in both vocabularies.
 *
 * `hasRegistryNone` is SDXL, which declares its own empty preset called
 * `none`; there the empty value is spelled `none` instead of ''.
 */
export function presetForModel(remembered, rememberedIndex, keys, hasRegistryNone = false) {
  const noneValue = hasRegistryNone ? 'none' : '';
  if (!remembered || remembered === 'none') return noneValue;
  if (keys.includes(remembered)) return remembered;

  // Same position. The index is captured when the choice is MADE, not read off
  // the current model - by the time this runs the key list has already been
  // replaced with the new model's, so looking the name up here would always
  // miss. That was a real bug in the first cut of this function.
  if (Number.isInteger(rememberedIndex) && rememberedIndex >= 0 && keys[rememberedIndex]) {
    return keys[rememberedIndex];
  }
  return noneValue;
}

export function fillSelect(el, values, selected, labelFn = String) {
  if (!el) return;
  el.innerHTML = '';
  for (const v of values) {
    const opt = document.createElement('option');
    opt.value = String(v);
    opt.textContent = labelFn(v);
    if (String(v) === String(selected)) opt.selected = true;
    el.appendChild(opt);
  }
}

export const prettify = (s) =>
  String(s).replace(/_/g, ' ').replace(/^\w/, (c) => c.toUpperCase());

export async function loadTemplate(name) {
  if (templateCache.has(name)) return templateCache.get(name);
  const html = await fetch(`/templates/${name}.html`).then((r) => {
    if (!r.ok) throw new Error(`template ${name} failed to load (${r.status})`);
    return r.text();
  });
  templateCache.set(name, html);
  return html;
}

// Another file cannot assign to a variable it imports, so those that need to call these.
export function setQualityPresetKeys(value) { return (QUALITY_PRESET_KEYS = value); }
export function setQualityPreset(value) { return (qualityPreset = value); }
export function setQualityPresetIndex(value) { return (qualityPresetIndex = value); }
export function setPromptStyle(value) { return (promptStyle = value); }
export function setLastResult(value) { return (lastResult = value); }
export function setStory(value) { return (story = value); }
export function setCurrentType(value) { return (currentType = value); }
export function setHistory(value) { return (history = value); }
export function setGenerating(value) { return (generating = value); }
export function setCurrentModel(value) { return (currentModel = value); }
export function setRegistry(value) { return (REGISTRY = value); }
