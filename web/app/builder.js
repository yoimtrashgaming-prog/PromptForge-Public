// The Build panel: the model picker, templates, sliders, camera, lighting, length, and what a request carries.
import { attachBriefVars, detachBriefVars } from '../brief-vars.js';
import { attachSongStyle, detachSongStyle } from '../song-style.js';
import { applySegmentPrefs, PREFS, renderSegmentToggles } from './account.js';
import { analysisSetEnabled, fillAnalysisReferenceControls } from './analysis.js';
import {
  $, $$, currentModel, currentType, fillSelect, generating, loadTemplate, modelsOfType, presetForModel,
  prettify, QUALITY_PRESET_KEYS, qualityPreset, qualityPresetIndex, REGISTRY, setCurrentModel,
  setHistory, setQualityPreset, setQualityPresetIndex, setQualityPresetKeys,
} from './core.js';
import {
  clampDuration, directorSegments, layoutStudio, restoreFrames, setupDirector, setupFormatToggle,
  setupI2vReference, setupLayoutStudio, stashFrames, wantsLayout,
} from './frames-and-layout.js';
import { clearOutput, generate, updateActionButtons } from './generate.js';
import { imageReferences, renderTagPills, selectedTags, setupImageReference, setupTagBuilder } from './image-reference.js';
import { bringBack, keepWork, lastOfType } from './keep.js';
import { refreshSystemPrompts } from './library.js';
import { renderPromptLlm } from './llm-picker.js';
import { openBackendPanel } from './randomizer.js';
import {
  ALONE, closeReadback, DIRECTOR_KEYFRAMES, FRAME_MODES, isFrame, isOneMotion, kindsOf,
  peopleBoxesOf, releasePreviews, setupPromptStyle, setupReferences, takesWho, whoOf,
} from './references.js';
import { loadRenderOptions } from './render.js';
import { refreshStatus, setGenerateEnabled } from './status.js';

// ── what the person set up, per model ────────────────────────
//
// The brief is carried to whatever model comes next (see renderBuilder); this
// is the rest of the builder, and it is carried back only to the SAME model.
// Reported 11 Sep 2026 by a user: pictures in the h3 Director, a detour to
// an image model, and back to h3 with an empty panel — "the brief is the only
// part that is saved". Per model, because a Director setup means nothing to
// Anima. This is input only; the output is kept per model in keep.js. The
// settings survive a reload too (23 Dec 2026, see builderState); pictures do
// not, because a File cannot go into sessionStorage.
const builderStash = new Map();

// The Cast list's cards, per model like builderStash: Map(model key -> Map(character number -> card)).
// See the Cast list in setupReferences.
const castStash = new Map();
export const CAST_MAX = 600;
export function castStateFor(key) {
  if (!castStash.has(key)) castStash.set(key, new Map());
  return castStash.get(key);
}

/** The settings on screen, as plain values. */
function readControls(mount) {
  // Controls by data-bind, counted first so a name used more than once (one
  // per card) is skipped rather than restored into the wrong card. The clip
  // editor, the tiles and the picture cards are left out: the editor's fields write into
  // whichever tile is selected, and the tiles carry their own values below.
  const els = $$('input[data-bind], select[data-bind], textarea[data-bind]', mount)
    .filter((el) => el.type !== 'file' && el.dataset.bind !== 'brief' &&
      !el.closest('.mmd-tile, [data-bind="clip_editor"], [data-bind="imgref_list"]'));
  const count = new Map();
  for (const el of els) count.set(el.dataset.bind, (count.get(el.dataset.bind) ?? 0) + 1);
  const controls = {};
  for (const el of els) {
    if (count.get(el.dataset.bind) !== 1) continue;
    controls[el.dataset.bind] =
      el.type === 'checkbox' || el.type === 'radio' ? { checked: el.checked } : { value: el.value };
  }
  return controls;
}

function stashBuilder(key, mount) {
  // Director tiles. The File is what makes one rebuildable. Previews are
  // released here because the rebuild drops these nodes, and a blob URL
  // outlives its element.
  const refs = [];
  for (const t of $$('.mmd-tile', mount)) {
    if (t._file) {
      refs.push({ file: t._file, data: { ...t.dataset }, encoded: t._encoded ?? null, frames: t._frames ?? null });
    }
    releasePreviews(t);
  }
  builderStash.set(key, {
    controls: readControls(mount), tags: [...selectedTags], refs, pictures: [...imageReferences], ...stashFrames(mount),
  });
}

// The brief a reload brings back, for the first builder drawn after it.
let bootBrief = '';

/** Everything typed and set, for keep.js to store. No pictures. */
export function builderState() {
  const mount = $('#builder-mount');
  const models = Object.fromEntries([...builderStash].map(([key, s]) => [key, { controls: s.controls, tags: s.tags }]));
  if (mount.dataset.model) models[mount.dataset.model] = { controls: readControls(mount), tags: selectedTags };
  return { brief: $('[data-bind="brief"]', mount)?.value ?? '', shots: shotBriefs, length: lengthChoice, models };
}

export function setBuilderState(state) {
  bootBrief = state?.brief ?? '';
  shotBriefs = state?.shots ?? [];
  if (state?.length) lengthChoice = state.length;
  for (const [key, s] of Object.entries(state?.models ?? {})) builderStash.set(key, s);
}

/** Put the stashed controls back. Only where the value differs, so a control
 *  that is already right (a preset carried globally, a segment toggle read
 *  from the account) fires nothing, and a select only takes a value it still
 *  offers. The events are what lets each control's own handler catch up. */
function restoreControls(mount, stash) {
  for (const [bind, saved] of Object.entries(stash?.controls ?? {})) {
    const els = $$(`[data-bind="${bind}"]`, mount);
    if (els.length !== 1) continue;
    const el = els[0];
    if ('checked' in saved) {
      if (el.checked === saved.checked) continue;
      el.checked = saved.checked;
    } else {
      if (el.value === saved.value) continue;
      if (el.tagName === 'SELECT' && ![...el.options].some((o) => o.value === saved.value)) continue;
      el.value = saved.value;
    }
    el.dispatchEvent(new Event('input', { bubbles: true }));
    el.dispatchEvent(new Event('change', { bubbles: true }));
  }
}

// The per-shot boxes (3 Oct 2026). People were writing "shot 1 this happens,
// shot 2 that" into the brief, so a template with a shot_briefs block shows one
// box per picked shot, and none on Auto. The server folds them into the brief -
// see foldShotBriefs() in server/shots.mjs. Kept here rather than in the DOM so
// changing the count, or switching model and back, does not lose what was typed.
let shotBriefs = [];

function renderShotBriefs(mount) {
  const block = $('[data-bind="shot_briefs"]', mount);
  const select = $('[data-bind="shots"]', mount);
  if (!block || !select) return;
  const n = Number(select.value);
  const count = Number.isInteger(n) && n > 0 ? n : 0;
  block.replaceChildren();
  block.hidden = !count;
  for (let i = 0; i < count; i++) {
    const label = document.createElement('label');
    label.className = 'field shot-brief';
    const name = document.createElement('span');
    name.textContent = `Shot ${i + 1}`;
    const box = document.createElement('textarea');
    box.rows = 2;
    box.placeholder = count === 1 ? 'What happens in the shot' : `What happens in shot ${i + 1}`;
    box.value = shotBriefs[i] ?? '';
    box.addEventListener('input', () => { shotBriefs[i] = box.value; });
    label.append(name, box);
    block.append(label);
  }
}

/** What is typed in the visible shot boxes, in order; empty when there are none. */
export function readShotBriefs() {
  const block = $('[data-bind="shot_briefs"]', $('#builder-mount'));
  return block && !block.hidden ? $$('textarea', block).map((el) => el.value) : [];
}

// Only the newest switch draws. A form that came back slowly used to land on
// top of the model picked after it: the page said H3 and showed Wan's builder
// (21 Dec 2026, a first Wan template that took 14 s behind the tagger loading).
let builderTurn = 0;

