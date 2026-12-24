// First and last frames, and the Layout Studio panel.
// The LTX Director's MAIN track, ported from WhatDreamsCost's node. Its own
// file because it is a canvas renderer with its own coordinate system and
// hit-testing, and because keeping the ported drawing in one place is what
// makes it checkable against his original.
import { createDirectorTimeline } from '../director-timeline.js';
import { tagForModel, TAGGERS } from './analysis.js';
import { paintThemeInto } from './boards.js';
import { $, $$, currentModel, openPicture, toast } from './core.js';
import { generate } from './generate.js';
import { closeReadback, DIRECTOR_KEYFRAMES, encodeForModel } from './references.js';

// ── first frame (image-to-video) ─────────────────────────────
//
// Separate from the H3 path above and deliberately not a copy of it. wan.md
// is explicit: a supplied reference image *is the first frame*, and the model
// must not re-describe what is already visible in it — the subject layer stays
// brief and points at what carries forward, while the words go to motion and
// camera, "which is all the model has to invent". Feeding it H3's ten detected
// tags would push it to do the opposite of what its own prompt file asks.
//
// So this sends a short list: enough for the subject layer to name what
// carries forward, and no more. As with H3, the image never leaves this
// machine — only the description reaches the LLM.
/**
 * LTX Director mode: a timeline, mirroring the node's arrangement.
 *
 * The state is a flat list of {start, end, brief}. Blocks are positioned as
 * percentages of the clip duration, so the track reflows with the panel and
 * there is no pixel-per-second scale to keep in sync.
 *
 * Only the controls that change the prompt are here. The node's AUDIO track,
 * IC-LoRA track, Guide Strength and Retake Mode are its own features — this
 * app cannot produce any of them, and a control that silently does nothing is
 * the failure this project has a rule about.
 */
/**
 * A clip duration held to its range.
 *
 * Exported and pure because the same clamp is needed in three places — the
 * live redraw, the commit handler, and the request the timeline is sent with
 * — and those disagreeing is precisely the bug this fixes: typing 200 drew a
 * 60-second timeline and told the model the clip was 200 seconds long.
 *
 * Anything unparseable becomes the floor rather than 0, since a zero-length
 * clip has no timeline to draw.
 */
export function clampDuration(value, max, min = 0.5) {
  const ceiling = Number(max) || Infinity;
  const n = Number(value);
  if (!Number.isFinite(n)) return min;
  return Math.min(Math.max(n, min), ceiling);
}

/** The timeline as the request reads it — seconds, in time order. Mirrored
 *  out of the canvas on every edit; nothing writes back into the canvas from
 *  here, so the two cannot drift. */
export let directorSegments = [];
let directorSelected = -1;
/** The live canvas, or null when no Director model is mounted. Held so a
 *  model switch can tear its ResizeObserver down. */
let directorTimeline = null;