async function renderBuilder(model) {
  const turn = ++builderTurn;
  const mount = $('#builder-mount');

  // What the person has typed, carried across the rebuild.
  //
  // Each model has its own template, so switching one replaces this whole
  // subtree and the <textarea> goes with it. Reported 27 Aug 2026: type a
  // brief, switch model, lose the brief. Clearing the OUTPUT on a switch is
  // deliberate and required — "a user must never see one model's result
  // sitting under another model's name" — but the brief is not output. It is
  // the thing they came to write, and switching target is the most ordinary
  // reason to want it kept: the same idea, aimed at a different model.
  //
  // Read before the innerHTML assignment, because after it the old node is
  // gone. Empty on first render, which restores to empty and changes nothing.
  const carried = $('[data-bind="brief"]', mount)?.value ?? bootBrief;

  // Everything else, kept per model — see builderStash.
  if (mount.dataset.model) stashBuilder(mount.dataset.model, mount);
  const stash = builderStash.get(model.key) ?? null;

  const html = await loadTemplate(model.template);
  if (turn !== builderTurn) return;
  // The System prompt row is one element that moves into each builder, so it
  // steps out before the old one is thrown away.
  const sysprompt = $('#sysprompt-fold');
  mount.after(sysprompt);
  mount.innerHTML = html;
  mount.dataset.model = model.key;
  bootBrief = '';
  const before = $('.builder > .fold', mount) ?? $('[data-bind="generate"]', mount)?.closest('.builder > *');
  if (before) before.before(sysprompt);

  if (carried) {
    const brief = $('[data-bind="brief"]', mount);
    if (brief) {
      brief.value = carried;
      // Anything keyed to the brief — the generate button's enabled state, a
      // counter — listens for input rather than reading on a timer, and a
      // programmatic assignment fires nothing on its own.
      brief.dispatchEvent(new Event('input', { bubbles: true }));
    }
  }

  $('#builder-title').textContent = `Build · ${model.label}`;
  // Image models only — owner's call, 5 Sep 2026. Gated on `type` from the
  // registry, so this names no model and a seventh image model inherits it.
  // The video models want timed shots and camera moves, which a bag of
  // Danbooru appearance tags is the wrong shape for.
  const rbtn = $('#btn-randomizer');
  if (rbtn) rbtn.hidden = model.type !== 'image';
  // Variables come from the same lists, so they follow the same rule.
  const varsBrief = $('[data-bind="brief"]', mount);
  if (model.type === 'image' && varsBrief) attachBriefVars(varsBrief);
  else detachBriefVars();
  // The song Style picker mounts wherever a template gives it a slot.
  if ($('[data-bind="song_style"]', mount)) attachSongStyle(mount);
  else detachSongStyle();
  const badge = $('#format-badge');
  badge.textContent = model.format_label;
  badge.className = `badge ${model.badge ?? ''}`;

  // Buttons and selects, all from the registry entry.
  const gen = $('[data-bind="generate"]', mount);
  if (gen) {
    gen.textContent = model.gen_button ?? 'Generate';
    gen.className = 'primary';
    gen.title = 'Ctrl+Enter';
    gen.addEventListener('click', () => {
      // The panel gives the slot back before the first token arrives. The
      // read-back has done its job by the time somebody presses this, and
      // watching a prompt stream in is the thing they pressed it for.
      closeReadback();
      generate();
    });
  }

  setQualityPresetKeys(Object.keys(model.quality_presets ?? {}));
  if (model.quality_presets) {
    fillSelect(
      $('[data-bind="quality_preset"]', mount),
      Object.keys(model.quality_presets),
      model.default_quality_preset,
      prettify
    );
    // "None", added 22 Aug 2026. Not a registry preset - it is the absence of
    // one - so it is added here rather than invented in models.yaml, and its
    // empty value means collectControls sends quality_preset: false. The
    // server turns that into an explicit instruction, because a model asked
    // for a prompt with no guidance about quality tags adds its own.
    const q = $('[data-bind="quality_preset"]', mount);
    if (q) {
      // SDXL already declares a registry preset called `none`, an empty tag
      // list. Appending a second entry labelled None would put two of them in
      // one dropdown, so the registry's own wins where it exists - it means
      // the same thing and it is the model's own vocabulary.
      const hasRegistryNone = QUALITY_PRESET_KEYS.includes('none');
      if (!hasRegistryNone) {
        const none = document.createElement('option');
        none.value = '';
        none.textContent = 'None';
        q.appendChild(none);
      }

      q.value = presetForModel(qualityPreset, qualityPresetIndex, QUALITY_PRESET_KEYS, hasRegistryNone);
      if (!q.dataset.bound) {
        q.addEventListener('change', () => {
          setQualityPreset(q.value);
          setQualityPresetIndex(QUALITY_PRESET_KEYS.indexOf(q.value));
        });
        q.dataset.bound = '1';
      }
    }
  }
  fillSelect($('[data-bind="source_tag"]', mount), model.source_tags ?? [], model.default_source_tag);
  // `styles` is a label -> tag-list map on the models that carry tags (anima),
  // a label -> prose block map on krea2 (pasted by server/style.mjs), and may
  // be a plain array of labels. The selector
  // only ever shows the labels, so both shapes collapse to the same list here
  // - exactly how quality_presets is read a few lines up. The tags do reach
  // the client in the registry payload, same as the quality ladders; nothing
  // renders them, and it is the server that expands the chosen one.
  const styleOptions = Array.isArray(model.styles)
    ? model.styles
    : Object.keys(model.styles ?? {});
  fillSelect($('[data-bind="style"]', mount), styleOptions, model.default_style);
  fillSelect($('[data-bind="aspect_ratio"]', mount), model.aspect_ratios ?? [], model.default_aspect_ratio);
  fillSelect($('[data-bind="mode"]', mount), model.modes ?? [], model.default_mode);
  fillSelect($('[data-bind="duration"]', mount), model.durations ?? [], model.default_duration, (d) => `${d} sec`);
  fillSelect($('[data-bind="shots"]', mount), model.shot_counts ?? [], model.default_shots);
  $('[data-bind="shots"]', mount)?.addEventListener('change', () => renderShotBriefs(mount));
  renderShotBriefs(mount);
  fillSelect($('[data-bind="quality_mode"]', mount), model.quality_modes ?? [], model.default_quality_mode);
  fillSelect($('[data-bind="i2v_mode"]', mount), model.i2v_modes ?? [], model.default_i2v_mode);
  fillSelect($('[data-bind="director_frame_rate"]', mount),
    model.director_frame_rates ?? [], model.director_default_frame_rate, (f) => `${f} fps`);
  fillSelect($('[data-bind="model_size"]', mount), model.model_sizes ?? [], model.default_model_size);
  fillSelect($('[data-bind="frame_count"]', mount), model.frame_counts ?? [], model.default_frame_count);
  renderSliders(mount, model);
  // Before restoreControls, so a Camera pick comes back with the rest.
  setupTiles(mount, model);
  // Template fields the registry switches on and off. Hidden is enough to
  // stop them being sent: collectControls skips anything inside [hidden].
  const audioField = $('[data-bind="audio"]', mount)?.closest('label');
  if (audioField) audioField.hidden = !model.supports_audio;
  for (const trait of ['keep', 'drop']) {
    const field = $(`[data-bind="${trait}"]`, mount)?.closest('label');
    if (field) field.hidden = !(model.reference_traits ?? []).includes(trait);
  }

  // Custom negative starts empty, like Custom positive (22 Oct 2026). It held
  // negative_defaults until then, but the server puts those back itself
  // (ensureDefaults), and a box that is full on arrival never reads as yours.

  const thinking = $('[data-bind="thinking"]', mount);
  if (thinking) thinking.checked = Boolean(model.thinking);

  setupTagBuilder(mount, model);
  if (stash?.tags?.length) {
    selectedTags.push(...stash.tags);
    renderTagPills(mount, model);
  }

  const layerHints = $('[data-bind="layer_hints"]', mount);
  if (layerHints && model.layers) {
    layerHints.innerHTML = model.layers.map((l) => `<li>${l}</li>`).join('');
  }

  // H3 reference roles. The row lives inside a <template>, whose content is
  // a separate document fragment — querySelectorAll on the mount does not
  // reach it, so populate the fragment itself and every already-cloned row.
  // h3's clip tiles hold no role select of their own — the Director panel has
  // one shared editor — so the only host left is the mount. The template lookup
  // stays for any model that still uses a per-row select.
  const roleHosts = [
    ...$$('template[data-bind="reference_row"]', mount).map((t) => t.content),
    mount,
  ];
  for (const host of roleHosts) {
    for (const sel of host.querySelectorAll('[data-bind="role"]')) {
      fillSelect(sel, model.reference_roles ?? [], null, prettify);
    }
  }

  setupReferences(mount, model, stash?.refs);
  setupImageReference(mount, model, stash?.pictures);
  // Tab 3's "send as reference" selectors read the same registry vocabulary,
  // and its button's enabled state depends on whether THIS template has a
  // reference list — so both follow the model switch rather than being set
  // once at boot.
  fillAnalysisReferenceControls();
  analysisSetEnabled();
  setupI2vReference(mount, model);
  setupDirector(mount, model);
  setupPromptStyle(mount, model);

  // Tips panel, derived from registry flags rather than named models.
  const tips = $('[data-bind="tips"]', mount);
  if (tips) {
    const lines = [];
    if (model.photographic_language) {
      lines.push('This model follows camera facts more reliably than style adjectives — focal length, aperture and light direction beat "cinematic".');
    }
    // No word target is advertised here. The ceilings came out of
    // prompts/image/*.md on 26 Aug 2026 — "screw limits, we have a manual
    // override" — so a tip naming a band was describing a rule the model is
    // never told and nothing enforces.
    if (model.expands_character_tags) lines.push('Character names get expanded into feature descriptions — this base model has no danbooru character knowledge.');
    if (!model.has_negative) lines.push('No negative prompt on this model; exclude things by describing what is there instead.');
    tips.innerHTML = lines.map((l) => `<p>${l}</p>`).join('');
  }
  setupFormatToggle(mount);
  setupLayoutStudio(mount, model);

  // data-show="field" hides a block when the registry value is absent/false.
  for (const el of $$('[data-show]', mount)) {
    const key = el.getAttribute('data-show');
    const val = model[key];
    if (!val || (Array.isArray(val) && !val.length)) el.hidden = true;
  }

  // After data-show, never before: a model with has_negative:false has already
  // had its negative field hidden by the loop above, and this only ever hides.
  applySegmentPrefs(mount, model);

  // Counters.
  //
  // There used to be a word counter here too, scoring the brief against
  // `model.word_target`. It was removed on 26 Aug 2026 because it was measuring
  // the wrong text: `word_target` is the band for the model's OUTPUT, and the
  // counter applied it to the person's INPUT — so a normal twelve-word brief
  // on wan painted red against 80–120, asserting a rule that does not exist.
  // Nothing truncated; the UI was simply lying.
  //
  // `word_target` itself stays. It feeds the tips line above, which is
  // advisory and accurate, and `npm run dialect` measures against it. What
  // replaced the counter is the Length control in renderSliders, which is off
  // by default and is about the output, where a length rule belongs.
  const brief = $('[data-bind="brief"]', mount);
  const charCounter = $('[data-bind="char_counter"]', mount);
  const forbidden = $('[data-bind="forbidden_words"]', mount);

  // A model running without some of its reference files says so (20 Oct
  // 2026). Until then H3 without MiniMax's guides was quietly worse, and
  // nothing on the page told anyone why. `reference_setup` names the Setup
  // section that installs them, so the owner gets a way to fix it.
  if (model.references_missing) {
    const note = document.createElement('p');
    note.className = 'auth-message error references-notice';
    const owner = !$('#btn-backend').hidden;
    note.textContent = `${model.label}'s prompt guides aren't installed, so it is running in a reduced mode. `;
    if (owner && model.reference_setup) {
      const link = document.createElement('a');
      link.href = '#';
      link.textContent = 'Set them up';
      link.addEventListener('click', (e) => {
        e.preventDefault();
        openBackendPanel(null).then(() =>
          $(`.setup-sec[data-sec="${model.reference_setup}"]`)?.scrollIntoView({ block: 'start' })
        );
      });
      note.append(link);
    } else if (model.reference_setup) {
      note.append('Ask the owner to install them from Setup.');
    }
    ($('.builder', mount) ?? mount).prepend(note);
  }

  const updateCounters = () => {
    const text = brief?.value ?? '';
    if (charCounter && model.max_output_chars) {
      const n = text.length;
      charCounter.textContent = `${n.toLocaleString()} / ${model.max_output_chars.toLocaleString()} characters`;
      charCounter.className = `counter ${n > model.max_output_chars ? 'over' : n > model.max_output_chars * 0.9 ? 'out-band' : ''}`;
    }
    if (forbidden && model.forbidden_words) {
      const hits = model.forbidden_words.filter((w) => new RegExp(`\\b${w}\\b`, 'i').test(text));
      forbidden.hidden = hits.length === 0;
      forbidden.textContent = hits.length
        ? `Avoid on this model: ${hits.join(', ')} — each nudges it toward static or discontinuous framing.`
        : '';
    }
  };
  brief?.addEventListener('input', updateCounters);
  updateCounters();

  // Last, so every control is filled and wired before its old value lands.
  restoreControls(mount, stash);
  if (stash) restoreFrames(mount, stash);
  setupFolds(mount, model);
  watchFolds(mount);

  // Not while a prompt for another model is still being written.
  setGenerateEnabled(!generating);
  refreshStatus();
}

// ── Details + Creativity sliders ─────────────────────────────
//
// These replaced a single Creativity dropdown on 25 Aug 2026. Two axes rather
// than one because the two were being conflated: someone who wanted a denser
// prompt reached for "wild" and got an invented scene instead of a longer one.
//
// **Neither slider's range is hardcoded.** Creativity's notches ARE the keys
// of the model's creativity_presets, in registry order, and the value sent to
// the server is still the preset NAME - prompts/video/h3/SKILL.md teaches the
// model what "Precise" and "Wild" mean by name, so sending a bare number would
// leave that section of the prompt file describing values that never arrive.
// Both ladders were widened to ten notches on 4 Sep 2026 and nothing here
// changed to allow it, which is the property worth keeping: adding an
// eleventh preset to config/models.yaml (and, for creativity, a line in h3's
// SKILL.md, which teaches the names) makes it eleven here on its own.
//
// The one thing this file does read out of the rule text is which notches
// break the model's own format rules — see WARNS below. It used to be "the
// last one", which was true of a five-notch ladder and is wrong on a ten.
//
// What each slider currently sends, by name for creativity and by number for
// detail. Set by renderSliders, read by collectControls.
const sliderValues = { detail: [], creativity: [], lighting: [] };

// Which notches license the model to break its own format rules, and what to
// say beside them when one is chosen.
//
// Read from the rule text the notch will actually send, rather than from its
// position. Position was the test until 4 Sep 2026 — "the top notch" — which
// held while detail had five levels and exactly one of them overrode anything.
// At ten there are four: the bottom two override the model's MINIMUM length
// and the top two its MAXIMUM, and a warning fixed to the last notch would
// have missed three of them and mislabelled one.
//
// The phrasing these match is the same phrasing scripts/test-controls.mjs
// asserts on, so it is already a contract rather than incidental wording. A
// reworded rule that stops matching loses the warning, not the behaviour.
const WARNS = [
  [/overrides any maximum/i, "may run past this model's usual length limit"],
  [/overrides any minimum/i, "may come in under this model's usual length limit"],
];

/** The warning for a notch's rule text, or null when it breaks nothing. */
function warnFor(rule) {
  for (const [re, message] of WARNS) if (re.test(String(rule ?? ''))) return message;
  return null;
}