export function setupDirector(mount, model) {
  const panel = $('[data-bind="director_panel"]', mount);
  if (!panel) return;

  const modeSel = $('[data-bind="mode"]', mount);
  const durEl = $('[data-bind="director_duration"]', mount);
  const canvasHost = $('[data-bind="director_canvas"]', mount);
  const note = $('[data-bind="director_note"]', mount);
  const readout = $('[data-bind="director_readout"]', mount);
  const briefEl = $('[data-bind="director_brief"]', mount);
  const segLabel = $('[data-bind="director_seg_label"]', mount);
  const briefLabel = $('[data-bind="brief_label"]', mount);
  const addBtn = $('[data-bind="director_add"]', mount);
  const delBtn = $('[data-bind="director_delete"]', mount);
  const keyEl = $('[data-bind="director_keyframe"]', mount);
  const keyField = $('[data-bind="director_keyframe_field"]', mount);
  const keyNote = $('[data-bind="director_keyframe_note"]', mount);
  const keyClear = $('[data-bind="director_keyframe_clear"]', mount);
  const keyThumb = $('[data-bind="director_keyframe_thumb"]', mount);
  keyThumb?.addEventListener('click', (e) => {
    e.preventDefault();
    openPicture(keyThumb.src, keyThumb.alt);
  });

  const maxSegments = model.director_max_segments ?? 8;
  const maxDuration = model.director_max_duration ?? 60;

  // A fresh timeline; this model's own comes back in restoreFrames.
  directorSegments = [];
  directorSelected = -1;
  directorTimeline?.destroy();
  directorTimeline = null;

  if (durEl) {
    durEl.value = String(model.director_default_duration ?? 5);
    // The ceiling comes from the registry rather than the markup, so the
    // number the browser enforces and the number the timeline is drawn at
    // cannot disagree — and collectControls reads it back off the element,
    // which is why it has to be set here rather than only known in JS.
    durEl.max = String(maxDuration);
    durEl.min = '0.5';
  }

  const duration = () => clampDuration(durEl?.value, maxDuration);
  const isDirector = () => /director/i.test(modeSel?.value ?? '');
  const fpsEl = () => $('[data-bind="director_frame_rate"]', mount);

  /**
   * One file, validated and encoded, or null.
   *
   * The same limits and the same downscale as every other picture lane —
   * TAGGERS.limits is the server's own answer about what it accepts, so a
   * file rejected here is one the upload would have refused anyway.
   *
   * No tagger call. The owner's call, and the stronger reason is that a
   * tagger reports STATES where this needs the DELTA: `standing` in one
   * frame and `standing` in the next says nothing changed when she turned
   * and stepped forward. The server reads each picture with a vision model
   * once instead, cached by content hash.
   */
  const readFile = async (file) => {
    if (!file) return null;
    const limits = TAGGERS?.limits;
    if (limits) {
      const allowed = limits.allowed_image_types ?? [];
      if (allowed.length && !allowed.includes(file.type)) {
        toast(`${file.type || 'That file'} is not an accepted image type`);
        return null;
      }
      if (file.size > (limits.max_image_mb ?? 20) * 1024 * 1024) {
        toast(`${file.name} is over the ${limits.max_image_mb} MB limit`);
        return null;
      }
    }
    const image = await encodeForModel(file);
    if (!image) {
      toast(`${file.name} could not be read.`);
      return null;
    }
    return { image, name: file.name };
  };

  const paintReadout = () => {
    const segs = directorSegments;
    const i = directorSelected;
    const seg = segs[i];
    if (readout) {
      readout.textContent = seg
        ? `Start: ${seg.start.toFixed(2)} | End: ${seg.end.toFixed(2)} | Length: ${(seg.end - seg.start).toFixed(2)}`
        : 'Start: - | End: - | Length: -';
    }
    if (segLabel) segLabel.textContent = seg ? `SEGMENT ${i + 1} PROMPT` : 'SEGMENT PROMPT';
    if (briefEl) {
      briefEl.disabled = !seg;
      if (briefEl.value !== (seg?.brief ?? '')) briefEl.value = seg?.brief ?? '';
    }
    if (delBtn) delBtn.disabled = !seg;
    if (addBtn) addBtn.disabled = segs.length >= maxSegments;

    if (keyField) keyField.hidden = !DIRECTOR_KEYFRAMES || !seg;
    if (keyEl) keyEl.value = '';
    if (keyClear) keyClear.hidden = !seg?.image;
    // The selected segment's picture, small, and full size on a click.
    if (keyThumb) {
      keyThumb.hidden = !seg?.image;
      if (seg?.image) {
        keyThumb.src = seg.image;
        keyThumb.alt = seg.imageName ?? 'Keyframe';
      } else {
        keyThumb.removeAttribute('src');
      }
    }
    if (keyNote) {
      keyNote.textContent = !seg
        ? ''
        : seg.image
          ? `${seg.imageName ?? 'Picture'} — read once when you generate.`
          : 'Drag a picture onto a block, or browse.';
    }

    if (note) {
      note.textContent = !segs.length
        ? 'No segments yet — drag a picture onto the track, or press + on an empty stretch.'
        : segs.length >= maxSegments
          ? `${segs.length} segments — the maximum for this model.`
          : `${segs.length} segment${segs.length === 1 ? '' : 's'}. The node joins them into one prompt, so each continues the last.`;
    }
  };

  const timeline = createDirectorTimeline(canvasHost, {
    frameRate: () => Number(fpsEl()?.value) || model.director_default_frame_rate || 24,
    durationSeconds: duration,
    acceptsImages: () => DIRECTOR_KEYFRAMES,
    readFile,
    toast,
    onChange: (segs) => {
      // A picture decoded after the model was switched: not this timeline's page any more.
      if (directorTimeline && directorTimeline !== timeline) return;
      // The canvas owns the timeline; this mirror is what collectControls
      // reads. One direction only — nothing writes back into the canvas from
      // here, so the two cannot drift.
      if (segs.length > maxSegments) {
        toast(`${maxSegments} segments is the maximum for this model.`);
      }
      directorSegments = segs.slice(0, maxSegments);
      paintReadout();
    },
    onSelect: (i) => {
      directorSelected = i;
      paintReadout();
    },
  });
  directorTimeline = timeline;

  const sync = () => {
    const on = isDirector();
    panel.hidden = !on;
    if (briefLabel) briefLabel.textContent = on ? 'GLOBAL PROMPT' : 'Brief';
    if (on) timeline.render();
    paintReadout();
  };

  addBtn?.addEventListener('click', () => {
    if (directorSegments.length >= maxSegments) return;
    timeline.add();
  });
  delBtn?.addEventListener('click', () => timeline.remove());

  briefEl?.addEventListener('input', () => timeline.setBrief(briefEl.value));

  keyEl?.addEventListener('change', async () => {
    const file = keyEl.files?.[0];
    if (!file) return;
    await timeline.setImage(file);
  });
  keyClear?.addEventListener('click', () => timeline.clearImage());

  // Paste, for a frame that is on the clipboard and never became a file.
  panel.addEventListener('paste', async (e) => {
    if (!DIRECTOR_KEYFRAMES) return;
    const file = [...(e.clipboardData?.files ?? [])][0];
    if (!file) return;
    if (timeline.selectedIndex() < 0) {
      toast('Select a segment first, then paste.');
      return;
    }
    e.preventDefault();
    await timeline.setImage(file);
  });

  // Shrinking the clip must not leave segments hanging past its end — and
  // must not leave zero-length ones behind either. The timeline drops what no
  // longer fits rather than clamping it to nothing, since a row saying
  // nothing happens between 3s and 3s is not a segment.
  durEl?.addEventListener('input', () => timeline.reflow());
  durEl?.addEventListener('change', () => {
    const clamped = clampDuration(durEl.value, maxDuration);
    if (String(clamped) !== durEl.value) {
      durEl.value = String(clamped);
      durEl.dispatchEvent(new Event('input', { bubbles: true }));
    }
  });
  fpsEl()?.addEventListener('change', () => timeline.render());

  modeSel?.addEventListener('change', sync);
  sync();
}