function renderSliders(mount, model) {
  const block = $('[data-bind="slider_block"]', mount);
  if (!block) return;
  block.innerHTML = '';
  // On a builder with a Lighting fold (the image models, 22 Oct 2026) the
  // Lighting slider lives there, beside where the light comes from.
  const lightingHost = $('[data-bind="lighting_block"]', mount);
  if (lightingHost) lightingHost.innerHTML = '';
  // The Length field is rendered into the SELECT row rather than into this
  // block — see renderLength — so emptying the block does not take a previous
  // render's copy with it, and a model switch would otherwise leave two.
  $('.field.length', mount)?.remove();
  sliderValues.detail = [];
  sliderValues.creativity = [];
  sliderValues.lighting = [];

  const detailLevels = model.detail_levels ?? REGISTRY.defaults.detail_levels ?? {};
  const detailKeys = Object.keys(detailLevels).map(Number).filter(Number.isFinite).sort((a, b) => a - b);
  const creativityKeys = Object.keys(
    model.creativity_presets ?? REGISTRY.defaults.creativity_presets ?? {}
  );

  const specs = [];
  if (detailKeys.length) {
    specs.push({
      name: 'detail',
      title: 'Details',
      values: detailKeys,
      labels: detailKeys.map((k) => detailLevels[k]?.label ?? String(k)),
      selected: Math.max(0, detailKeys.indexOf(
        Number(model.default_detail ?? REGISTRY.defaults.default_detail)
      )),
      // The number shown in the readout. Identical to index+1 here, because
      // this ladder starts at 1 - stated anyway so the lighting ladder, which
      // starts at 0, is not a special case bolted onto an assumption.
      numbers: detailKeys,
      warns: detailKeys.map((k) => warnFor(detailLevels[k]?.rule)),
    });
  }
  if (creativityKeys.length) {
    specs.push({
      name: 'creativity',
      title: 'Creativity',
      values: creativityKeys,
      labels: creativityKeys.map(prettify),
      selected: Math.max(0, creativityKeys.indexOf(
        model.default_creativity ?? REGISTRY.defaults.default_creativity
      )),
      // Resolves to all-null today: a creativity preset is a temperature and
      // a licence to invent, and neither has length semantics. Asked the same
      // question as detail rather than hardcoded to none, so a preset that
      // ever does claim an override gets the warning without a code edit.
      warns: creativityKeys.map(
        (k) => warnFor((model.creativity_presets ?? REGISTRY.defaults.creativity_presets ?? {})[k]?.rule)
      ),
      // Named presets, not a numbered ladder, so the readout counts positions.
      numbers: creativityKeys.map((_, i) => i + 1),
    });
  }

  // Lighting. A user's scale, and the third axis: creativity is how much may
  // be invented, detail is how much gets written down, this is how bright the
  // picture is.
  //
  // **The ladder starts at 0 and 0 means off**, which is why this one carries
  // `numbers` that are not index+1. The video models declare
  // `lighting_levels: {}` and produce no keys here, so they render two sliders
  // and this block adds nothing — no model is named to make that happen.
  //
  // Full width on its own row, under the other two: ten notches with labels
  // like "Near-black" and "Radiant" have nowhere to sit in a 150px column.
  const lightingLevels = model.lighting_levels ?? REGISTRY.defaults.lighting_levels ?? {};
  const lightingKeys = Object.keys(lightingLevels).map(Number).filter(Number.isFinite).sort((a, b) => a - b);
  if (lightingKeys.length) {
    specs.push({
      name: 'lighting',
      title: 'Lighting',
      wide: true,
      values: lightingKeys,
      labels: lightingKeys.map((k) => lightingLevels[k]?.label ?? String(k)),
      selected: Math.max(0, lightingKeys.indexOf(
        Number(model.default_lighting ?? REGISTRY.defaults.default_lighting ?? 0)
      )),
      numbers: lightingKeys,
      // Nothing here overrides the model's format — exposure is not length —
      // so this asks the same question the other two do and gets all nulls.
      warns: lightingKeys.map((k) => warnFor(lightingLevels[k]?.rule)),
    });
  }

  for (const spec of specs) {
    sliderValues[spec.name] = spec.values;

    const wrap = document.createElement('label');
    wrap.className = spec.wide ? 'field slider wide' : 'field slider';

    const head = document.createElement('span');
    const title = document.createElement('span');
    title.className = 'slider-title';
    title.textContent = spec.title;
    const readout = document.createElement('output');
    readout.className = 'slider-readout';
    head.append(title, readout);
    wrap.appendChild(head);

    const input = document.createElement('input');
    input.type = 'range';
    input.dataset.bind = spec.name;
    input.min = '0';
    input.max = String(spec.values.length - 1);
    input.step = '1';
    input.value = String(spec.selected);
    wrap.appendChild(input);

    const ends = document.createElement('span');
    ends.className = 'slider-ends';
    const lo = document.createElement('i');
    lo.textContent = spec.labels[0];
    const hi = document.createElement('i');
    hi.textContent = spec.labels[spec.labels.length - 1];
    ends.append(lo, hi);
    wrap.appendChild(ends);

    // The notches allowed to break the model's own length rules say so, both
    // ends of the ladder - see WARNS. Saying it beside the slider is cheaper
    // than a surprise truncation downstream.
    //
    // Keyed to the notch's rule text rather than to its index. It rendered
    // under Creativity too until 29 Aug 2026, where it claimed Wild might run
    // long; wild is temperature 1.10, which changes what the model says and
    // not how much of it. Reported from a screenshot of both sliders at max,
    // showing the same warning twice. Asking the rule text keeps that fixed
    // without the slider needing to know which axis it is.
    const warn = document.createElement('em');
    warn.className = 'slider-warn';
    warn.hidden = true;
    wrap.appendChild(warn);

    const paint = () => {
      const i = Number(input.value);
      // `numbers` and not index+1: the lighting ladder starts at 0, so the
      // notch a person sees has to be the level the server is sent.
      readout.textContent = `${spec.numbers?.[i] ?? i + 1} - ${spec.labels[i]}`;
      const message = spec.warns?.[i] ?? null;
      warn.textContent = message ?? '';
      warn.hidden = !message;
      // Two amber states, deliberately not one. `at-max` is "you are at the
      // end of the ladder"; `breaks-format` is "this notch overrides the
      // model's own rules". They coincided on a five-notch detail slider and
      // do not on a ten - notch 9 breaks the format without being the end,
      // and Wild is the end without breaking anything.
      wrap.classList.toggle('at-max', i === spec.values.length - 1);
      wrap.classList.toggle('breaks-format', Boolean(message));
    };
    input.addEventListener('input', paint);
    paint();

    (spec.name === 'lighting' && lightingHost ? lightingHost : block).appendChild(wrap);
  }

  renderLength(block, model);
  renderSegmentToggles(mount, model);
}

// ── folds, tiles, Camera (22 Oct 2026) ──────────────────────
//
// The owner's ask, from a user's mockup: the image builders fold into
// sections the way Discord folds a category, and Aspect and Camera are rows
// of tiles rather than dropdowns. A closed fold is display:none by class and
// never [hidden], because collectControls skips anything inside [hidden] and
// a setting must not stop being sent because its section is folded away. So
// each header says what is set inside it.

const FOLD_KEY = 'pf.folds';
function foldState() {
  try { return JSON.parse(localStorage.getItem(FOLD_KEY) ?? '{}') ?? {}; } catch { return {}; }
}
/** The name a fold is remembered under. The video builders' Output keeps its
 *  own, so closing Output on an image model does not close it there. */
const foldKey = (fold) => fold.dataset.foldKey ?? fold.dataset.fold;
function saveFold(fold, open) {
  const s = foldState();
  s[foldKey(fold)] = open;
  try { localStorage.setItem(FOLD_KEY, JSON.stringify(s)); } catch { /* private window: per-visit only */ }
}
function setFoldOpen(fold, open) {
  fold.classList.toggle('open', Boolean(open));
  $('.fold-head', fold)?.setAttribute('aria-expanded', String(Boolean(open)));
}

/** Open or close each fold as this person left it, else its default. */
export function setupFolds(root, model) {
  for (const fold of root.matches('.fold') ? [root] : $$('.fold', root)) {
    const name = fold.dataset.fold;
    // Tags start open where tags are the main input (a tag_style model).
    const fallback = fold.hasAttribute('data-fold-open') || (name === 'tags' && Boolean(model?.tag_style));
    setFoldOpen(fold, foldState()[foldKey(fold)] ?? fallback);
    const head = $('.fold-head', fold);
    if (!head || head.dataset.bound) continue;
    head.dataset.bound = '1';
    head.addEventListener('click', () => {
      const open = !fold.classList.contains('open');
      setFoldOpen(fold, open);
      saveFold(fold, open);
    });
  }
}

// The drawings on the tiles. Camera angles: a small figure and where the
// camera stands; distances: one figure in one frame, the frame closing in.
const FIG = '<circle cx="16" cy="4" r="2.6"/><path d="M11.5 15V9.5Q11.5 7.5 13.5 7.5H18.5Q20.5 7.5 20.5 9.5V15M13.5 15V22M18.5 15V22M13.5 11V15H18.5V11"/>';
const CAM = (x, y, rot) =>
  `<g transform="translate(${x} ${y}) rotate(${rot})"><rect x="-3" y="-2" width="5" height="4" rx="0.8"/><path d="M2 -1.3L4.2 -2.4V2.4L2 1.3"/></g>`;
const sight = (x1, y1, x2, y2) => `<path class="sight" d="M${x1} ${y1}L${x2} ${y2}"/>`;
const SMALL_FIG = (x, y, s) => `<g transform="translate(${x} ${y}) scale(${s}) translate(-16 -12)">${FIG}</g>`;
const framed = (vb, inner = FIG) =>
  `<rect x="1.5" y="1.5" width="29" height="21" rx="2"/><svg x="2" y="2" width="28" height="20" viewBox="${vb}">${inner}</svg>`;