const I2V_TAG_LIMIT = 5;

/**
 * The first frame, and optionally the last.
 *
 * Wan takes one image or a first/last pair, and `i2v_modes` in the registry
 * says which. Two is the ceiling. The mode is the only thing that decides
 * whether a last frame exists, so switching back to a single image clears the
 * second field rather than merely hiding it — a hidden-but-armed frame would
 * travel with the next generate and the user would never see why.
 */
export function setupI2vReference(mount, model) {
  const first = $('[data-bind="i2v_image"]', mount);
  if (!first) return;
  const last = $('[data-bind="i2v_last_image"]', mount);
  const lastField = $('[data-bind="i2v_last_field"]', mount);
  const modeSel = $('[data-bind="i2v_mode"]', mount);
  const firstNote = $('[data-bind="i2v_note"]', mount);
  const lastNote = $('[data-bind="i2v_last_note"]', mount);
  // A Remove beside each frame. Reported 11 Sep 2026 by a user: once
  // a picture was in, a bare file input offers no way to take it out again,
  // and the only escape was a page refresh. Shown only while a file is set.
  const firstClear = $('[data-bind="i2v_clear"]', mount);
  const lastClear = $('[data-bind="i2v_last_clear"]', mount);
  const paintClears = () => {
    if (firstClear) firstClear.hidden = !first?.files?.length;
    if (lastClear) lastClear.hidden = !last?.files?.length;
  };

  const clear = (input, note) => {
    if (!input) return;
    input.value = '';
    showFrameThumb(input, null);
    // The encoded picture too, or Generate would still send a frame the
    // panel says is gone.
    input._encoded = null;
    delete input.dataset.description;
    delete input.dataset.filename;
    if (note) note.textContent = '';
    paintClears();
  };

  // Fresh; this model's own pictures come back in restoreFrames.
  clear(first, firstNote);
  clear(last, lastNote);

  const wantsPair = () => /last/i.test(modeSel?.value ?? '');

  const syncMode = () => {
    if (!lastField) return;
    const showLast = wantsPair();
    lastField.hidden = !showLast;
    if (!showLast) clear(last, lastNote);
  };

  if (modeSel) modeSel.addEventListener('change', syncMode);
  syncMode();

  wireFrame(first, firstNote, 'First frame', model);
  wireFrame(last, lastNote, 'Last frame', model);

  // After wireFrame, so its synchronous refusals (wrong type, too big) have
  // already emptied the input by the time the button is painted.
  first.addEventListener('change', paintClears);
  last?.addEventListener('change', paintClears);
  firstClear?.addEventListener('click', () => clear(first, firstNote));
  lastClear?.addEventListener('click', () => clear(last, lastNote));
}

const FRAME_BINDS = ['i2v_image', 'i2v_last_image'];

/** The frames and the LTX timeline, for builderStash: they come back with their own model. */
export function stashFrames(mount) {
  const frames = {};
  for (const bind of FRAME_BINDS) {
    const input = $(`[data-bind="${bind}"]`, mount);
    const file = input?.files?.[0];
    if (!file) continue;
    const { description } = input.dataset;
    const note = $(`[data-bind="${bind === 'i2v_image' ? 'i2v_note' : 'i2v_last_note'}"]`, mount);
    frames[bind] = { file, encoded: input._encoded, description, note: note?.textContent ?? '' };
    showFrameThumb(input, null);
  }
  const timeline = $('[data-bind="director_panel"]', mount) && directorSegments.length ? directorSegments : null;
  return { frames, timeline };
}

/** After the mode and the clip length are back, since both decide what these hold. */
export function restoreFrames(mount, { frames = {}, timeline = null } = {}) {
  for (const [bind, saved] of Object.entries(frames)) {
    const input = $(`[data-bind="${bind}"]`, mount);
    // The last frame's field is hidden when the mode takes one picture.
    if (!input || (bind === 'i2v_last_image' && input.closest('[data-bind="i2v_last_field"]')?.hidden)) continue;
    const dt = new DataTransfer();
    dt.items.add(saved.file);
    input.files = dt.files;
    // Left while it was still being described: read again, like a fresh pick.
    if (!saved.encoded || !saved.description) {
      input.dispatchEvent(new Event('change', { bubbles: true }));
      continue;
    }
    input._encoded = saved.encoded;
    input.dataset.filename = saved.file.name;
    input.dataset.description = saved.description;
    showFrameThumb(input, saved.file);
    const last = bind === 'i2v_last_image';
    const note = $(`[data-bind="${last ? 'i2v_last_note' : 'i2v_note'}"]`, mount);
    if (note) note.textContent = saved.note;
    const clear = $(`[data-bind="${last ? 'i2v_last_clear' : 'i2v_clear'}"]`, mount);
    if (clear) clear.hidden = false;
  }
  if (timeline) directorTimeline?.load(timeline);
}

/**
 * The small picture beside a frame's file box, and the full-size view behind
 * it (12 Oct 2026: a bare file box never showed which picture went in). The
 * thumbnail sits inside the field's <label>, so its click is kept from
 * opening the file picker. null hides it.
 */