const ICONS = {
  any: '<rect class="sight" x="4" y="4" width="24" height="16" rx="2"/>',
  eye: SMALL_FIG(23, 12, 0.75) + CAM(5, 9, 0) + sight(10, 9, 18, 9),
  high: SMALL_FIG(23, 14, 0.68) + CAM(5, 4, 35) + sight(9, 7, 18, 10),
  low: SMALL_FIG(23, 10, 0.68) + CAM(5, 20, -35) + sight(9, 17, 18, 14),
  birds: SMALL_FIG(16, 14.5, 0.6) + CAM(16, 2.5, 90) + sight(16, 6.5, 16, 8.5),
  worms: SMALL_FIG(16, 9, 0.6) + CAM(16, 21.5, -90) + sight(16, 17.5, 16, 15.5),
  dutch: `<g transform="rotate(-14 16 12)"><rect x="5" y="3" width="22" height="18" rx="2"/>${SMALL_FIG(16, 12, 0.7)}</g>`,
  shoulder: SMALL_FIG(23, 12, 0.7) + '<circle cx="7" cy="9" r="4"/><path d="M0 24Q1 15 7 15Q13 15 14 24"/>',
  pov: '<path d="M4 12Q16 2 28 12Q16 22 4 12Z"/><circle cx="16" cy="12" r="3.2"/>',
  xwide: framed('-26 -18 84 60'),
  wide: framed('-9.2 -6 50.4 36'),
  full: framed('-0.8 0 33.6 24'),
  medium: framed('4.1 0.5 23.8 17'),
  mclose: framed('8.3 0.5 15.4 11'),
  close: framed('10.4 0.6 11.2 8'),
  xclose: framed('13.9 2.2 4.2 3', '<circle cx="16" cy="4" r="2.6"/><circle class="dot" cx="15.1" cy="3.6" r="0.35"/><circle class="dot" cx="16.9" cy="3.6" r="0.35"/>'),
  insert: '<rect x="1.5" y="1.5" width="29" height="21" rx="2"/><path d="M9 17V10Q9 8.5 10.5 8.5Q12 8.5 12 10V8Q12 6.5 13.5 6.5Q15 6.5 15 8V8.5Q15 7 16.5 7Q18 7 18 8.5V9.5Q18 8 19.5 8Q21 8 21 9.5V15Q21 19 17 19H12Q9 19 9 17Z"/>',
};
// Light from: a small sun where the light is, the figure it falls on.
const SUN = (x, y) =>
  `<g transform="translate(${x} ${y})"><circle r="1.8"/><path d="M0 -3.4V-2.6M0 2.6V3.4M-3.4 0H-2.6M2.6 0H3.4M-2.4 -2.4L-1.9 -1.9M1.9 1.9L2.4 2.4M-2.4 2.4L-1.9 1.9M1.9 -1.9L2.4 -2.4"/></g>`;
Object.assign(ICONS, {
  l_front: SMALL_FIG(16, 12, 0.72) + SUN(27, 19) + sight(24, 17, 19.5, 14),
  l_left: SMALL_FIG(19, 12, 0.72) + SUN(5, 12) + sight(9, 12, 14, 12),
  l_right: SMALL_FIG(13, 12, 0.72) + SUN(27, 12) + sight(23, 12, 18, 12),
  l_side: SMALL_FIG(16, 12, 0.72) + SUN(4, 12) + SUN(28, 12),
  l_back: '<circle class="sight" cx="16" cy="11" r="8"/>' + SMALL_FIG(16, 12, 0.72),
  l_top: SMALL_FIG(16, 14, 0.62) + SUN(16, 3.5) + sight(16, 7, 16, 8),
  l_below: SMALL_FIG(16, 10, 0.62) + SUN(16, 20.5) + sight(16, 17, 16, 16.5),
  l_rim: `<g class="sight">${SMALL_FIG(16, 12, 0.82)}</g>` + SMALL_FIG(16, 12, 0.72),
  l_sil: '<rect x="5" y="3" width="22" height="18" rx="2"/>' + `<g class="fill">${SMALL_FIG(16, 13, 0.62)}</g>`,
});
const svgIcon = (body) => `<svg viewBox="0 0 32 24" aria-hidden="true">${body}</svg>`;

/** Columns that split n tiles into even rows (8 -> 4 + 4, 9 -> 5 + 4), so a
 *  row is never left looking like tiles are missing. Short rows centre. */
function fitColumns(host) {
  const n = host.children.length;
  const cols = n <= 5 ? n : [4, 5].find((c) => n % c === 0) ?? (n === 6 ? 3 : n === 9 ? 5 : 4);
  host.style.setProperty('--n-cols', String(cols));
}

function tileButton(label, icon, sub) {
  const b = document.createElement('button');
  b.type = 'button';
  b.className = 'tile';
  b.setAttribute('aria-pressed', 'false');
  b.innerHTML = `<span class="tile-icon">${icon}</span><span class="tile-label"></span>${sub != null ? '<span class="tile-sub"></span>' : ''}`;
  $('.tile-label', b).textContent = label;
  if (sub != null) $('.tile-sub', b).textContent = sub;
  return b;
}

/** A box in the aspect's own shape, fitted into the tile's drawing area. */
function aspectIcon(aspect) {
  const m = /(\d+)\s*:\s*(\d+)/.exec(aspect);
  if (!m) return svgIcon(ICONS.any);
  const r = Number(m[1]) / Number(m[2]);
  const w = r >= 28 / 20 ? 28 : 20 * r;
  const h = r >= 28 / 20 ? 28 / r : 20;
  return svgIcon(`<rect x="${(32 - w) / 2}" y="${(24 - h) / 2}" width="${w}" height="${h}" rx="1.5"/>`);
}

/**
 * Aspect and Camera as tiles. The Aspect select stays the value that is sent
 * and restored; the Camera picks live in two hidden inputs for the same
 * reason. Tiles are only ever drawn from those, in paintFolds.
 */
function setupTiles(mount, model) {
  const aspect = $('[data-bind="aspect_ratio"]', mount);
  const aspectHost = $('[data-bind="aspect_tiles"]', mount);
  if (aspect && aspectHost) {
    aspectHost.replaceChildren();
    for (const opt of aspect.options) {
      const size = model.aspect_sizes?.[opt.value];
      const ratio = /(\d+\s*:\s*\d+)/.exec(opt.value)?.[1];
      const tile = tileButton(ratio ? opt.value.replace(ratio, '').trim() || ratio : 'Any', aspectIcon(opt.value),
        ratio ? `${ratio}${size ? ` · ${size.width}×${size.height}` : ''}` : 'not decided');
      tile.dataset.value = opt.value;
      tile.title = opt.value === 'N/A' ? 'No ratio decided: nothing about shape is sent.' : opt.value;
      tile.addEventListener('click', () => {
        aspect.value = opt.value;
        aspect.dispatchEvent(new Event('change', { bubbles: true }));
      });
      aspectHost.append(tile);
    }
    fitColumns(aspectHost);
  }

  const cameraHost = $('[data-bind="camera_block"]', mount);
  if (!cameraHost) return;
  // Light from sits in the Lighting fold where there is one.
  const lightHost = $('[data-bind="light_block"]', mount) ?? cameraHost;
  for (const h of new Set([cameraHost, lightHost])) h.replaceChildren();
  const dialect = model.tag_style ? 'tags' : 'prose';
  const rows = [
    ['camera_angle', 'Angle', model.camera_angles, cameraHost],
    ['camera_shot', 'How close', model.camera_shots, cameraHost],
    ['camera_light', 'Light from', model.camera_lights, lightHost],
  ];
  for (const [bind, title, options, host] of rows) {
    // Only what this model's dialect has a payload for - see camera_angles
    // in config/models.yaml.
    const offered = Object.entries(options ?? {}).filter(([, o]) => o?.[dialect]);
    if (!offered.length) continue;
    const group = document.createElement('div');
    group.className = 'field camera-group';
    const head = document.createElement('span');
    head.textContent = title;
    const input = document.createElement('input');
    input.type = 'hidden';
    input.dataset.bind = bind;
    const tiles = document.createElement('div');
    tiles.className = 'tiles camera-tiles';
    for (const [key, o] of [['', { label: 'Any', icon: 'any' }], ...offered]) {
      const tile = tileButton(o.label, svgIcon(ICONS[o.icon] ?? ICONS.any));
      tile.dataset.value = key;
      if (key) tile.title = model.tag_style ? o.tags : o.prose;
      tile.addEventListener('click', () => {
        input.value = key;
        input.dispatchEvent(new Event('change', { bubbles: true }));
      });
      tiles.append(tile);
    }
    fitColumns(tiles);
    group.append(head, input, tiles);
    host.append(group);
  }
  cameraHost.closest('.fold').hidden = !cameraHost.children.length;
  // The Lighting fold holds the slider too, so it shows if either is there.
  const lightingFold = lightHost.closest('.fold');
  if (lightHost !== cameraHost) lightingFold.hidden = !lightHost.children.length && !$('[data-bind="lighting_block"]', mount)?.children.length;
}

const optionText = (sel) => sel?.selectedOptions?.[0]?.textContent?.trim() ?? '';

/** Open all / Close all in the Build header: Close all once every section
 *  is open, Open all otherwise. Hidden on a builder that does not fold. */
function paintFoldsButton(mount) {
  const btn = $('#btn-folds');
  if (!btn) return;
  const folds = $$('.fold', mount).filter((f) => !f.hidden && !f.closest('[hidden]'));
  btn.hidden = folds.length < 2;
  btn.textContent = folds.length && folds.every((f) => f.classList.contains('open')) ? 'Close all' : 'Open all';
  if (btn.dataset.bound) return;
  btn.dataset.bound = '1';
  btn.addEventListener('click', () => {
    const m = $('#builder-mount');
    const open = btn.textContent === 'Open all';
    for (const f of $$('.fold', m)) { setFoldOpen(f, open); saveFold(f, open); }
    paintFoldsButton(m);
  });
}