function showFrameThumb(input, file) {
  const thumb = input?.parentElement?.querySelector('[data-bind="frame_thumb"]');
  if (!thumb) return;
  if (thumb.src.startsWith('blob:')) URL.revokeObjectURL(thumb.src);
  if (!file) {
    thumb.hidden = true;
    thumb.removeAttribute('src');
    return;
  }
  thumb.src = URL.createObjectURL(file);
  thumb.alt = file.name;
  thumb.hidden = false;
  if (!thumb.dataset.wired) {
    thumb.dataset.wired = '1';
    thumb.addEventListener('click', (e) => {
      e.preventDefault();
      openPicture(thumb.src, thumb.alt);
    });
  }
}

/**
 * One file input: validate it, encode it for the model, describe it with the
 * tagger, label the note.
 *
 * **The picture goes to the model now** — 9 Sep 2026. Until then this frame
 * reached wan's prompt writer as a comma-separated tagger list and nothing
 * else, which is the auto-inject the image models were taken off a day
 * earlier. A first frame is a composition, a palette and a light direction,
 * and `1girl, long_hair, outdoors` is none of those.
 *
 * The tagger still runs and its list still travels, because the server is the
 * side that knows whether the chosen LLM can see: it uses the picture when
 * there is one to use and falls back to the list when there is not. The note
 * under the field is also the only feedback that the upload worked at all.
 */
function wireFrame(input, note, label, model) {
  if (!input) return;
  input.addEventListener('change', async () => {
    const file = input.files?.[0];
    delete input.dataset.description;
    delete input.dataset.filename;
    // A property rather than a dataset entry, unlike everything else on these
    // inputs: this is 100KB of base64 and the dataset writes it into the DOM
    // as an attribute, where it shows up in every inspector and every
    // innerHTML this file has ever been bitten by.
    input._encoded = null;
    if (!file) {
      if (note) note.textContent = '';
      showFrameThumb(input, null);
      return;
    }

    const limits = TAGGERS?.limits;
    if (limits) {
      const allowed = limits.allowed_image_types ?? [];
      if (allowed.length && !allowed.includes(file.type)) {
        toast(`${file.type || 'That file'} is not an accepted image type`);
        input.value = '';
        return;
      }
      if (file.size > (limits.max_image_mb ?? 20) * 1024 * 1024) {
        toast(`${file.name} is over the ${limits.max_image_mb} MB limit`);
        input.value = '';
        return;
      }
    }

    // The reference counts even if describing it fails. "There is a first
    // frame" is most of the signal; wan.md does the rest.
    input.dataset.filename = file.name;
    showFrameThumb(input, file);
    if (note) note.textContent = `Describing the ${label.toLowerCase()}…`;

    // Before the tagger call, not after: encoding is local and fast, the
    // tagger is a round trip that can fail, and the picture is the part that
    // matters most. Awaited rather than fired off, so a Generate pressed the
    // instant the file lands cannot read a half-set property.
    input._encoded = await encodeForModel(file);

    try {
      const res = await fetch('/api/analyze', {
        method: 'POST',
        headers: { 'content-type': file.type },
        body: file,
      });
      if (!res.ok) {
        const body = await res.json().catch(() => ({}));
        if (note) note.textContent = `${label} set — could not describe it (${body.error ?? res.status}).`;
        return;
      }
      const data = await res.json();
      const detected = [...(data.character ?? []), ...(data.general ?? [])]
        .slice(0, I2V_TAG_LIMIT)
        .map((t) => tagForModel(t.tag, model));
      if (!detected.length) {
        if (note) note.textContent = `${label} set — nothing detected above the thresholds.`;
        return;
      }
      input.dataset.description = detected.join(', ');
      if (note) note.textContent = `${label}: ${detected.join(', ')}`;
    } catch (err) {
      if (note) note.textContent = `${label} set — could not describe it (${err.message}).`;
    }
  });
}