/** What each closed header says, and which tile is lit. Cheap; run often. */
function paintFolds(mount) {
  paintFoldsButton(mount);
  for (const host of $$('.tiles', mount)) {
    const source = host.dataset.bind === 'aspect_tiles'
      ? $('[data-bind="aspect_ratio"]', mount)
      : $('input[type="hidden"]', host.parentElement);
    for (const tile of $$('.tile', host)) tile.setAttribute('aria-pressed', String(tile.dataset.value === (source?.value ?? '')));
  }
  const say = (name, text) => {
    const el = $(`.fold[data-fold="${name}"] .fold-summary`, mount);
    if (el && el.textContent !== text) el.textContent = text;
  };
  const presets = $('.fold[data-fold="presets"]', mount);
  if (presets) {
    const parts = $$('select', presets)
      .filter((s) => !s.closest('[hidden], .format-source') && s.value && s.value !== 'N/A' && optionText(s) !== 'None')
      .map(optionText);
    say('presets', parts.join(' · ') || 'Nothing set');
  }
  const picked = (sel) => $$(`${sel} .tile[aria-pressed="true"]`, mount)
    .filter((t) => t.dataset.value)
    .map((t) => $('.tile-label', t).textContent);
  say('camera', picked('[data-bind="camera_block"]').join(' · ') || 'Any');
  const level = ($('[data-bind="lighting_block"] .slider-readout', mount)?.textContent ?? '').replace(/^\d+\s*-\s*/, '');
  const from = picked('[data-bind="light_block"]');
  say('lighting', [level && level !== 'Off' ? level : 'Any brightness', from.length ? `from ${from.join(', ').toLowerCase()}` : 'any direction'].join(' · '));
  const unit = $('[data-bind="max_length_unit"]', mount);
  const len = unit?.value ? `${$('[data-bind="max_length_value"]', mount)?.value} ${unit.value}` : 'Default length';
  const on = $$('.field.segments input[type="checkbox"]', mount).filter((b) => b.checked).map((b) => b.dataset.segment);
  if ($('.fold[data-fold="output"] [data-bind="thinking"]', mount)?.checked) on.unshift('Thinking');
  say('output', $('.field.segments', mount) ? `${len} · ${on.length ? on.join(', ') : 'prompt only'}` : len);
  const tagCount = $$('[data-bind="tag_pills"] > *', mount).length;
  say('tags', tagCount ? `${tagCount} tag${tagCount === 1 ? '' : 's'}` : 'None picked');
  const refs = $$('[data-bind="imgref_list"] .imgref-card', mount).length;
  say('refs', refs ? `${refs} picture${refs === 1 ? '' : 's'}` : 'None');
  // A picture just added opens its section, so it is never attached unseen.
  const refsFold = $('.fold[data-fold="refs"]', mount);
  if (refsFold && refs > Number(refsFold.dataset.count ?? refs)) { setFoldOpen(refsFold, true); saveFold(refsFold, true); }
  if (refsFold) refsFold.dataset.count = String(refs);
  const kept = [
    $('[data-bind="positive"]', mount)?.value.trim() && !$('[data-bind="positive"]', mount).closest('[hidden]') ? 'Positive' : '',
    $('[data-bind="negative"]', mount)?.value.trim() && !$('[data-bind="negative"]', mount).closest('[hidden]') ? 'Negative' : '',
  ].filter(Boolean);
  say('verbatim', kept.length ? `${kept.join(' + ')} set` : 'Empty');
}

/** Repaint on anything that could change a summary, batched per task. A
 *  timer and not requestAnimationFrame, which never fires in a hidden tab. */
function watchFolds(mount) {
  let queued = false;
  const schedule = () => {
    if (queued) return;
    queued = true;
    setTimeout(() => { queued = false; paintFolds(mount); }, 0);
  };
  if (!mount.dataset.foldsWatched) {
    mount.dataset.foldsWatched = '1';
    for (const ev of ['input', 'change', 'click']) mount.addEventListener(ev, schedule);
    new MutationObserver((list) => {
      if (list.some((m) => !m.target.closest?.('.fold-summary'))) schedule();
    }).observe(mount, { childList: true, subtree: true });
  }
  schedule();
}

// ── the manual length control ────────────────────────────────
//
// Added 26 Aug 2026, replacing the word counter that used to sit under the
// brief. That counter scored the person's INPUT against `model.word_target`,
// which is the band for the model's OUTPUT — see the note in the counters
// block. This is the same idea aimed at the right text, and unlike the
// counter it actually reaches the model.
//
// **Off by default, and that matters.** Every dialect measurement in this
// project was taken with no length instruction at all, so a default here
// would quietly invalidate all of them. "Model default" sends nothing.
//
// Rendered from here rather than added to seven templates, because the slider
// block is already in all of them and gives this a reliable place to sit.
//
// It sits in the SELECT row, not among the sliders. Length is a dropdown and
// a number box — it looks and behaves like Quality preset and Aspect, and
// putting it in the slider band made a row of three controls where two of
// them dragged and one did not. Owner's call, 26 Aug: three on top, two
// sliders underneath. So it is inserted as a sibling immediately before the
// slider block, which lands it as the last cell of the select grid without
// touching a single template.
//
// Words and tokens are not two spellings of one thing, and the control says
// so rather than converting silently:
//
//   words  — an instruction. The model is asked for roughly N words and left
//            to finish its segments. Nothing enforces it.
//   tokens — a hard ceiling. num_predict, applied by the backend, which stops
//            generation mid-token. Enforced exactly, and capable of cutting a
//            segment in half; the server explains that specific failure by
//            name rather than letting it read as a format error.
// Bare unit names. They read "words (about)" and "tokens (hard cap)" until
// 26 Aug, which was redundant twice over — the note directly underneath already
// says "Asked for, not enforced" and "Hard cap, roughly N words" — and the
// extra characters pushed the number box narrow enough to clip its last digit.
// "Default" rather than "Model default": the field is already labelled Length
// and the note underneath says what the model does on its own, so the word
// "Model" bought nothing and cost the ~20px that decides whether the number
// box beside it can show four digits.
const LENGTH_UNITS = [
  { value: '', label: 'Default' },
  { value: 'words', label: 'words' },
  { value: 'tokens', label: 'tokens' },
];
const LENGTH_MIN = 10;
const LENGTH_MAX = 4000;

/** Kept so a model switch does not silently drop a limit the person set. */
let lengthChoice = { unit: '', value: '' };

function renderLength(block, model) {
  const wrap = document.createElement('label');
  wrap.className = 'field length';

  const head = document.createElement('span');
  head.className = 'slider-title';
  head.textContent = 'Length';
  wrap.appendChild(head);

  const row = document.createElement('span');
  row.className = 'length-row';

  const unit = document.createElement('select');
  unit.dataset.bind = 'max_length_unit';
  for (const u of LENGTH_UNITS) {
    const opt = document.createElement('option');
    opt.value = u.value;
    opt.textContent = u.label;
    unit.appendChild(opt);
  }
  unit.value = lengthChoice.unit;

  const value = document.createElement('input');
  value.type = 'number';
  value.dataset.bind = 'max_length_value';
  value.min = String(LENGTH_MIN);
  value.max = String(LENGTH_MAX);
  value.step = '10';
  value.value = lengthChoice.value;
  value.placeholder = '—';

  row.append(unit, value);
  wrap.appendChild(row);

  const note = document.createElement('em');
  note.className = 'length-note';
  wrap.appendChild(note);

  const paint = () => {
    const on = unit.value !== '';
    value.disabled = !on;
    // Seeding from word_target rather than from a constant: the point of the
    // control is to override the model's own band, and starting at that band
    // makes the first nudge meaningful instead of arbitrary.
    if (on && !value.value) {
      value.value = String(
        unit.value === 'words'
          ? model.word_target?.max ?? 120
          : Math.round((model.word_target?.max ?? 120) / 0.75)
      );
    }
    lengthChoice = { unit: unit.value, value: value.value };

    if (!on) {
      // Every model gets the same line now. Saying one "aims for 80-250 words
      // on its own" was a claim about a rule that exists in no other place:
      // not in its prompt file, which states a floor and no ceiling since
      // 26 Aug 2026; not in the user turn, which sends a Length line only when
      // someone types one; and not in the dialect suite, which asserts
      // `clears its 80-word floor` and nothing above it.
      note.textContent = 'This model writes to its own format.';
      wrap.classList.remove('length-on');
      return;
    }
    wrap.classList.add('length-on');
    const n = Number(value.value);
    if (!Number.isInteger(n) || n < LENGTH_MIN || n > LENGTH_MAX) {
      note.textContent = `Enter ${LENGTH_MIN}–${LENGTH_MAX}.`;
      note.classList.add('length-bad');
      return;
    }
    note.classList.remove('length-bad');
    note.textContent = unit.value === 'words'
      ? 'Asked for, not enforced — overrides the detail level above.'
      : `Hard cap, roughly ${Math.round(n * 0.75)} words. Can cut a segment off mid-way.`;
  };

  unit.addEventListener('change', paint);
  value.addEventListener('input', paint);
  paint();

  // Before the slider block, so it takes a cell in the select grid rather
  // than a cell in the slider band. The block is always the last child of its
  // row, so "before it" is "last among the selects". On a builder with an
  // Output fold (the image models, 22 Oct 2026) it goes there instead.
  const out = block.closest('.builder')?.querySelector('[data-bind="output_block"]');
  if (out) out.prepend(wrap);
  else block.parentElement.insertBefore(wrap, block);
}