/**
 * The longest side a reference picture is sent to the model at.
 *
 * Not a quality setting — a cost one. Every pixel here is prefill on a Pascal
 * card, paid on every generation and every re-roll, and the projector
 * downsamples to its own grid regardless of what it is handed. 1024 is enough
 * for the things a reference is attached FOR: a face, a garment, the
 * direction the light comes from.
 *
 * **Not measured on the P40 yet.** Written down as a guess deliberately,
 * same as the two confidence floors in server/visiontags.mjs — a number
 * pretending to be a measurement is worse than one admitting it is not.
 */
export const REFERENCE_SEND_PX = 1024;

// ── MOSS Layout Studio ───────────────────────────────────────
//
// A user's canvas editor for MOSS layouts (web/layout-studio/), shown in the
// page as the full-width Layout panel under the builder and output, in the
// Layout JSON format only. Full screen pins the same frame over the page
// rather than moving it, because moving an iframe reloads it. One iframe for
// the life of the tab, so a model switch keeps the drawing. Its canvas is the
// canvas: the Aspect control resizes it, Generate sends its size and boxes,
// and the generated layout comes back onto it. The studio autosaves itself,
// as it always has.

function layoutStudioFrame() {
  const host = $('#layout-frame');
  if (host && !$('iframe', host)) {
    host.innerHTML = '<iframe title="Layout Studio" src="/layout-studio/index.html"></iframe>';
    $('iframe', host).addEventListener('load', (e) => {
      paintThemeInto(e.target);
      setLayoutFull($('#layout-panel')?.classList.contains('full'));
      // Once it can be driven: the aspect picked before it loaded applies.
      const aspect = $('#builder-mount [data-bind="aspect_ratio"]');
      if (currentModel?.layout_canvas && aspect && aspect.value !== 'N/A') syncStudioSize(currentModel, aspect.value);
      syncFromStudio();
    });
    window.addEventListener('message', (e) => {
      if (e.origin !== location.origin) return;
      // The studio's own Close button leaves full screen.
      if (e.data?.type === 'layout-studio-close') setLayoutFull(false);
      // Anything changed in the studio: the builder shows its Global prompt,
      // medium and size.
      if (e.data?.type === 'layout-studio-changed') syncFromStudio();
    });
    $('#btn-layout-full')?.addEventListener('click', () => {
      setLayoutFull(!$('#layout-panel').classList.contains('full'));
    });
  }
  return host;
}

/** Full screen on or off. The studio's Close button only means something on. */
function setLayoutFull(on) {
  const panel = $('#layout-panel');
  if (!panel) return;
  panel.classList.toggle('full', Boolean(on));
  document.body.classList.toggle('layout-full', Boolean(on));
  const btn = $('#btn-layout-full');
  if (btn) btn.textContent = on ? 'Exit full screen' : 'Full screen';
  try {
    const close = $('#layout-frame iframe')?.contentDocument?.getElementById('closeStudio');
    if (close) close.hidden = !on;
  } catch { /* mid-load */ }
  // Full screen covers the builder, so the studio's own size and Scene column
  // come back there; beside the builder they are the builder's.
  layoutStudio()?.compact(!on);
  paintStudioSummary();
}

/** The studio's API, or null until its page has loaded. */
export function layoutStudio() {
  return $('#layout-frame iframe')?.contentWindow?.MossStudio ?? null;
}

function syncStudioSize(model, aspect) {
  const size = model.layout_canvas?.[aspect] ?? model.layout_canvas?.['N/A'];
  if (size) layoutStudio()?.setSize(size[0], size[1]);
}

/** The size the boxes are measured on: the studio's, else the aspect's. */
function paintStudioSummary() {
  const mount = $('#builder-mount');
  const model = currentModel;
  if (!model?.layout_canvas) return;
  const studio = layoutStudio();
  const aspect = $('[data-bind="aspect_ratio"]', mount)?.value;
  const [w, h] = studio
    ? [studio.size().width, studio.size().height]
    : model.layout_canvas[aspect] ?? model.layout_canvas['N/A'];
  // One line in the builder: the size to generate at, and what Generate will do.
  const summary = $('[data-bind="studio_summary"]', mount);
  if (summary) {
    const n = studio ? studio.getProject().items.length : 0;
    summary.textContent = n
      ? `${w}×${h} · ${n} box${n === 1 ? '' : 'es'} — Generate JSON keeps them and writes their descriptions`
      : `${w}×${h} · no boxes yet — Generate JSON drafts the layout`;
  }
  const note = $('#layout-panel-note');
  if (note && studio) {
    const n = studio.getProject().items.length;
    note.textContent = `${w}×${h} · ${n} box${n === 1 ? '' : 'es'} · generate at this size`;
  }
}

/**
 * The FORMAT row at the top of the builder: one button per option of the
 * template's format select (`.format-source`), which stays the value Generate
 * sends. A click sets the select and fires its change, so everything listening
 * to it — the Layout Studio bar — follows. Hidden on any template without one.
 */
export function setupFormatToggle(mount) {
  const bar = $('#format-bar');
  const host = $('#format-toggle');
  const sel = $('.format-source [data-bind="mode"]', mount);
  if (!bar || !host) return;
  const shown = Boolean(sel && sel.options.length && !sel.closest('[hidden]'));
  bar.hidden = !shown;
  host.replaceChildren();
  if (!shown) return;
  const paint = () => {
    for (const b of host.children) {
      const on = b.dataset.value === sel.value;
      b.classList.toggle('active', on);
      b.setAttribute('aria-pressed', String(on));
    }
  };
  for (const opt of sel.options) {
    const b = document.createElement('button');
    b.type = 'button';
    b.dataset.value = opt.value;
    b.textContent = opt.textContent;
    b.addEventListener('click', () => {
      if (sel.value === opt.value) return;
      sel.value = opt.value;
      sel.dispatchEvent(new Event('change', { bubbles: true }));
    });
    host.append(b);
  }
  sel.addEventListener('change', paint);
  paint();
}

/** True when the format picked writes a layout: the studio exists only then. */
export function wantsLayout(model, mount = $('#builder-mount')) {
  if (!model?.layout_canvas) return false;
  const mode = $('[data-bind="mode"]', mount)?.value;
  return (model.segments_by_mode?.[mode] ?? model.segments ?? []).includes('Layout JSON');
}

export function setupLayoutStudio(mount, model) {
  const bar = $('[data-bind="layout_studio"]', mount);
  const panel = $('#layout-panel');
  const briefEl = $('[data-bind="brief"]', mount);
  const briefHint = briefEl?.placeholder ?? '';
  // In Layout JSON the studio sits beside this builder, in the Output panel's
  // place (the studio shows the JSON, so Output has nothing to add). The
  // Global prompt, Medium and Rewrite come over from its own left column,
  // which is not drawn, and the Aspect sets its canvas size. The brief stays
  // the person's own: Generate writes the Global prompt, never the brief.
  // What the studio makes redundant — reference pictures, tags, custom
  // positive — is [hidden], so none of it is sent (collectControls); the
  // state each had is put back on the way out, because some are hidden for
  // reasons of their own.
  const layoutHidden = () => $$('[data-layout-hide]', mount);
  // Every model switch lands here, so the panel is hidden for a model with no
  // layout even though it lives outside the builder.
  const show = () => {
    const on = wantsLayout(model, mount);
    if (bar) bar.hidden = !on;
    for (const el of $$('[data-layout-only]', mount)) el.hidden = !on;
    for (const el of layoutHidden()) {
      if (on && el.dataset.layoutWas == null) {
        el.dataset.layoutWas = el.hidden ? '1' : '0';
        el.hidden = true;
      } else if (!on && el.dataset.layoutWas != null) {
        el.hidden = el.dataset.layoutWas === '1';
        delete el.dataset.layoutWas;
      }
    }
    // Only the negative prompt is optional in this format: the JSON is the
    // whole prompt, so "What changed" is not written.
    for (const item of $$('.segment-switches > *', mount)) item.hidden = on && !/negative/i.test(item.textContent);
    if (briefEl) {
      briefEl.placeholder = on ? 'What you want. Generate prompt writes the Global prompt from this.' : briefHint;
      // Shorter beside the Global prompt, which holds the long version.
      briefEl.rows = on ? 4 : 7;
    }
    document.body.classList.toggle('layout-mode', on);
    if (panel) panel.hidden = !on;
    if (!on) setLayoutFull(false);
    if (on) {
      layoutStudioFrame();
      syncFromStudio();
      layoutStudio()?.compact(!panel?.classList.contains('full'));
    }
  };
  show();
  if (!bar || !model.layout_canvas) return;
  $('[data-bind="mode"]', mount)?.addEventListener('change', () => {
    show();
    paintStudioSummary();
  });
  // Typing in these is typing in the studio's own boxes.
  $('[data-bind="layout_caption"]', mount)?.addEventListener('input', (e) => {
    layoutStudio()?.setScene({ caption: e.target.value });
  });
  // Medium: a pick from the list, or Other and its own words.
  const metaSel = $('[data-bind="layout_meta"]', mount);
  const metaOther = $('[data-bind="layout_meta_other"]', mount);
  const sendMeta = () => {
    const other = metaSel.value === 'other';
    $('[data-bind="layout_meta_other_field"]', mount).hidden = !other;
    layoutStudio()?.setScene({ meta: other ? metaOther.value : metaSel.value });
  };
  metaSel?.addEventListener('change', sendMeta);
  metaOther?.addEventListener('input', sendMeta);
  // The two steps that stand in for Generate here. See generate().
  for (const step of ['prompt', 'json']) {
    $(`[data-bind="generate_${step}"]`, mount)?.addEventListener('click', () => {
      closeReadback();
      generate({ layoutStep: step });
    });
  }
  $('[data-bind="aspect_ratio"]', mount)?.addEventListener('change', (e) => {
    syncStudioSize(model, e.target.value);
    paintStudioSummary();
  });
  paintStudioSummary();
}