export function collectControls() {
  const mount = $('#builder-mount');
  const controls = {};
  const read = (name) => $(`[data-bind="${name}"]`, mount);

  // 'creativity' left this list on 25 Aug: it is a range input now, and its
  // raw value is a notch index rather than a preset name. Both sliders are
  // read below.
  for (const key of ['quality_preset', 'source_tag', 'style', 'aspect_ratio',
                     'mode', 'duration', 'shots', 'quality_mode', 'model_size', 'frame_count',
                     'negative', 'positive', 'camera_angle', 'camera_shot', 'camera_light']) {
    const el = read(key);
    if (el && !el.closest('[hidden]') && el.value !== '') controls[key] = el.value;
  }
  const shotRows = readShotBriefs();
  if (shotRows.some((row) => row.trim())) controls.shot_briefs = shotRows;
  // The sliders. A notch index is meaningless to the server, so each is
  // mapped back through the values renderSliders built it from: a preset name
  // for creativity, a level number for detail and for lighting.
  //
  // Lighting at 0 is still SENT, as the number 0. It resolves to a level with
  // no rule and injects nothing — the server decides that, not this. Dropping
  // it here instead would make "off" and "the control does not exist" the same
  // message, and only one of those should fall back to a default.
  for (const key of ['detail', 'creativity', 'lighting']) {
    const el = read(key);
    if (!el || el.closest('[hidden]')) continue;
    const value = sliderValues[key]?.[Number(el.value)];
    if (value !== undefined) controls[key] = value;
  }

  // The length control. Two inputs, one control: nothing is sent unless a unit
  // was picked, because "Model default" means the server should behave exactly
  // as it did before this control existed. An out-of-range number is sent
  // anyway rather than silently dropped — the server refuses it with a 400
  // naming the limit, and a limit that vanishes without a word is the failure
  // this control was built to stop repeating.
  const lengthUnit = read('max_length_unit');
  const lengthValue = read('max_length_value');
  if (lengthUnit && lengthUnit.value && lengthValue && lengthValue.value !== '') {
    controls.max_length = { unit: lengthUnit.value, value: Number(lengthValue.value) };
  }

  // Reference images. Only what the model can act on travels: the role, the
  // fidelity, the note, the RAW danbooru tags and a recognised character. The
  // File and its object URL stay here — the picture never leaves this machine,
  // which is the property the whole feature rests on.
  //
  // Tags go up in danbooru spelling rather than the model's. The server
  // formats them, and it is the side that knows this model's tag_style; a
  // pre-converted list would be converted twice on any model wanting spaces.
  if (imageReferences.length) {
    controls.image_references = imageReferences.map((ref) => ({
      role: ref.role,
      fidelity: ref.fidelity,
      ...(ref.note ? { note: ref.note } : {}),
      // Sent whatever the role, and the SERVER decides whether to name her.
      // This used to be gated here, which looked safer and was not: the tag
      // categories do not survive this wire — `tags` below is raw strings —
      // so withholding the field left the server unable to tell that
      // `frieren` in an Outfit reference's tag list is a person rather than a
      // hairstyle, and her name went out in the list instead of on its own
      // line. Sending it always is what lets the server strip it.
      ...(ref.character ? { character: ref.character } : {}),
      ...(ref.applies_to ? { applies_to: ref.applies_to } : {}),
      // Only what was clicked. The whole list used to go up and the server
      // filtered it by role — see the header of server/imagerefs.mjs for why
      // that stopped. An unpicked reference sends no tags at all, which is
      // the normal case now: the picture is what carries it.
      tags: ref.tags.filter((t) => ref.picked.has(t.raw)).map((t) => t.raw),
      // Everything the tagger scored, picked or not, with the scores — for
      // the READING pass to check against the photograph, never for the
      // prompt. Two different jobs and they must not be confused:
      //
      //   `tags`     what a person clicked. Goes to the prompt writer as a
      //              choice somebody made, and is used as written.
      //   `detected` what a CPU guessed. Goes to the analyst, which is
      //              looking at the picture and can throw out what is not
      //              there. Filtered and capped server-side — see tagHints.
      //
      // Asked for 9 Sep 2026 because the tagger catches what the vision model
      // will not name: `princess_carry` at 1.00 and `head_wreath` at 0.88 on
      // a reference where the reading kept saying "sitting on lap" and kept
      // dropping the flower crown.
      //
      // Vision-added tags carry a null confidence and are dropped downstream;
      // they are sent anyway rather than filtered here, because which side
      // knows what a null score means should be the side holding the config.
      detected: ref.tags.map((t) => ({ tag: t.raw, confidence: t.confidence })),
      // The picture itself, downscaled, when the model can look at it. This
      // is the feature.
      ...(ref.encoded ? { image: ref.encoded } : {}),
    }));
  }

  // "None" on the quality preset is a choice, not an absent control - the
  // difference between "this template has no preset selector" and "the person
  // asked for no quality tags". Sent as false so the server can tell.
  const quality = read('quality_preset');
  if (quality && !quality.closest('[hidden]') && quality.value === '') {
    controls.quality_preset = false;
  }
  for (const key of ['thinking', 'audio']) {
    const el = read(key);
    if (el) controls[key] = el.checked;
  }
  // Pictures are labelled in REF2VA, Auto detect and the frame modes (see setupReferences).
  if (['REF2VA', 'Auto detect', ...FRAME_MODES].includes(read('mode')?.value)) controls.picture_labels = true;
  // Tags picked from the database, already in this model's syntax, with the
  // weights the user set.
  if (selectedTags.length) {
    controls.tags = selectedTags.map((t) =>
      t.weight === 1 ? t.tag : `(${t.tag}:${t.weight.toFixed(2)})`
    );
  }

  // The first frame, for image-to-video. Presence is the signal the prompt
  // file acts on; the description only helps the subject layer name what
  // carries forward. Gated on the field being visible, so a model whose
  // registry entry drops supports_i2v stops sending it.
  // The Director timeline. Sent only in Director mode; Paragraph mode is the
  // model's ordinary single-paragraph request and must not carry a timeline.
  const dirMode = $('[data-bind="mode"]', mount);
  if (dirMode && /director/i.test(dirMode.value) && directorSegments.length) {
    controls.segments = directorSegments.map((s) => ({
      start: s.start, end: s.end, brief: s.brief.trim(),
      // The keyframe, when this segment has one and this box can read one. The
      // gate matters: a picture attached before the reader was switched off
      // would otherwise ride along to a server with nothing to do with it.
      ...(DIRECTOR_KEYFRAMES && s.image ? { image: s.image } : {}),
    }));
    const dur = $('[data-bind="director_duration"]', mount);
    const fps = $('[data-bind="director_frame_rate"]', mount);
    if (dur?.value) {
      // Held to the element's own max. Sending a duration the timeline was
      // not drawn at would tell the model one clip length while the person
      // was looking at another.
      controls.duration_seconds = clampDuration(dur.value, dur.max);
    }
    if (fps?.value) controls.frame_rate = Number(fps.value);
  }

  const i2vMode = $('[data-bind="i2v_mode"]', mount);
  const i2v = $('[data-bind="i2v_image"]', mount);
  if (i2v && !i2v.closest('[hidden]') && i2v.dataset.filename) {
    controls.i2v_reference = {
      description: i2v.dataset.description || null,
      // The frame itself. The server prefers it over the description and
      // falls back to the description when the chosen LLM cannot see — which
      // is why both travel rather than one replacing the other.
      ...(i2v._encoded ? { image: i2v._encoded } : {}),
    };
    if (i2vMode?.value) controls.i2v_mode = i2vMode.value;
  }

  // The last frame only travels when the mode asks for a pair. The field is
  // hidden otherwise, and closest('[hidden]') is what stops a frame picked
  // before the mode changed from riding along unseen.
  const i2vLast = $('[data-bind="i2v_last_image"]', mount);
  if (i2vLast && !i2vLast.closest('[hidden]') && i2vLast.dataset.filename) {
    controls.i2v_last_reference = {
      description: i2vLast.dataset.description || null,
      ...(i2vLast._encoded ? { image: i2vLast._encoded } : {}),
    };
  }

  // Visual references, in the order they appear — the server numbers them
  // <Picture 1>, <Picture 2>… by position, so order is meaningful.
  // Tiles carry their state on the dataset rather than in inputs inside them:
  // the Director panel has ONE editor shared by every clip, so the tile is the
  // record and the editor is a view onto whichever one is selected.
  //
  // Hidden tiles are skipped, and that is the mode gating doing its job — a
  // mode switch hides the references it cannot use instead of deleting them,
  // so they come back when you switch back, and they must not ride along in
  // the meantime. Same rule as the i2v last-frame control above.
  const rows = $$('[data-bind="reference_list"] .mmd-tile', mount).filter((t) => !t.hidden);
  if (rows.length) {
    controls.references = rows.map((row) => {
      const kind = row.dataset.kind || 'image';
      // A labelled picture leaves its tagger-filled traits out; typed ones go.
      const taggerKeep = controls.picture_labels && kind === 'image' && row.dataset.keepAuto === '1';
      const ref = {
        role: row.dataset.role || null,
        keep: taggerKeep ? null : (row.dataset.keep ?? '').trim() || null,
        drop: (row.dataset.drop ?? '').trim() || null,
        // What the file is, which is how the server counts lanes against the
        // Director's file limits and decides whether a stream mode applies.
        kind,
        ...(kind === 'image' && row.dataset.role === 'subject'
          && ['REF2VA', 'Auto detect'].includes(dirMode?.value) && row.dataset.subjectGroup
          ? { subject_group: row.dataset.subjectGroup } : {}),
        // What the model saw in this picture, scanned earlier or edited by
        // hand. The server uses it instead of scanning the picture again.
        // A video's too (11 Nov 2026): what the model saw in its frames.
        ...((kind === 'image' || kind === 'video') && row.dataset.reading ? { reading: row.dataset.reading } : {}),
        // The label for this picture: Character 1, Place, First frame…
        ...(kind === 'image' && controls.picture_labels ? { picture_label: row.dataset.pictureLabel || 'character-1' } : {}),
        // Who stands in a first or last frame, from its number buttons.
        // Everything the picture is, and who is in it, from its buttons.
        ...(kind === 'image' && controls.picture_labels ? { picture_kinds: kindsOf(row) } : {}),
        ...(kind === 'image' && controls.picture_labels && takesWho(row) && whoOf(row).length
          ? { who: whoOf(row) } : {}),
        // Who performs a one-motion clip.
        ...(isOneMotion(row) && whoOf(row).length ? { who: whoOf(row) } : {}),
        ...(kind === 'image' && controls.picture_labels && ['x', 'y', 'z'].includes(row.dataset.whoAxis)
          ? { who_axis: row.dataset.whoAxis } : {}),
        // A few words per character in a picture of several, for the ones tapped.
        ...(() => {
          if (kind !== 'image' || !controls.picture_labels || whoOf(row).length < 2) return {};
          const given = (() => { try { return JSON.parse(row.dataset.whoHints || '{}'); } catch { return {}; } })();
          const hints = Object.fromEntries(whoOf(row).filter((n) => String(given[n] ?? '').trim()).map((n) => [n, String(given[n]).trim()]));
          return Object.keys(hints).length ? { who_hints: hints } : {};
        })(),
        // People boxes: who is in it and where, and the crop each one is read from.
        ...(kind === 'image' && controls.picture_labels && peopleBoxesOf(row).length ? { boxes: peopleBoxesOf(row) } : {}),
        // The picture, on the image tiles that have one. The server attaches
        // it under the same <Picture N> label this row's line gets, so the
        // model is told which photograph goes with which line.
        ...(row._encoded ? { image: row._encoded } : {}),
      };
      // Only a video carries a stream mode. Sending one on a still would be a
      // field the server ignores, which reads like it should have done
      // something.
      if (kind === 'video') ref.stream = row.dataset.stream || 'video';
      // The clip's sampled frames, for the model to look at — only those
      // inside the crop, and none when only the sound is referenced.
      if (kind === 'video' && ref.stream !== 'audio' && row._frames?.length) {
        const from = Number(row.dataset.cropStart);
        const to = Number(row.dataset.cropEnd);
        const inCrop = (f) => (!Number.isFinite(from) || f.at_seconds >= from) && (!Number.isFinite(to) || to <= 0 || f.at_seconds <= to);
        const frames = row._frames.filter(inCrop);
        if (frames.length) ref.frames = frames;
      }
      // The CROP duration, not the source's: the crop is what would be sent,
      // so it is what the 2-15s per-clip rule has to be checked against.
      const duration = Number(row.dataset.duration);
      if (Number.isFinite(duration) && duration > 0) ref.duration_seconds = duration;
      return ref;
    });
  }
  // The Cast list's cards with text: used as written, so what they describe is not read again.
  // A pose card goes by its picture's number now ("pose@3"); a pose whose
  // picture is gone or hidden is left out.
  if (controls.picture_labels && currentModel) {
    const pictures = rows.filter((t) => t.dataset.kind === 'image');
    // Only cards for what the pictures show now: a card left from a picture
    // since relabelled (Character 3 that became the place) must not wait in
    // the stash and go in as written once a Character 3 is added.
    const shownNumbers = new Set(pictures.filter((t) => !kindsOf(t).includes('pose') && kindsOf(t).some((k) => k === 'character' || isFrame(k))).flatMap(whoOf));
    const keyOf = (k) => {
      if (typeof k === 'number') return shownNumbers.has(k) ? k : null;
      if (k === 'place' || k === 'style') return pictures.some((t) => !kindsOf(t).includes('pose') && kindsOf(t).includes(k)) ? k : null;
      const alone = ALONE.find((a) => k.startsWith(`${a}:`));
      if (!alone) return null;
      const at = pictures.findIndex((t) => t.dataset.castId === k.slice(alone.length + 1) && kindsOf(t).includes(alone));
      return at >= 0 ? `${alone}@${at + 1}` : null;
    };
    const cards = [...castStateFor(currentModel.key)].filter(([, c]) => c.text.trim() && !c.outdated).map(([k, c]) => [keyOf(k), c.text.trim()]).filter(([k]) => k != null);
    if (cards.length) controls.cast = Object.fromEntries(cards);
  }
  // MOSS: the studio's canvas, and any boxes drawn on it.
  const studio = wantsLayout(currentModel, mount) ? layoutStudio() : null;
  if (studio) controls.layout = studio.forPrompt();
  // In Layout JSON the studio is the whole input. Tags and reference pictures
  // picked in another format are hidden with the rest, so they stay home.
  if (wantsLayout(currentModel, mount)) {
    delete controls.tags;
    delete controls.image_references;
  }
  return controls;
}