/**
 * The studio's Global prompt and medium into the builder, when they changed
 * there (an edit, an undo, a Rewrite, a generated layout). A box being typed
 * in is left alone, so the two never fight over the cursor.
 */
export function syncFromStudio() {
  const mount = $('#builder-mount');
  const studio = layoutStudio();
  if (!studio || !wantsLayout(currentModel, mount)) return;
  const p = studio.getProject();
  const captionEl = $('[data-bind="layout_caption"]', mount);
  if (captionEl && document.activeElement !== captionEl && captionEl.value !== p.caption) captionEl.value = p.caption;
  // A medium the list has selects it; anything else (a generated "comic", an
  // import) shows as Other with its words.
  const metaSel = $('[data-bind="layout_meta"]', mount);
  const metaOther = $('[data-bind="layout_meta_other"]', mount);
  if (metaSel && metaOther && document.activeElement !== metaOther) {
    const listed = [...metaSel.options].some((o) => o.value !== 'other' && o.value === p.meta.trim());
    metaSel.value = listed ? p.meta.trim() : 'other';
    metaOther.value = listed ? '' : p.meta;
    $('[data-bind="layout_meta_other_field"]', mount).hidden = listed;
  }
  // A size that is one of the aspects' (an undo, an import) shows as it.
  const aspectEl = $('[data-bind="aspect_ratio"]', mount);
  const match = Object.entries(currentModel.layout_canvas ?? {})
    .find(([k, [w, h]]) => k !== 'N/A' && w === p.w && h === p.h)?.[0];
  if (aspectEl && match && aspectEl.value !== match) aspectEl.value = match;
  paintStudioSummary();
}

/** A finished generation's Layout JSON onto the studio canvas it was written for. */
export function applyLayoutToStudio(segments, sent) {
  const studio = layoutStudio();
  const seg = (segments ?? []).find((s) => s.label === 'Layout JSON');
  if (!studio || !sent || !seg) return;
  try {
    studio.applyGenerated(JSON.parse(seg.body), sent.width, sent.height);
  } catch (err) {
    const say = $('#layout-frame iframe')?.contentWindow?.MossUI?.t ?? ((s) => s);
    toast(`The layout could not go onto the studio canvas: ${say(err.message)}`);
  }
  paintStudioSummary();
}