// ── model switching ──────────────────────────────────────────
export async function selectModel(key) {
  if (currentModel) keepWork(currentModel.key);
  setCurrentModel(REGISTRY.models.find((m) => m.key === key));
  if (!currentModel) return;
  lastOfType[currentModel.type] = key;
  // A user must never see one model's result sitting under another's name:
  // cleared here, then this model's own last prompt comes back (keep.js).
  setHistory([]);
  clearOutput(`No prompt yet for ${currentModel.label}`, { keepJob: true });
  // The Render section is per model too: its workflow, presets and sizes.
  loadRenderOptions();
  // Immediately, not on the next poll: a target that pins its own LLM has to
  // disable this control the moment you land on it, or there is a window where
  // it offers a choice that would be ignored.
  renderPromptLlm();
  // Which system prompt is active is a per-model question, so the panel
  // follows the tab rather than being painted once at boot.
  refreshSystemPrompts();
  bringBack(key);
  await renderBuilder(currentModel);
  // Again with the new builder in place: LTX Director has its own timeline,
  // so the Storyboard steps aside for it.
  updateActionButtons();
}

export function rebuildModelSelect() {
  const sel = $('#model-select');
  const models = modelsOfType(currentType);

  // Honour the saved default where it belongs to the group being shown. A
  // model can be dropped from config/models.yaml, so a stale preference must
  // fall back to the first entry rather than selecting nothing. The server
  // checks this too; this is the half that keeps the UI honest if PREFS is
  // stale.
  // The one last used in this group wins over it: Video and back again should
  // land where you were.
  const preferred = lastOfType[currentType] ?? PREFS?.default_model;
  const chosen = models.some((m) => m.key === preferred) ? preferred : models[0]?.key;

  fillSelect(sel, models.map((m) => m.key), chosen, (k) =>
    REGISTRY.models.find((m) => m.key === k).label
  );
  return chosen;
}
