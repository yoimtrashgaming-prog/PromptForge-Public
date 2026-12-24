// Visual references on the video models: pictures, clips, the cast, and what the model saw in each.
import { AUTO_SAYS, autoModeOf, guessedKind } from './auto-mode.js';
import { PREFS, rawFetch, replacePrefs } from './account.js';
import { tagForModel, TAGGERS } from './analysis.js';
import { CAST_MAX, castStateFor, collectControls } from './builder.js';
import {
  $, $$, currentModel, fillSelect, lastResult, openPicture, PROMPT_STYLE_KEY, promptStyle, REGISTRY,
  setPromptStyle, toast,
} from './core.js';
import { REFERENCE_SEND_PX } from './frames-and-layout.js';
import { isReplacing } from './keep.js';
import { segmentEl } from './library.js';

// ── visual references (H3) ───────────────────────────────────
//
// The server has always accepted controls.references and formatted them into
// the prompt as "<Picture N> role: … keep: … drop: …". Nothing ever sent them.
//
// The reason this stalled is that the LLM is text-only — an uploaded image
// tells it nothing. The CPU tagger from Tab 3 closes that: the image is
// described locally, and the description is what reaches the model. The file
// itself never leaves this machine and is never sent to the LLM.
//
// Video and audio landed 21 Aug. A video is described the same way, one step
// removed: ffmpeg samples frames from inside the clip and the tagger reads
// those. Audio is not described at all — nothing here listens to audio, and
// the panel says so rather than leaving an empty field looking broken.

/** How many detected tags to offer as keep-traits. The whole prompt has a
 *  7,000 character budget and Subject definitions is not the place to spend
 *  it — a long tag dump crowds out the shot blocks. */
const REFERENCE_TAG_LIMIT = 10;

/** Which lane a picked file belongs to, from the server's own allowlists.
 *  Returns null for a type no lane accepts. */
function laneForFile(file, limits) {
  const type = (file.type ?? '').toLowerCase();
  if ((limits?.allowed_image_types ?? []).includes(type)) return 'image';
  if ((limits?.allowed_video_types ?? []).includes(type)) return 'video';
  if ((limits?.allowed_audio_types ?? []).includes(type)) return 'audio';
  return null;
}
// A labelled picture is any mix of kinds (dataset.kinds, "character,place")
// and the people in it, in tap order (dataset.who, "1,2"), 6 Oct 2026.
// dataset.pictureLabel is the first kind in the old single-label form, kept
// for the server's older path. See kindsOf in server/picture-labels.mjs.
// Pose (12 Oct 2026) stands alone and is not offered in a frame mode, where
// every picture is a frame. See server/picture-labels.mjs.
// General (28 Oct 2026) stands alone the same way: a picture that is whatever
// the brief says it is, with nobody in it to number.
const KIND_ORDER = ['character', 'place', 'style', 'first-frame', 'last-frame', 'pose', 'general'];
// The kinds that are a picture's only kind, each with a card of its own.
export const ALONE = ['pose', 'general'];
const aloneKind = (tile) => ALONE.find((k) => kindsOf(tile).includes(k)) ?? null;
export const isFrame = (kind) => kind === 'first-frame' || kind === 'last-frame';
// The frame modes label their pictures too (9 Oct 2026), and every picture
// there is a frame whatever else it is: I2VA's is the first, L2VA's the
// last, and FL2VA's first picture the first frame and its second the last.
// FL2VA's ends are its position, not a choice (11 Oct 2026): the Director
// takes FL2VA images by slot, so a First/Last picker that stuck to a picture
// said the opposite of the video once the two were dragged round.
// dataset.frameKinds is stamped from position by renumber(); dataset.kinds
// (character, place, style) is shared with REF2VA, since what is in the
// picture does not change with the mode.
export const FRAME_MODES = ['I2VA', 'FL2VA', 'L2VA'];
// Who's in it: six buttons to start, and one more each time the highest is in
// use, up to ten - the owner's call for a ten-character animation (12 Oct
// 2026). Counted across every picture, so Character 7 can have its own.
// server/picture-labels.mjs MAX_CHARACTERS is the same ten.
const WHO_SHOWN = 6;
// Then "can we make it keep going", to a final cap of 70, with a word on the
// way up (the owner's, 12 Oct 2026). Said when that number is tapped.
const WHO_MAX = 70;
const WHO_NOTES = {
  20: 'Really? Do you really have 20 people in a single image, or are you trying to find the limit?',
  32: 'Are we really doing this?',
  45: 'I guess we are doing this.',
  69: 'Nice.',
  70: "I'm putting a cap on this now.",
};
function frameEndsOf(tile) {
  const mode = tile.dataset.frameMode;
  if (mode === 'I2VA') return ['first-frame'];
  if (mode === 'L2VA') return ['last-frame'];
  return [tile.dataset.frameKinds === 'last-frame' ? 'last-frame' : 'first-frame'];
}
export function kindsOf(tile) {
  const kinds = (tile.dataset.kinds || 'character').split(',');
  if (tile.dataset.frameMode) {
    const ends = frameEndsOf(tile);
    return KIND_ORDER.filter((k) => !ALONE.includes(k) && (isFrame(k) ? ends.includes(k) : kinds.includes(k)));
  }
  for (const k of ALONE) if (kinds.includes(k)) return [k];
  const known = KIND_ORDER.filter((k) => kinds.includes(k));
  return known.length ? known : ['character'];
}
/** Who is in a picture, in tap order, as numbers. People boxes, when the
 *  picture has them, say it instead: left to right by where each box sits. */
export function whoOf(tile) {
  const boxes = peopleBoxesOf(tile);
  if (boxes.length) return [...boxes].sort((a, b) => (a.box[0] + a.box[2]) - (b.box[0] + b.box[2])).map((b) => b.n);
  return (tile.dataset.who || '').split(',').filter(Boolean).map(Number);
}
/** A picture's people boxes: [{ n, box: [x1, y1, x2, y2] }], fractions of the picture. */
export function peopleBoxesOf(tile) {
  try {
    const list = JSON.parse(tile?.dataset?.boxes || '[]');
    return Array.isArray(list) ? list.filter((b) => Number.isInteger(b?.n) && Array.isArray(b?.box) && b.box.length === 4) : [];
  } catch { return []; }
}
/** Whether Who's in it means anything on this picture. */
// On a pose the numbers say who takes it, not who is in the picture.
export const takesWho = (tile) => kindsOf(tile).some((k) => k === 'character' || k === 'pose' || isFrame(k));
/** A clip lending one movement to a character: its numbers say who performs it. */
export const isOneMotion = (tile) => tile?.dataset?.kind === 'video' && tile.dataset.role === 'one_motion';

export function setupReferences(mount, model, restore = []) {
  const wrap = $('[data-bind="reference_list"]', mount);
  const tpl = $('template[data-bind="clip_tile"]', mount);
  const input = $('[data-bind="reference_upload"]', mount);
  const modeSel = $('[data-bind="mode"]', mount);
  if (!wrap || !tpl || !input) return;

  // Read when they are needed and not here: the first builder after a page
  // load is drawn before the server has said what it takes, and a video added
  // to that one went in as a broken picture.
  const typesFor = (which) => {
    const limits = TAGGERS?.limits;
    return which === 'audio'
      ? [...(limits?.allowed_audio_types ?? [])]
      : [...(limits?.allowed_image_types ?? []), ...(limits?.allowed_video_types ?? [])];
  };

  const lane = {
    visual: {
      el: $('[data-bind="lane_visual"]', mount),
      slots: $('[data-bind="slots_visual"]', mount),
      add: $('[data-bind="add_visual"]', mount),
      cap: $('[data-bind="cap_visual"]', mount),
    },
    audio: {
      el: $('[data-bind="lane_audio"]', mount),
      slots: $('[data-bind="slots_audio"]', mount),
      add: $('[data-bind="add_audio"]', mount),
      cap: $('[data-bind="cap_audio"]', mount),
    },
  };

  const editor = $('[data-bind="clip_editor"]', mount);
  const removeBtn = $('[data-bind="remove_selected"]', mount);
  const clearBtn = $('[data-bind="clear"]', mount);
  const scanBtn = $('[data-bind="scan_pictures"]', mount);

  let selectedLane = 'visual';
  let selected = null;      // the selected tile, or null
  let pickingFor = 'visual';

  const tiles = (which) =>
    $$('.mmd-tile', which ? lane[which].slots : wrap);

  // A tile's picture, full size. Caught before the tile's own click, so
  // looking does not select it; one listener for every tile, restored ones too.
  wrap.addEventListener('click', (e) => {
    const zoom = e.target.closest?.('[data-bind="zoom_btn"]');
    if (!zoom) return;
    e.stopPropagation();
    const tile = zoom.closest('.mmd-tile');
    const img = $('[data-bind="preview"]', tile);
    openPicture(img?.src, tile?.dataset.filename || img?.alt || '');
  }, true);

  // ── mode pills ───────────────────────────────────────────────
  //
  // The node shows every mode as a pill and highlights the active one. The
  // hidden select stays the source of truth: fillSelect() has already filled
  // it from the registry, so this reads the options rather than a list of its
  // own, and the frontend still hardcodes no mode.
  const pillWrap = $('[data-bind="mode_pills"]', mount);
  const pills = new Map();
  if (pillWrap && modeSel) {
    pillWrap.replaceChildren();
    for (const opt of [...modeSel.options]) {
      const b = document.createElement('button');
      b.type = 'button';
      b.className = 'mmd-pill';
      b.textContent = opt.value;
      b.setAttribute('aria-pressed', String(opt.value === modeSel.value));
      b.addEventListener('click', () => {
        if (b.disabled) return;
        modeSel.value = opt.value;
        modeSel.dispatchEvent(new Event('change', { bubbles: true }));
      });
      pills.set(opt.value, b);
      pillWrap.appendChild(b);
    }
  }

  /** Limits for the mode now selected, falling back to the loosest set. */
  const activeLimits = () =>
    (modeSel?.value && REFERENCE_MODE_LIMITS?.[modeSel.value]) || REFERENCE_LANE_LIMITS || null;

  // ── what a tile will be called in the prompt ─────────────────
  //
  // The badge is the actual label, so it has to follow the server's rule
  // exactly: labelsFor() in server/references.mjs maps role to class, a video
  // emits whatever its stream mode emits, and each class counts from 1
  // independently in document order. Both the map and the emits lists come
  // off the status poll, so this counts but never decides.
  // Numbered by what the file IS, as the Director's own badges are — every
  // image is `Picture N` whatever its role (18 Sep 2026, see ROLE_LABEL in
  // server/references.mjs for what the old role-based labels broke).
  function labelsForTile(tile) {
    if (tile.dataset.kind === 'video') {
      const m = REFERENCE_STREAM_MODES.find((x) => x.key === (tile.dataset.stream || 'video'));
      if (m?.emits?.length) return m.emits;
      return ['Video'];
    }
    if (tile.dataset.kind === 'audio') return ['Audio'];
    if (tile.dataset.kind === 'image') return ['Picture'];
    return [REFERENCE_ROLE_LABELS?.[tile.dataset.role] ?? 'Picture'];
  }

  /** Mark each picture with the frame mode it is in, if any. FL2VA's ends
   *  are first then last by order, every time, as the Director's slots are. */
  function stampFrames() {
    const mode = modeSel?.value;
    let at = 0;
    for (const t of tiles('visual')) {
      if (t.dataset.kind !== 'image') continue;
      if (FRAME_MODES.includes(mode)) {
        t.dataset.frameMode = mode;
        if (mode === 'FL2VA') t.dataset.frameKinds = at === 0 ? 'first-frame' : 'last-frame';
      } else {
        delete t.dataset.frameMode;
      }
      if (!t.hidden) at += 1;
      syncLabel(t);
    }
  }

  /**
   * Which visual tiles this mode sends. Hidden, never dropped: they come back
   * on a switch to a mode that takes them.
   *
   * Pictures by the same rule as video (11 Oct 2026). T2VA takes none, and
   * pictures added in another mode stayed on screen in a lane marked disabled
   * and were sent anyway, each as a subject the model was told to keep. The
   * frame modes take as many as MiniMax's guide gives them frames (one for
   * I2VA and L2VA, two for FL2VA), the first ones in panel order: a third
   * picture in FL2VA went to the model as a second last frame.
   */
  function gateVisual() {
    const lim = activeLimits();
    if (!lim) return;
    const cap = FRAME_MODES.includes(modeSel?.value) ? lim.image : Infinity;
    let pictures = 0;
    for (const t of tiles('visual')) {
      const isImage = t.dataset.kind === 'image';
      t.hidden = (!lim.video && t.dataset.kind === 'video') || (isImage && (!lim.image || pictures >= cap));
      if (isImage && !t.hidden) pictures += 1;
    }
  }

  /** What this panel is about to send, as auto-mode.js reads it. */
  function sending() {
    return tiles().filter((t) => !t.hidden)
      .map((t) => ({ kind: t.dataset.kind, kinds: t.dataset.kind === 'image' ? kindsOf(t) : undefined }));
  }

  /**
   * A picture nobody has labelled yet (dataset.kindsGuess) is whatever Auto
   * detect takes it for, and its buttons show that: alone it is the first
   * frame, beside anything else a character. Pressing any kind button makes it
   * the person's own answer and this leaves it alone.
   */
  function settleGuesses() {
    const kind = modeSel?.value === 'Auto detect' ? guessedKind(sending()) : 'character';
    for (const t of tiles('visual')) {
      if (!t.dataset.kindsGuess || t.dataset.kinds === kind) continue;
      t.dataset.kinds = kind;
      if (kind === 'character' && !whoOf(t).length) t.dataset.who = String(nextFreeCharacter());
      syncLabel(t);
    }
  }

  /** The line under the mode buttons: what Auto detect picked, and a way out of a guess. */
  function sayAutoMode() {
    const line = $('[data-bind="auto_mode"]', mount);
    if (!line) return;
    line.hidden = modeSel?.value !== 'Auto detect';
    if (line.hidden) return;
    const mode = autoModeOf(sending());
    const text = document.createElement('span');
    const name = document.createElement('strong');
    name.textContent = mode;
    text.append('Auto picked ', name, `: ${AUTO_SAYS[mode]}`);
    line.replaceChildren(text);
    const shown = tiles().filter((t) => !t.hidden);
    if (!shown.length || !shown.every((t) => t.dataset.kindsGuess)) return;
    const offer = shown.length === 1 ? ['Use it as a character instead', ['character']]
      : shown.length === 2 ? ['Use them as first and last frame', ['first-frame', 'last-frame']] : null;
    if (!offer) return;
    const b = document.createElement('button');
    b.type = 'button';
    b.className = 'mmd-btn';
    b.textContent = offer[0];
    b.addEventListener('click', () => {
      shown.forEach((t, i) => {
        delete t.dataset.kindsGuess;
        t.dataset.kinds = offer[1][i];
        syncLabel(t);
        clearTileReading(t);
      });
      renumber();
    });
    line.append(b);
  }

  function renumber() {
    gateVisual();
    settleGuesses();
    stampFrames();
    const counters = { Picture: 0, Video: 0, Audio: 0, Subject: 0 };
    for (const tile of tiles()) {
      const shown = labelsForTile(tile).map((l) => {
        counters[l] = (counters[l] ?? 0) + 1;
        return `${l} ${counters[l]}`;
      });
      const badge = $('[data-bind="badge"]', tile);
      if (badge) badge.textContent = shown.join(' + ');
    }
    describeLanes(mount);
    refreshCaps();
    sayAutoMode();
    for (const tile of tiles()) stampMeta(tile);
    if (selected) fillEditor(selected);
    syncScanButton();
    if (castReady) renderCast();
  }

  // Scan pictures: REF2VA only (Auto becomes REF2VA with pictures), and only
  // with two or more, which is when Generate scans them too.
  function syncScanButton() {
    if (!scanBtn || scanBtn.dataset.busy) return;
    const pictures = tiles('visual').filter((t) => !t.hidden && t.dataset.kind === 'image').length;
    // Labelled pictures are never scanned: the labels say who is who.
    scanBtn.hidden = labelsOn() || !['REF2VA', 'Auto detect'].includes(modeSel?.value) || pictures < 2;
  }
  scanBtn?.addEventListener('click', async () => {
    if (scanBtn.dataset.busy) return;
    scanBtn.dataset.busy = '1';
    scanBtn.disabled = true;
    const label = scanBtn.textContent;
    try {
      await scanPictures({
        onProgress: (text) => { scanBtn.textContent = text; },
      });
    } catch (err) {
      toast(err.message);
    } finally {
      delete scanBtn.dataset.busy;
      scanBtn.disabled = false;
      scanBtn.textContent = label;
      syncScanButton();
    }
  });

  function refreshCaps() {
    const lim = activeLimits();
    if (!lim) return;
    // What will be sent: a tile this mode hides is kept, not counted.
    const imgs = tiles('visual').filter((t) => t.dataset.kind === 'image' && !t.hidden).length;
    const vids = tiles('visual').filter((t) => t.dataset.kind === 'video' && !t.hidden).length;
    const auds = tiles('audio').filter((t) => !t.hidden).length;
    // Over the cap is stated on the lane itself, not only in the note below —
    // the node refuses past these and the lane is where the eye already is.
    const over = (n, max) => (n > max ? ' — over' : '');
    // Said, so a picture this mode hides does not look lost.
    const aside = tiles('visual').filter((t) => t.hidden).length;
    if (lane.visual.cap) {
      lane.visual.cap.textContent =
        `${imgs}/${lim.image} images · ${vids}/${lim.video} video${over(imgs, lim.image) || over(vids, lim.video)}` +
        (aside ? ` · ${aside} set aside in this mode` : '');
    }
    if (lane.audio.cap) lane.audio.cap.textContent = `${auds}/${lim.audio} audio${over(auds, lim.audio)}`;
  }

  // ── lane availability per mode ───────────────────────────────
  //
  // "Going to FL2VA hides non-image references but keeps them in memory so
  // they reappear when you switch back." Hidden, never dropped: a mode switch
  // that silently deleted four uploads would be the worst thing this panel
  // could do. A hidden tile is also skipped by the control serialiser, which
  // reads only what is visible — same rule the i2v last-frame control uses.
  function applyMode() {
    const lim = activeLimits();
    for (const [key, b] of pills) b.setAttribute('aria-pressed', String(key === modeSel?.value));
    if (!lim) return;

    const audioOff = !lim.audio;
    lane.audio.el?.setAttribute('data-disabled', String(audioOff));
    if (lane.audio.el) lane.audio.el.hidden = false;
    for (const t of tiles('audio')) t.hidden = audioOff;

    const videoOff = !lim.video;
    const imagesOff = !lim.image;

    lane.visual.el?.setAttribute('data-disabled', String(imagesOff && videoOff));
    if (lane.visual.add) lane.visual.add.hidden = imagesOff && videoOff;
    if (lane.audio.add) lane.audio.add.hidden = audioOff;

    if (audioOff && selectedLane === 'audio') selectLane('visual');
    if (selected?.hidden) select(null);
    renumber();
  }

  function selectLane(which) {
    selectedLane = which;
    for (const [key, l] of Object.entries(lane)) {
      l.el?.setAttribute('data-selected', String(key === which));
    }
  }

  // ── the selected clip, and the editor that edits it ──────────
  const roleSel = $('[data-bind="role"]', editor);
  const groupSel = $('[data-bind="subject_group"]', editor);
  const groupField = $('[data-bind="subject_group_field"]', editor);
  const streamSel = $('[data-bind="stream"]', editor);
  const streamField = $('[data-bind="stream_field"]', editor);
  const cropField = $('[data-bind="crop_field"]', editor);
  const cropStart = $('[data-bind="crop_start"]', editor);
  const cropEnd = $('[data-bind="crop_end"]', editor);
  const keepIn = $('[data-bind="keep"]', editor);
  const dropIn = $('[data-bind="drop"]', editor);
  const editHead = $('[data-bind="editor_head"]', editor);
  const editNote = $('[data-bind="editor_note"]', editor);
  // Pictures in REF2VA and Auto detect get one "This picture is" picker in
  // place of Role and grouping: Character 1 on two pictures is what a group
  // was. Video and audio keep their Role, and a base mode's pictures are frames.
  // See server/picture-labels.mjs.
  // What the picture is, any mix of kinds, and who is in it: number buttons
  // tapped left to right (6 Oct 2026). See kindsOf above.
  const kindSeg = $('[data-bind="picture_kind"]', editor);
  const kindField = $('[data-bind="picture_kind_field"]', editor);
  const whoChips = $('[data-bind="picture_who"]', editor);
  const whoField = $('[data-bind="picture_who_field"]', editor);
  const whoOrder = $('[data-bind="picture_who_order"]', editor);
  const whoAxis = $('[data-bind="picture_who_axis"]', editor);
  const whoHints = $('[data-bind="picture_who_hints"]', editor);
  const keepLabel = $('[data-bind="keep_label"]', editor);
  const dropField = $('[data-bind="drop_field"]', editor);
  const KIND_TEXT = { place: 'Place', style: 'Style', 'first-frame': 'First frame', 'last-frame': 'Last frame', pose: 'Pose', general: 'General' };
  function syncLabel(tile) {
    const [first] = kindsOf(tile);
    const who = whoOf(tile);
    tile.dataset.pictureLabel = first !== 'character' ? first
      : who.length > 1 ? `group-${who.join('')}` : `character-${who[0] ?? 1}`;
  }
  function setWho(tile, who) {
    // A character picture always shows somebody: the last number cannot be untapped.
    // A clip has no picture label, and nobody picked is allowed there.
    const clip = tile.dataset.kind === 'video';
    if (!clip && kindsOf(tile).includes('character') && !who.length) return;
    if (who.length) tile.dataset.who = who.join(',');
    else delete tile.dataset.who;
    if (!clip) syncLabel(tile);
  }
  const roleField = $('[data-bind="role_field"]', editor);
  const groupNote = $('[data-bind="group_note"]', editor);
  const labelNote = $('[data-bind="picture_label_note"]', editor);
  // Declarations, not consts: stampMeta and renumber can run before this line.
  function labelsOn() { return ['REF2VA', 'Auto detect', ...FRAME_MODES].includes($('[data-bind="mode"]', mount)?.value); }
  const labelNoteText = labelNote?.textContent ?? '';
  const FRAME_NOTE = 'Say what is in the frame and tap who is in it. With two or more, you can also say where each one stands. '
    + 'In the brief, write "Character 1", "Character 2".';
  /** The first Character number no other picture uses: a new picture is its own subject. */
  function nextFreeCharacter() {
    const used = new Set();
    for (const t of tiles('visual')) {
      if (t.dataset.kinds && (kindsOf(t).includes('character') || t.dataset.kindsGuess)) for (const n of whoOf(t)) used.add(n);
    }
    let n = 1;
    while (used.has(n) && n < WHO_MAX) n += 1;
    return n;
  }
  /** "Characters 1 + 2 + Place", "First frame · Character 1". */
  function pictureLabelText(tile) {
    const kinds = kindsOf(tile);
    const who = whoOf(tile);
    const names = who.length === 1 ? `Character ${who[0]}` : who.length ? `Characters ${who.join(' + ')}` : '';
    const text = kinds.map((k) => (k === 'character' ? names || 'Character 1' : KIND_TEXT[k])).join(' + ');
    return !kinds.includes('character') && names && takesWho(tile) ? `${text} · ${names}` : text;
  }
  function buildWhoChips(tile) {
    if (!whoChips) return;
    let highest = 0;
    for (const t of tiles('visual')) for (const n of whoOf(t)) highest = Math.max(highest, n);
    for (const n of whoOf(tile)) highest = Math.max(highest, n);
    const count = Math.min(WHO_MAX, Math.max(WHO_SHOWN, highest + 1));
    if ($$('.who-chip', whoChips).length === count) return;
    whoChips.replaceChildren(...Array.from({ length: count }, (_, i) => {
      const b = document.createElement('button');
      b.type = 'button';
      b.className = 'who-chip';
      b.dataset.who = String(i + 1);
      b.setAttribute('aria-pressed', 'false');
      b.textContent = String(i + 1);
      return b;
    }));
  }
  /** The person's few words per character, keyed by number. */
  function hintsOf(tile) {
    try { return JSON.parse(tile.dataset.whoHints || '{}') ?? {}; } catch { return {}; }
  }
  // A box per character once two or more are tapped: "red hair, guitar". Told
  // only "the one in the middle left", a 4B described the wrong girl in three
  // places out of four on a band picture; told what to look for, it got all
  // four (12 Oct 2026).
  function paintHints(tile, who) {
    if (!whoHints) return;
    whoHints.hidden = who.length < 2;
    if (who.length < 2) { whoHints.replaceChildren(); return; }
    const hints = hintsOf(tile);
    const focused = document.activeElement?.closest?.('[data-hint-for]')?.dataset.hintFor;
    if ($$('input', whoHints).map((i) => i.dataset.hintFor).join(',') === who.join(',')) return;
    whoHints.replaceChildren(...who.map((n) => {
      const row = document.createElement('label');
      row.className = 'who-hint';
      const num = document.createElement('span');
      num.textContent = String(n);
      const input = document.createElement('input');
      input.type = 'text';
      input.maxLength = 80;
      input.dataset.hintFor = String(n);
      // Looks, not props: hinted "blue hair, bass", a 27B handed her the bass
      // in a scene with no instruments in it (12 Oct 2026).
      input.placeholder = 'how they look, e.g. red hair, side ponytail';
      input.value = hints[n] ?? '';
      row.append(num, input);
      return row;
    }));
    if (focused) $(`input[data-hint-for="${focused}"]`, whoHints)?.focus();
  }
  function paintWho(tile) {
    buildWhoChips(tile);
    const who = whoOf(tile);
    // A pose's numbers are who takes it: nobody in it to tell apart or place.
    // So are a one-motion clip's: who performs it.
    const pose = kindsOf(tile).includes('pose') || isOneMotion(tile);
    paintHints(tile, pose ? [] : who);
    // No order unless one is picked (7 Oct 2026): then the numbers only say who is in it.
    const axis = ['x', 'y', 'z'].includes(tile.dataset.whoAxis) ? tile.dataset.whoAxis : null;
    for (const b of $$('.who-chip', whoChips ?? editor)) {
      const at = who.indexOf(Number(b.dataset.who));
      b.setAttribute('aria-pressed', String(at >= 0));
      b.dataset.order = axis && who.length > 1 && at >= 0 ? String(at + 1) : '';
    }
    if (whoAxis) {
      whoAxis.hidden = who.length < 2 || pose;
      for (const b of $$('button', whoAxis)) b.setAttribute('aria-pressed', String(b.dataset.axis === axis));
    }
    const way = { x: 'left to right', y: 'top to bottom', z: 'front to back' }[axis];
    if (whoOrder) whoOrder.textContent = who.length > 1 && way ? `${way}: ${who.join(', ')}` : '';
  }

  // ── People boxes (13 Oct 2026; server/people-boxes.mjs) ──
  // A box round each character on the picture itself. Find people asks the
  // model that reads this model's pictures to box everyone; Add character
  // drops one to drag over someone. Either way every box moves, resizes and
  // renumbers, so a wrong guess from the model is one drag to fix. With boxes,
  // who is in it and where they stand come from the boxes, and the server
  // reads each person from their own crop.
  const peopleField = $('[data-bind="people_field"]', editor);
  const peopleStage = $('[data-bind="people_stage"]', editor);
  const peopleNote = $('[data-bind="people_note"]', editor);
  const PEOPLE_NOTE = peopleNote?.textContent ?? '';
  // The box the person last clicked: its label sits on top. Its description
  // is that character's card in the Cast list, which a click scrolls to.
  let activeBox = null;
  const BOX_MIN = 0.04;
  // Under this many pixels wide a box shows its number alone, so neighbours'
  // labels do not run into each other.
  const BOX_LABEL_FULL = 84;
  const clamp01 = (v) => Math.min(1, Math.max(0, v));
  function setPeopleBoxes(tile, boxes) {
    if (boxes.length) {
      tile.dataset.boxes = JSON.stringify(boxes.map((b) => ({ n: b.n, box: b.box.map((v) => Number(clamp01(v).toFixed(4))) })));
    } else {
      delete tile.dataset.boxes;
    }
    syncLabel(tile);
    // Who the reader is told to look at changed, so what it saw is stale.
    clearTileReading(tile);
    renumber();
    fillEditor(tile);
  }
  function placeBox(el, [x1, y1, x2, y2]) {
    el.style.left = `${x1 * 100}%`;
    el.style.top = `${y1 * 100}%`;
    el.style.width = `${(x2 - x1) * 100}%`;
    el.style.height = `${(y2 - y1) * 100}%`;
  }
  function paintPeople(tile) {
    if (!peopleStage || !peopleField) return;
    const boxes = peopleBoxesOf(tile);
    $('[data-people="clear"]', peopleField).hidden = !boxes.length;
    $('[data-people="scan"]', peopleField).hidden = !whoOf(tile).length;
    let img = $('img', peopleStage);
    if (!img) {
      img = document.createElement('img');
      img.alt = '';
      img.draggable = false;
      peopleStage.replaceChildren(img);
    }
    if (tile._encoded && img.getAttribute('src') !== tile._encoded) {
      // Label widths are measured on the drawn picture: draw them again once
      // it has a size, or every label starts out as a bare number.
      img.addEventListener('load', () => { if (selected === tile) paintPeople(tile); }, { once: true });
      img.setAttribute('src', tile._encoded);
    }
    for (const el of $$('.people-box', peopleStage)) el.remove();
    if (!boxes.some((b) => b.n === activeBox)) activeBox = null;
    // Numbers offered on each box: the usual six, more as they are used.
    let highest = 0;
    for (const t of tiles('visual')) for (const n of whoOf(t)) highest = Math.max(highest, n);
    const offered = Math.min(WHO_MAX, Math.max(WHO_SHOWN, highest + 1));
    const width = $('img', peopleStage)?.getBoundingClientRect().width || 0;
    for (const b of boxes) peopleStage.append(boxEl(tile, b, offered, width * (b.box[2] - b.box[0]) >= BOX_LABEL_FULL));
  }
  function boxEl(tile, b, offered, full) {
    const el = document.createElement('div');
    el.className = 'people-box';
    el.dataset.n = String(b.n);
    if (b.n === activeBox) el.classList.add('active');
    placeBox(el, b.box);
    // The label is a plain tag sized to its text, with the picker laid over it
    // unseen: a <select> is as wide as its longest option whatever it shows,
    // so used as the label it ran past a narrow box (13 Oct 2026).
    const tag = document.createElement('span');
    tag.className = 'people-tag';
    // A narrow box shows its number alone; the list still says "Character N".
    tag.textContent = full ? `Character ${b.n}` : String(b.n);
    const pick = document.createElement('select');
    pick.className = 'people-pick';
    pick.setAttribute('aria-label', `Which character this box is (Character ${b.n})`);
    pick.title = `Character ${b.n}`;
    for (let n = 1; n <= Math.max(offered, b.n); n += 1) pick.append(new Option(`Character ${n}`, String(n)));
    tag.append(pick);
    pick.append(new Option('Remove box', 'remove'));
    pick.value = String(b.n);
    pick.addEventListener('pointerdown', (e) => {
      e.stopPropagation();
      if (activeBox !== b.n) { activeBox = b.n; markActive(); }
    });
    pick.addEventListener('change', () => {
      const boxes = peopleBoxesOf(tile);
      if (pick.value === 'remove') return setPeopleBoxes(tile, boxes.filter((x) => x.n !== b.n));
      const to = Number(pick.value);
      if (WHO_NOTES[to]) toast(WHO_NOTES[to], 4000);
      // Picking a number another box has swaps the two, hints and all.
      const hints = hintsOf(tile);
      const [mine, theirs] = [hints[b.n], hints[to]];
      if (mine) hints[to] = mine; else delete hints[to];
      if (theirs) hints[b.n] = theirs; else delete hints[b.n];
      tile.dataset.whoHints = JSON.stringify(hints);
      // The cards go with the people, when nobody else's pictures hold either number.
      swapCastCards(tile, b.n, to);
      activeBox = to;
      setPeopleBoxes(tile, boxes.map((x) => (x.n === b.n ? { ...x, n: to } : x.n === to ? { ...x, n: b.n } : x)));
    });
    const handle = document.createElement('span');
    handle.className = 'people-resize';
    handle.setAttribute('aria-hidden', 'true');
    el.append(tag, handle);
    el.addEventListener('pointerdown', (e) => dragBox(e, tile, el, b, e.target === handle ? 'resize' : 'move'));
    return el;
  }
  /** Which box is selected, marked without redrawing the boxes. */
  function markActive() {
    for (const el of $$('.people-box', peopleStage)) el.classList.toggle('active', Number(el.dataset.n) === activeBox);
  }
  /** Move a box, or resize it from its corner; saved when the pointer lets go.
   *  Pressing a box also selects it; a click without a drag shows its card. */
  function dragBox(e, tile, el, b, how) {
    if (e.button !== 0) return;
    e.preventDefault();
    if (activeBox !== b.n) {
      activeBox = b.n;
      markActive();
    }
    const rect = peopleStage.getBoundingClientRect();
    const [x1, y1, x2, y2] = b.box;
    const sx = e.clientX, sy = e.clientY;
    let next = b.box;
    el.setPointerCapture(e.pointerId);
    el.classList.add('dragging');
    const move = (ev) => {
      const dx = (ev.clientX - sx) / rect.width, dy = (ev.clientY - sy) / rect.height;
      if (how === 'move') {
        const ox = Math.min(1 - x2, Math.max(-x1, dx)), oy = Math.min(1 - y2, Math.max(-y1, dy));
        next = [x1 + ox, y1 + oy, x2 + ox, y2 + oy];
      } else {
        next = [x1, y1, Math.max(x1 + BOX_MIN, clamp01(x2 + dx)), Math.max(y1 + BOX_MIN, clamp01(y2 + dy))];
      }
      placeBox(el, next);
    };
    const up = () => {
      el.removeEventListener('pointermove', move);
      el.removeEventListener('pointerup', up);
      el.removeEventListener('pointercancel', up);
      el.classList.remove('dragging');
      if (next !== b.box) setPeopleBoxes(tile, peopleBoxesOf(tile).map((x) => (x.n === b.n ? { ...x, box: next } : x)));
      else focusCastCard(b.n);
    };
    el.addEventListener('pointermove', move);
    el.addEventListener('pointerup', up);
    el.addEventListener('pointercancel', up);
  }
  $('[data-bind="scan_picture"]', editor)?.addEventListener('click', () => {
    if (selected) scanCards(sceneKeysOf(selected));
  });
  peopleField?.addEventListener('click', async (e) => {
    const act = e.target.closest('button[data-people]')?.dataset.people;
    if (!act || !selected) return;
    const tile = selected;
    const boxes = peopleBoxesOf(tile);
    // Scan people (14 Oct 2026, the owner's call): read everyone in this
    // picture again from their boxes as they stand. Find people boxes the
    // picture afresh, which undid a person's resized boxes.
    if (act === 'scan') return scanCards(whoOf(tile));
    if (act === 'clear') {
      activeBox = null;
      return setPeopleBoxes(tile, []);
    }
    if (act === 'add') {
      // The lowest number not boxed yet in this picture: Character 1, 2, 3...
      const used = new Set(boxes.map((b) => b.n));
      let n = 1;
      while (used.has(n) && n < WHO_MAX) n += 1;
      const off = (boxes.length % 5) * 0.06;
      // The new box is selected.
      activeBox = n;
      return setPeopleBoxes(tile, [...boxes, { n, box: [0.3 + off, 0.15, 0.6 + off, 0.95].map(clamp01) }]);
    }
    if (act === 'find') {
      const btn = e.target.closest('button');
      if (!tile._encoded || !currentModel) return;
      btn.disabled = true;
      if (peopleNote) peopleNote.textContent = 'Looking for people…';
      try {
        const res = await fetch('/api/people', {
          method: 'POST',
          headers: { 'content-type': 'application/json' },
          body: JSON.stringify({ model: currentModel.key, image: tile._encoded }),
        });
        const out = await res.json().catch(() => ({}));
        if (!res.ok) throw new Error(out.message || `HTTP ${res.status}`);
        if (!out.people?.length) {
          if (peopleNote) peopleNote.textContent = 'Nobody was found. Use Add character to box them yourself.';
          return;
        }
        // Numbers the person already tapped carry over, left to right, when
        // the count matches; otherwise Character 1, 2, 3... left to right.
        const tapped = (tile.dataset.who || '').split(',').filter(Boolean).map(Number);
        const numbers = tapped.length === out.people.length ? tapped : out.people.map((_, i) => i + 1);
        // Find people again is how a card is read again (the owner's call, 14
        // Oct 2026: no Redo on the cards). Everyone it boxes is read fresh,
        // cards the person edited included: pressing it is the ask.
        for (const n of numbers) {
          const card = castEntry(n);
          card.force = true;
          card.failedSig = null;
        }
        setPeopleBoxes(tile, out.people.map((p, i) => ({ n: numbers[i], box: p.box })));
        if (peopleNote) peopleNote.textContent = `Found ${out.people.length} ${out.people.length === 1 ? 'person' : 'people'} in ${Math.round((out.ms ?? 0) / 1000)}s. Drag, resize or renumber any box that is off.`;
      } catch (err) {
        if (peopleNote) peopleNote.textContent = PEOPLE_NOTE;
        toast(err.message);
      } finally {
        btn.disabled = false;
      }
    }
  });

  // ── The Cast list (13 Oct 2026; server/picture-labels.mjs, /api/cast) ──
  // One card per character in the pictures: a thumbnail from their box, and
  // what they look like, read from all their pictures and editable. The text
  // is used at Generate as written; an empty card is read then, as before.
  // Per character, not per box: the reader already reads a character from
  // all their pictures together, and this is that reading made visible.
  // A card the person never touched is read again when their pictures or box
  // change; one they edited is only marked out of date, never overwritten.
  //
  // The place, the style and each Pose picture have a card too (14 Oct 2026,
  // the owner's call, built in the H3 Forge first): read from their own
  // pictures, editable, used as written. Card keys: a character's number,
  // then "place", "style" and "pose:<castId>" (a pose belongs to its tile,
  // which keeps its id when pictures move). The server names a pose by its
  // picture number, "pose@3" (requestKey).
  const castWrap = $('[data-bind="cast_list"]', mount);
  const castCards = $('[data-bind="cast_cards"]', mount);
  const castEls = new Map();
  // A var, so renumber() can ask before this line has run.
  var castReady = true;
  /** The characters in the pictures sent in this mode, by number. */
  function castNumbers() {
    if (!labelsOn()) return [];
    const nums = new Set();
    for (const t of castTiles()) for (const n of whoOf(t)) nums.add(n);
    return [...nums].sort((a, b) => a - b);
  }
  const isScene = (key) => typeof key === 'string';
  /** Scene cards only where there are Subject definitions: REF2VA, and Auto detect, which is REF2VA with these. */
  function sceneOn() { return ['REF2VA', 'Auto detect'].includes($('[data-bind="mode"]', mount)?.value); }
  /** Visible pictures, in the order they are sent: <Picture N> is the N-th. */
  function pictureTiles() {
    return $$('[data-bind="reference_list"] .mmd-tile', mount).filter((t) => !t.hidden && t.dataset.kind === 'image');
  }
  /** Every card in order: the characters, then the place, the style and each pose. */
  function castKeys() {
    const keys = castNumbers();
    if (!labelsOn() || !sceneOn()) return keys;
    const shown = pictureTiles();
    for (const kind of ['place', 'style']) if (shown.some((t) => !kindsOf(t).includes('pose') && kindsOf(t).includes(kind))) keys.push(kind);
    for (const t of shown) if (aloneKind(t)) keys.push(`${aloneKind(t)}:${t.dataset.castId}`);
    return keys;
  }
  /** The pictures a card is read from. */
  function cardTiles(key) {
    if (!isScene(key)) return castTiles(key);
    const alone = aloneOfKey(key);
    if (alone) return pictureTiles().filter((t) => t.dataset.castId === key.slice(alone.length + 1) && kindsOf(t).includes(alone));
    return pictureTiles().filter((t) => !kindsOf(t).includes('pose') && kindsOf(t).includes(key));
  }
  /** "pose" for "pose:<castId>", "general" for "general:<castId>", else null. */
  function aloneOfKey(key) {
    return isScene(key) ? ALONE.find((k) => key.startsWith(`${k}:`)) ?? null : null;
  }
  /** What the server calls a card: 2, "place", "style", "pose@3", "general@3". */
  function requestKey(key) {
    const alone = aloneOfKey(key);
    if (!alone) return key;
    const tile = cardTiles(key)[0];
    return tile ? `${alone}@${pictureTiles().indexOf(tile) + 1}` : null;
  }
  function cardLabel(key) {
    if (!isScene(key)) return `Character ${key}`;
    const alone = aloneOfKey(key);
    if (alone) {
      const r = requestKey(key);
      return `${alone === 'pose' ? 'Pose' : 'General'} (Picture ${r ? r.slice(alone.length + 1) : '?'})`;
    }
    return key === 'place' ? 'The place' : 'The style';
  }
  const kindOfKey = (key) => (!isScene(key) ? 'character' : aloneOfKey(key) ?? key);
  const CARD_PLACEHOLDER = {
    character: 'What they look like: hair, eyes, build, clothes. Read from their pictures, or write it yourself.',
    place: 'The setting: where it is, its landmarks, the light and the time of day.',
    style: 'The medium (photo, semi-real, anime, oil painting…), then the linework, shading and colours.',
    pose: 'The pose only: the stance, where the arms and legs are, the gesture, which way they face. Looks and clothes are left out.',
    general: 'What this picture is for: a body part, an object, an action, a detail. Read from the picture and your brief, or write it yourself.',
  };
  /** A picture's scene cards, for Scan picture: its pose, or its place and style. */
  function sceneKeysOf(tile) {
    if (aloneKind(tile)) return [`${aloneKind(tile)}:${tile.dataset.castId}`];
    return ['place', 'style'].filter((k) => kindsOf(tile).includes(k));
  }
  /** Read cards again, edited ones included: pressing the button is the ask. */
  function scanCards(keys) {
    for (const key of keys) {
      const card = castEntry(key);
      card.force = true;
      card.failedSig = null;
    }
    renderCast();
    clearTimeout(castTimer);
    runCastQueue();
  }
  /** Visible pictures that show people: characters and frames, never a pose. */
  function castTiles(n = null) {
    return tiles('visual').filter((t) => !t.hidden && t.dataset.kind === 'image'
      && !kindsOf(t).includes('pose') && kindsOf(t).some((k) => k === 'character' || isFrame(k))
      && (n == null || whoOf(t).includes(n)));
  }
  /** The note a person typed. The tagger fills the same box a few seconds after a picture is
   *  added, and that is never sent, so it must not count as a change: every picture was read twice. */
  const typedKeep = (t) => (t.dataset.keepAuto === '1' ? '' : t.dataset.keep ?? '');
  /** Everything the reader is told about character n, so a change shows as out of date.
   *  Not the frame kinds: a mode switch makes a picture a frame, and their look is the same. */
  function castSig(n) {
    // A scene card: its pictures, what they are, how many take a pose, and their notes.
    if (isScene(n)) {
      return JSON.stringify(cardTiles(n).map((t) => [t.dataset.castId, kindsOf(t).filter((k) => !isFrame(k)).join(','),
        n.startsWith('pose:') ? whoOf(t).length : 0, typedKeep(t), t.dataset.drop ?? '']));
    }
    return JSON.stringify(castTiles(n).map((t) => {
      const who = whoOf(t);
      // A picture that is only a frame counts as a character's, so Auto detect
      // moving it between the two does not read the same picture twice.
      return [t.dataset.castId, kindsOf(t).filter((k) => !isFrame(k)).join(',') || 'character', peopleBoxesOf(t).find((b) => b.n === n)?.box ?? null,
        who.indexOf(n), who.length, t.dataset.whoAxis ?? '', hintsOf(t)[n] ?? '', typedKeep(t), t.dataset.drop ?? ''];
    }));
  }
  function castEntry(n) {
    const state = castStateFor(model.key);
    if (!state.has(n)) state.set(n, { text: '', sig: null, edited: false, reading: false, error: null, failedSig: null, force: false });
    return state.get(n);
  }
  /** Does this card need a read: asked for by Find people, empty and untouched, or out of date and never edited. */
  function castNeedsRead(n) {
    const e = castEntry(n);
    const sig = castSig(n);
    if (e.reading || !cardTiles(n).some((t) => t._encoded)) return false;
    if (e.force) return true;
    if (e.edited || e.failedSig === sig) return false;
    return !e.text || e.sig !== sig;
  }
  let castTimer = null;
  let castBusy = false;
  /** Draw the cards, and start reading any that need it once the person stops changing things. */
  function renderCast() {
    // Gone with a model switch: a late picture encode must not start reads for it.
    if (!castWrap?.isConnected || !castCards) return;
    const nums = castKeys();
    castWrap.hidden = !nums.length;
    for (const [n, el] of castEls) if (!nums.includes(n)) { el.remove(); castEls.delete(n); }
    nums.forEach((n, i) => {
      const el = castEls.get(n) ?? castCardEl(n);
      if (castCards.children[i] !== el) castCards.insertBefore(el, castCards.children[i] ?? null);
      paintCastCard(n);
    });
    clearTimeout(castTimer);
    if (nums.some(castNeedsRead)) castTimer = setTimeout(runCastQueue, 1500);
  }
  async function runCastQueue() {
    if (castBusy || !castEls.size || !castWrap?.isConnected) return;
    const n = castKeys().find(castNeedsRead);
    if (n == null) return;
    castBusy = true;
    try {
      await readCastCard(n, castEntry(n).force);
    } finally {
      castBusy = false;
    }
    if (!castWrap?.isConnected) return;
    renderCast();
    // The wait is for the person to stop changing boxes, not between reads:
    // the next card in line is read straight away.
    if (castKeys().some(castNeedsRead)) {
      clearTimeout(castTimer);
      runCastQueue();
    }
  }
  /** The request for one card: the pictures it is not read from go without their image. */
  function castPayload(n) {
    const controls = collectControls();
    delete controls.cast;
    const rows = $$('[data-bind="reference_list"] .mmd-tile', mount).filter((t) => !t.hidden);
    const own = isScene(n) ? new Set(cardTiles(n)) : null;
    (controls.references ?? []).forEach((ref, i) => {
      const row = rows[i];
      if (!row || row.dataset.kind !== 'image') return;
      if (own ? !own.has(row) : !whoOf(row).includes(n) && !kindsOf(row).some(isFrame)) delete ref.image;
    });
    const which = isScene(n) ? { subject: requestKey(n) } : { character: n };
    return { model: model.key, brief: $('[data-bind="brief"]', mount)?.value ?? '', controls, ...which };
  }
  async function readCastCard(n, redo) {
    const e = castEntry(n);
    const sig = castSig(n);
    e.reading = true;
    e.typedDuring = false;
    e.error = null;
    paintCastCard(n);
    try {
      const res = await fetch('/api/cast', {
        method: 'POST',
        headers: { 'content-type': 'application/json' },
        body: JSON.stringify({ ...castPayload(n), redo }),
      });
      const out = await res.json().catch(() => ({}));
      if (!res.ok) throw new Error(out.message || `HTTP ${res.status}`);
      // Typed into while it was being read: what they typed stays.
      if (e.typedDuring) return;
      e.text = String(out.text ?? '').slice(0, CAST_MAX);
      e.edited = false;
      e.sig = sig;
      e.failedSig = null;
    } catch (err) {
      e.error = err.message;
      e.failedSig = sig;
    } finally {
      e.reading = false;
      e.force = false;
      e.typedDuring = false;
      paintCastCard(n);
    }
  }
  function castCardEl(n) {
    const el = document.createElement('div');
    el.className = 'cast-card';
    el.dataset.n = String(n);
    const thumb = document.createElement('div');
    thumb.className = 'cast-thumb';
    const img = document.createElement('img');
    img.alt = '';
    thumb.append(img);
    const body = document.createElement('div');
    body.className = 'cast-body';
    const top = document.createElement('div');
    top.className = 'cast-top';
    const name = document.createElement('span');
    name.className = 'cast-name';
    name.textContent = cardLabel(n);
    const status = document.createElement('span');
    status.className = 'cast-status';
    top.append(name, status);
    const box = document.createElement('textarea');
    box.rows = 4;
    box.maxLength = CAST_MAX;
    box.placeholder = CARD_PLACEHOLDER[kindOfKey(n)];
    box.setAttribute('aria-label', `${cardLabel(n)}: description`);
    const count = document.createElement('span');
    count.className = 'cast-count';
    box.addEventListener('input', () => {
      const e = castEntry(n);
      e.text = box.value;
      e.edited = true;
      // What they type wins over a read still on its way, and over a Find people still waiting.
      e.force = false;
      if (e.reading) e.typedDuring = true;
      e.sig = castSig(n);
      e.error = null;
      paintCastCard(n);
    });
    body.append(top, box, count);
    el.append(thumb, body);
    castEls.set(n, el);
    return el;
  }
  function paintCastCard(n) {
    const el = castEls.get(n);
    if (!el) return;
    const e = castEntry(n);
    const box = $('textarea', el);
    const stale = Boolean(e.text) && e.sig !== castSig(n);
    // Read from a picture since swapped, and not the person's own words: not
    // shown, and not sent (collectControls). Generate pressed before the new
    // read came back used to describe whoever was in the last picture.
    e.outdated = stale && !e.edited;
    const text = e.outdated ? '' : e.text;
    if (document.activeElement !== box && box.value !== text) box.value = text;
    box.disabled = e.reading;
    $('.cast-count', el).textContent = `${text.length}/${CAST_MAX}`;
    const state = e.reading ? 'reading' : e.error ? 'error' : stale && e.edited ? 'stale' : '';
    el.dataset.state = state;
    // A pose's picture number moves with the pictures.
    $('.cast-name', el).textContent = cardLabel(n);
    const scene = isScene(n);
    $('.cast-status', el).textContent = e.reading ? (scene ? 'Reading the picture…' : 'Reading their pictures…')
      : e.error ? e.error
        : stale && e.edited ? (scene
          ? 'Out of date: its picture or notes changed. Your text is used as it is; Scan picture reads it again.'
          : 'Out of date: their pictures or box changed. Your text is used as it is; Scan people on their picture reads them again.')
          : !text ? (castNeedsRead(n) ? 'Waiting to read…' : 'Empty: read when you Generate.')
            : e.edited ? 'Edited by you' : scene ? 'From the picture' : 'From their pictures';
    paintCastThumb(n, $('img', el));
  }
  /** Their face for the card: their box in the first picture that has one, else the first picture. */
  function paintCastThumb(n, img) {
    const shown = cardTiles(n);
    const tile = (!isScene(n) && shown.find((t) => peopleBoxesOf(t).some((b) => b.n === n))) || shown[0];
    const src = tile?._encoded || $('[data-bind="preview"]', tile ?? document.createElement('div'))?.src;
    if (!src) { img.removeAttribute('src'); return; }
    const box = peopleBoxesOf(tile).find((b) => b.n === n)?.box ?? [0, 0, 1, 1];
    const key = `${tile.dataset.castId}:${box.join(',')}`;
    if (img.dataset.key === key) return;
    img.dataset.key = key;
    const pic = new Image();
    pic.onload = () => {
      if (img.dataset.key !== key) return;
      const [x1, y1, x2, y2] = box;
      const sw = Math.max(1, (x2 - x1) * pic.naturalWidth), sh = Math.max(1, (y2 - y1) * pic.naturalHeight);
      const scale = Math.min(1, 192 / sh, 144 / sw);
      const c = document.createElement('canvas');
      c.width = Math.round(sw * scale);
      c.height = Math.round(sh * scale);
      c.getContext('2d').drawImage(pic, x1 * pic.naturalWidth, y1 * pic.naturalHeight, sw, sh, 0, 0, c.width, c.height);
      img.src = c.toDataURL('image/jpeg', 0.85);
    };
    pic.src = src;
  }
  /** A click on a box: their card, scrolled to and lit for a moment. */
  function focusCastCard(n) {
    const el = castEls.get(n);
    if (!el || castWrap?.hidden) return;
    el.scrollIntoView({ block: 'center', behavior: 'smooth' });
    el.classList.remove('flash');
    void el.offsetWidth;
    el.classList.add('flash');
    setTimeout(() => el.classList.remove('flash'), 1200);
  }
  /** Renumbering a box swaps its card with the other number's, when only this picture holds them. */
  function swapCastCards(tile, a, b) {
    const elsewhere = castTiles().some((t) => t !== tile && (whoOf(t).includes(a) || whoOf(t).includes(b)));
    if (elsewhere) return;
    const state = castStateFor(model.key);
    const [ea, eb] = [state.get(a), state.get(b)];
    if (ea) state.set(b, ea); else state.delete(b);
    if (eb) state.set(a, eb); else state.delete(a);
  }

  // roleSel is already populated: the generic pass over [data-bind="role"] in
  // renderBuilder() fills it from model.reference_roles. Not repeated here.
  if (streamSel) {
    fillSelect(streamSel, REFERENCE_STREAM_MODES.map((m) => m.key), 'video',
      (k) => REFERENCE_STREAM_MODES.find((m) => m.key === k)?.label ?? k);
  }

  function select(tile) {
    selected = tile && !tile.hidden ? tile : null;
    for (const t of tiles()) t.setAttribute('data-selected', String(t === selected));
    if (editor) editor.hidden = !selected;
    if (removeBtn) removeBtn.hidden = !selected;
    if (selected) {
      selectLane(selected.closest('[data-lane]')?.dataset.lane ?? 'visual');
      fillEditor(selected);
    }
  }

  function fillEditor(tile) {
    if (!editor || tile !== selected) return;
    if (editHead) {
      editHead.textContent =
        `${$('[data-bind="badge"]', tile)?.textContent || '—'} · ${tile.dataset.filename || ''}`;
    }
    if (roleSel) roleSel.value = tile.dataset.role || roleSel.options[0]?.value || '';
    const labelledPicture = labelsOn() && tile.dataset.kind === 'image';
    const frameMode = tile.dataset.frameMode;
    if (kindField) kindField.hidden = !labelledPicture;
    if (whoField) whoField.hidden = true;
    if (peopleField) peopleField.hidden = true;
    if (labelledPicture && kindSeg) {
      const kinds = kindsOf(tile);
      for (const b of $$('button', kindSeg)) {
        // A frame mode decides the ends itself (FL2VA by position), so no frame buttons.
        b.hidden = Boolean(frameMode) && (isFrame(b.dataset.kind) || ALONE.includes(b.dataset.kind));
        b.setAttribute('aria-pressed', String(kinds.includes(b.dataset.kind)));
      }
      // Place and style alone have nobody to pick.
      if (whoField) whoField.hidden = !takesWho(tile);
      const scanPicture = $('[data-bind="scan_picture"]', editor);
      if (scanPicture) scanPicture.hidden = !sceneOn() || !tile._encoded || !sceneKeysOf(tile).length;
      const whoTitle = whoField?.querySelector(':scope > span');
      if (whoTitle) whoTitle.textContent = kinds.includes('pose') ? 'Who takes this pose' : "Who's in it";
      paintWho(tile);
      // People boxes on a character picture in REF2VA, and on any frame in
      // I2VA, FL2VA and L2VA (13 Oct 2026): with boxes on it, they say who is
      // in it, so the number buttons step aside. Not on a pose.
      const canBox = (Boolean(frameMode) || kinds.includes('character')
        || (modeSel?.value === 'Auto detect' && FRAME_MODES.includes(autoModeOf(sending())))) && !kinds.includes('pose') && Boolean(tile._encoded);
      if (peopleField) peopleField.hidden = !canBox;
      if (canBox) {
        if (whoField && peopleBoxesOf(tile).length) whoField.hidden = true;
        paintPeople(tile);
      }
    }
    // A clip lending one movement (7 Dec 2026): who performs it, and which
    // movement. The crop cuts the clip down to it.
    const oneMotion = isOneMotion(tile);
    if (oneMotion && whoField) {
      whoField.hidden = false;
      const whoTitle = whoField.querySelector(':scope > span');
      if (whoTitle) whoTitle.textContent = 'Who does this motion';
      paintWho(tile);
    }
    // One box on a labelled picture: what to use it for. Empty means all of it.
    if (keepLabel) keepLabel.textContent = oneMotion ? 'Which motion' : labelledPicture ? 'Use it for' : 'Traits to keep';
    if (keepIn) {
      keepIn.placeholder = oneMotion ? 'the whole crop, or e.g. "the spin at the start"'
        : labelledPicture ? 'everything, or e.g. "just her haircut"' : '';
    }
    if (dropField) dropField.hidden = labelledPicture && !(tile.dataset.drop ?? '').trim();
    if (roleField) roleField.hidden = labelledPicture;
    if (groupNote) groupNote.hidden = labelsOn();
    if (labelNote) {
      labelNote.hidden = !labelsOn();
      labelNote.textContent = !frameMode ? labelNoteText
        : frameMode === 'FL2VA' ? `The first picture is the first frame and the second the last: drag them to swap. ${FRAME_NOTE}` : FRAME_NOTE;
    }
    const canGroup = !labelledPicture && tile.dataset.kind === 'image' && roleSel?.value === 'subject'
      && ['REF2VA', 'Auto detect'].includes(modeSel?.value);
    if (groupField) groupField.hidden = !canGroup;
    if (groupSel) groupSel.value = canGroup ? (tile.dataset.subjectGroup || '') : '';
    const isVideo = tile.dataset.kind === 'video';
    const isClip = isVideo || tile.dataset.kind === 'audio';
    if (streamField) streamField.hidden = !isVideo;
    if (streamSel && isVideo) {
      streamSel.value = tile.dataset.stream || 'video';
      streamSel.disabled = tile.dataset.hasAudio === 'false';
    }
    if (cropField) cropField.hidden = !isClip;
    if (cropStart) cropStart.value = tile.dataset.cropStart || '';
    if (cropEnd) cropEnd.value = tile.dataset.cropEnd || '';
    // A labelled picture shows its keep field empty while it holds only the
    // tagger's guess, because that guess is not sent. Normal mode shows it.
    const taggerOnly = labelledPicture && tile.dataset.keepAuto === '1';
    if (keepIn) keepIn.value = taggerOnly ? '' : tile.dataset.keep || '';
    if (dropIn) dropIn.value = tile.dataset.drop || '';
    if (editNote) {
      editNote.textContent = taggerOnly
        ? 'Leave it empty to use the whole picture, or say what it is for, like "just her haircut".'
        : tile.dataset.note || '';
    }
  }

  // Writing back. Each control edits the selected tile and nothing else, so a
  // stale selection cannot bleed into the wrong clip.
  // What the reader was told about a picture: changing it makes the reading
  // on the tile stale, and the next Generate reads it again.
  const READ_INPUTS = new Set(['role', 'subjectGroup', 'keep', 'drop']);
  const writeBack = (el, key, after) =>
    el?.addEventListener('input', () => {
      if (!selected) return;
      selected.dataset[key] = el.value;
      if (READ_INPUTS.has(key)) clearTileReading(selected);
      after?.();
      if (READ_INPUTS.has(key)) renderCast();
    });
  writeBack(roleSel, 'role', renumber);
  writeBack(groupSel, 'subjectGroup', () => stampMeta(selected));
  writeBack(streamSel, 'stream', renumber);
  writeBack(keepIn, 'keep', () => { delete selected.dataset.keepAuto; });
  writeBack(dropIn, 'drop');
  writeBack(cropStart, 'cropStart', updateCropDuration);
  writeBack(cropEnd, 'cropEnd', updateCropDuration);
  roleSel?.addEventListener('change', () => { if (selected) { selected.dataset.role = roleSel.value; renumber(); } });
  // What the picture is; Character picks a number no other picture uses.
  // Every button toggles on its own, so any mix can be on; the last one on
  // cannot be turned off.
  kindSeg?.addEventListener('click', (e) => {
    const b = e.target.closest('button[data-kind]');
    if (!b || !selected) return;
    const kind = b.dataset.kind;
    const kinds = kindsOf(selected);
    const next = kinds.includes(kind) ? kinds.filter((k) => k !== kind) : [...kinds, kind];
    // A guess shown in a frame mode is still only that until a kind is pressed.
    const guessed = selected.dataset.kindsGuess && !selected.dataset.frameMode;
    if (!next.length) return;
    delete selected.dataset.kindsGuess;
    // Pressing Character on a guessed first frame means "a character, not a
    // frame", so the guess goes rather than staying beside it.
    if (guessed && isFrame(kinds[0]) && !kinds.includes(kind)) next.splice(0, next.length, kind);
    // In a frame mode the picture is always a frame, and which end is the
    // mode's (no frame buttons show); Character, place and style may all be
    // off. REF2VA's own frame kinds are left as they were.
    if (selected.dataset.frameMode) {
      if (isFrame(kind)) return;
      const ref2vaFrames = (selected.dataset.kinds || '').split(',').filter(isFrame);
      const kept = KIND_ORDER.filter((k) => !isFrame(k) && next.includes(k)).concat(ref2vaFrames);
      selected.dataset.kinds = kept.length ? kept.join(',') : 'none';
      if (kind === 'character' && next.includes(kind) && !whoOf(selected).length) selected.dataset.who = String(nextFreeCharacter());
      syncLabel(selected);
      clearTileReading(selected);
      renumber();
      return;
    }
    // Pose and General stand alone: picking one clears the rest, picking
    // anything else clears it. A pose's numbers mean who takes it, and a
    // General picture has none, so the old ones go.
    let kindsNext = next;
    if (ALONE.includes(kind) && next.includes(kind)) {
      kindsNext = [kind];
      delete selected.dataset.who;
      delete selected.dataset.whoAxis;
      delete selected.dataset.whoHints;
    } else if (!ALONE.includes(kind) && kinds.some((k) => ALONE.includes(k))) {
      kindsNext = next.filter((k) => !ALONE.includes(k));
      delete selected.dataset.who;
    }
    // Character picks a number no other picture uses, unless people are
    // already tapped (a frame's).
    if (kind === 'character' && kindsNext.includes(kind) && !whoOf(selected).length) selected.dataset.who = String(nextFreeCharacter());
    selected.dataset.kinds = KIND_ORDER.filter((k) => kindsNext.includes(k)).join(',');
    if (!takesWho(selected)) delete selected.dataset.who;
    syncLabel(selected);
    clearTileReading(selected);
    renumber();
    fillEditor(selected);
  });
  // Which way the tap order runs, if any: none until one is picked, and
  // tapping the picked one again takes it off.
  whoAxis?.addEventListener('click', (e) => {
    const b = e.target.closest('button[data-axis]');
    if (!b || !selected) return;
    if (selected.dataset.whoAxis === b.dataset.axis) delete selected.dataset.whoAxis;
    else selected.dataset.whoAxis = b.dataset.axis;
    clearTileReading(selected);
    paintWho(selected);
    renumber();
  });
  // Who's in it: a tap adds that number at the right-hand end, a second tap
  // takes it out. The order of taps is where they stand, if an order is picked.
  whoChips?.addEventListener('click', (e) => {
    const b = e.target.closest('.who-chip');
    if (!b || !selected) return;
    const n = Number(b.dataset.who);
    const who = whoOf(selected);
    if (!who.includes(n) && WHO_NOTES[n]) toast(WHO_NOTES[n], 4000);
    setWho(selected, who.includes(n) ? who.filter((x) => x !== n) : [...who, n]);
    clearTileReading(selected);
    paintWho(selected);
    renumber();
  });
  whoHints?.addEventListener('input', (e) => {
    const input = e.target.closest('input[data-hint-for]');
    if (!input || !selected) return;
    const hints = hintsOf(selected);
    const text = input.value.trim();
    if (text) hints[input.dataset.hintFor] = text;
    else delete hints[input.dataset.hintFor];
    selected.dataset.whoHints = JSON.stringify(hints);
    // What the reader is told to look for changed, so what it saw is stale.
    clearTileReading(selected);
    renderCast();
  });
  streamSel?.addEventListener('change', () => { if (selected) { selected.dataset.stream = streamSel.value; renumber(); } });

  /** The crop is what actually gets sent, so it is what the 2-15s check must
   *  see. An empty or nonsensical crop falls back to the source duration. */
  function updateCropDuration() {
    if (!selected) return;
    const src = Number(selected.dataset.sourceDuration);
    const a = Number(selected.dataset.cropStart);
    const b = Number(selected.dataset.cropEnd);
    const span = Number.isFinite(a) && Number.isFinite(b) && b > a ? b - a : src;
    if (Number.isFinite(span) && span > 0) selected.dataset.duration = String(span);
    else delete selected.dataset.duration;
    stampMeta(selected);
    describeLanes(mount);
  }

  function stampMeta(tile) {
    const meta = $('[data-bind="meta"]', tile);
    if (!meta) return;
    const bits = [];
    const d = Number(tile.dataset.duration);
    if (Number.isFinite(d) && d > 0) bits.push(`${d.toFixed(1)}s`);
    const src = Number(tile.dataset.sourceDuration);
    if (Number.isFinite(src) && src > 0 && Math.abs(src - d) > 0.05) bits.push(`of ${src.toFixed(1)}s`);
    if (labelsOn() && tile.dataset.kind === 'image') {
      bits.push(pictureLabelText(tile));
    } else if (tile.dataset.kind === 'image' && tile.dataset.role === 'subject'
      && tile.dataset.subjectGroup && ['REF2VA', 'Auto detect'].includes(modeSel?.value)) {
      bits.push(`Group ${tile.dataset.subjectGroup}`);
    }
    meta.textContent = bits.join(' ');
  }

  // ── drag to reorder ──────────────────────────────────────────
  //
  // Not decoration: the badge number comes from position, so dragging a tile
  // is how someone decides which picture is <Picture 1>. Within a lane only —
  // moving a still into the audio lane would be a lie about what the file is.
  let dragging = null;
  function wireDrag(tile) {
    tile.addEventListener('dragstart', (e) => {
      dragging = tile;
      tile.setAttribute('data-dragging', 'true');
      e.dataTransfer.effectAllowed = 'move';
      // Firefox will not start a drag without data on the transfer.
      e.dataTransfer.setData('text/plain', '');
    });
    tile.addEventListener('dragend', () => {
      dragging?.removeAttribute('data-dragging');
      for (const t of tiles()) t.removeAttribute('data-dropbefore');
      dragging = null;
      renumber();
    });
    tile.addEventListener('dragover', (e) => {
      if (!dragging || dragging === tile) return;
      if (dragging.parentElement !== tile.parentElement) return;
      e.preventDefault();
      tile.setAttribute('data-dropbefore', 'true');
    });
    tile.addEventListener('dragleave', () => tile.removeAttribute('data-dropbefore'));
    tile.addEventListener('drop', (e) => {
      if (!dragging || dragging === tile) return;
      if (dragging.parentElement !== tile.parentElement) return;
      e.preventDefault();
      // Stopped here, or the drop bubbles to the lane's "files from the OS"
      // handler below — and Chrome attaches a dragged <img> to the transfer
      // as a file, so a reorder also added the picture again. Reported by
      // A user 11 Sep 2026: "when trying to move an image it duplicates it",
      // 5 pictures became 13.
      e.stopPropagation();
      tile.removeAttribute('data-dropbefore');
      tile.parentElement.insertBefore(dragging, tile);
      renumber();
    });
  }

  // ── adding files ─────────────────────────────────────────────
  for (const which of ['visual', 'audio']) {
    lane[which].el?.addEventListener('click', () => selectLane(which));
    lane[which].add?.addEventListener('click', (e) => {
      e.stopPropagation();
      pickingFor = which;
      input.accept = typesFor(which).join(',');
      input.click();
    });
    // Drag a file from the OS onto the lane it belongs in.
    //
    // A tile being reordered is NOT a file from the OS, whatever the transfer
    // says: Chrome puts a dragged thumbnail on it as a file, which is how a
    // reorder became an upload (11 Sep 2026). While `dragging` is set, the
    // lane only accepts it as a move — onto empty lane space, to the end —
    // and never reads the transfer's files.
    lane[which].el?.addEventListener('dragover', (e) => {
      if (dragging) {
        if (dragging.parentElement === lane[which].slots) e.preventDefault();
        return;
      }
      if (!e.dataTransfer?.types?.includes('Files')) return;
      e.preventDefault();
      lane[which].el.setAttribute('data-dropping', 'true');
    });
    lane[which].el?.addEventListener('dragleave', () =>
      lane[which].el.removeAttribute('data-dropping'));
    lane[which].el?.addEventListener('drop', async (e) => {
      if (dragging) {
        e.preventDefault();
        if (dragging.parentElement === lane[which].slots) {
          lane[which].slots.insertBefore(dragging, lane[which].add);
          renumber();
        }
        return;
      }
      if (!e.dataTransfer?.files?.length) return;
      e.preventDefault();
      lane[which].el.removeAttribute('data-dropping');
      selectLane(which);
      pickingFor = which;
      for (const f of [...e.dataTransfer.files]) await addReference(f);
    });
  }

  input.addEventListener('change', async () => {
    const files = [...(input.files ?? [])];
    input.value = '';                     // so the same file can be re-picked
    for (const file of files) await addReference(file);
  });

  // Paste into the selected lane, which is what lane selection is FOR in the
  // node. Bound to the panel rather than the document so a Ctrl+V in the brief
  // box stays a text paste.
  wrap.addEventListener('paste', async (e) => {
    const files = [...(e.clipboardData?.files ?? [])];
    if (!files.length) return;
    e.preventDefault();
    pickingFor = selectedLane;
    for (const f of files) await addReference(f);
  });

  removeBtn?.addEventListener('click', () => {
    if (!selected) return;
    releasePreviews(selected);
    selected.remove();
    select(null);
    renumber();
  });

  clearBtn?.addEventListener('click', () => {
    const all = tiles();
    if (!all.length) {
      toast('Nothing to clear.');
      return;
    }
    for (const t of all) {
      releasePreviews(t);
      t.remove();
    }
    select(null);
    renumber();
  });

  // "press Delete/Backspace while a tile is selected". Ignored while the focus
  // is in a text field, or this would eat a backspace in Traits to keep.
  wrap.addEventListener('keydown', (e) => {
    if (e.key !== 'Delete' && e.key !== 'Backspace') return;
    if (!selected) return;
    const t = e.target?.tagName;
    if (t === 'INPUT' || t === 'TEXTAREA' || t === 'SELECT') return;
    e.preventDefault();
    releasePreviews(selected);
    selected.remove();
    select(null);
    renumber();
  });

  modeSel?.addEventListener('change', applyMode);

  // The help button's address comes off the status poll and points at this
  // box, never off the tailnet. Shown only when the doc is really present, so
  // a checkout that has not run fetch-h3-refs is simply missing a button
  // rather than offering a link into a 404.
  // Where to get a ComfyUI workflow for this prompt, when the registry names
  // one (config/models.yaml, comfyui_workflow). Off the tailnet on purpose,
  // by the owner's call: the workflow is someone else's to hand out.
  const workflowLink = $('[data-bind="workflow_link"]', mount);
  const wf = model?.comfyui_workflow;
  if (workflowLink) {
    const ok = wf && /^https:\/\//.test(String(wf.url ?? ''));
    workflowLink.hidden = !ok;
    if (ok) {
      workflowLink.href = wf.url;
      workflowLink.textContent = wf.label || 'Workflow';
      workflowLink.title = wf.title || wf.url;
    }
  }

  const help = $('[data-bind="help"]', mount);
  if (help) {
    if (REFERENCE_DIRECTOR_DOC) {
      help.href = REFERENCE_DIRECTOR_DOC;
      help.hidden = false;
    } else {
      help.removeAttribute('href');
      help.hidden = true;
    }
  }

  // A fresh panel, or this model's own tiles back from builderStash. Another
  // model's never arrive here — a reference list built for one model means
  // nothing to the next — but leaving h3 and coming back used to empty it as
  // well, which was the wrong half (11 Sep 2026).
  for (const t of tiles()) {
    releasePreviews(t);
    t.remove();
  }
  for (const saved of restore ?? []) restoreReference(saved);
  select(null);
  selectLane('visual');
  applyMode();

  /** A tile for a file, placed in its lane and wired, with no analysis.
   *  Shared by a fresh add and by a restore, so the two cannot drift. */
  function buildTile(file, kind, which) {
    const tile = tpl.content.firstElementChild.cloneNode(true);
    // Kept so the tile can be rebuilt after a model switch. On the element,
    // not the dataset, for the reason _encoded gives in addReference.
    tile._file = file;
    // Which picture this is to the Cast list, kept across a model switch (restore copies the dataset over it).
    tile.dataset.castId = Math.random().toString(36).slice(2, 10);
    tile.dataset.kind = kind ?? 'image';
    tile.dataset.filename = file.name;
    // An audio clip's only job is `voice`; the list's first role, `subject`,
    // means nothing on a sound file.
    const roles = model.reference_roles ?? [];
    tile.dataset.role = kind === 'audio' && roles.includes('voice') ? 'voice' : roles[0] ?? '';
    if (kind === 'video') tile.dataset.stream = 'video';
    if ((kind ?? 'image') === 'image') {
      tile.dataset.who = String(nextFreeCharacter());
      tile.dataset.kinds = 'character';
      tile.dataset.kindsGuess = '1';
      syncLabel(tile);
    }

    const previewFor = { image: 'preview', video: 'preview_video', audio: 'preview_wave' };
    const preview = $(`[data-bind="${previewFor[kind ?? 'image']}"]`, tile);
    if (preview) {
      if (preview.tagName === 'IMG' || preview.tagName === 'VIDEO') {
        preview.src = URL.createObjectURL(file);
        if (preview.tagName === 'IMG') preview.alt = file.name;
      }
      preview.hidden = false;
    }

    const nameEl = $('[data-bind="name"]', tile);
    if (nameEl) nameEl.textContent = file.name;

    // The V / A / V+A buttons the node puts in a video tile's corner. Built
    // from the server's stream modes so the labels and the keys cannot drift.
    const streams = $('[data-bind="streams"]', tile);
    if (kind === 'video' && streams) {
      streams.hidden = false;
      const short = { video: 'V', audio: 'A', both: 'V+A' };
      for (const m of REFERENCE_STREAM_MODES) {
        const b = document.createElement('button');
        b.type = 'button';
        b.className = 'mmd-stream';
        b.textContent = short[m.key] ?? m.key;
        b.title = m.label;
        b.dataset.stream = m.key;
        b.setAttribute('aria-pressed', String(m.key === 'video'));
        b.addEventListener('click', (e) => {
          e.stopPropagation();
          if (b.disabled) return;
          tile.dataset.stream = m.key;
          for (const other of $$('.mmd-stream', streams)) {
            other.setAttribute('aria-pressed', String(other === b));
          }
          renumber();
        });
        streams.appendChild(b);
      }
    }

    const readBtn = $('[data-bind="read_btn"]', tile);
    readBtn?.addEventListener('click', (e) => {
      e.stopPropagation();
      toggleReadingCard(tile, readBtn);
    });

    tile.addEventListener('click', () => select(tile));
    wireDrag(tile);

    lane[which].slots.insertBefore(tile, lane[which].add);
    return tile;
  }

  /** One tile back from builderStash, exactly as it was left: role, keep,
   *  drop, crop, stream and the picture the model will be shown. Not
   *  re-described — the traits are already on it, and may be hand-edited. */
  function restoreReference(saved) {
    const kind = saved.data.kind;
    const which = kind === 'audio' ? 'audio' : 'visual';
    if (!lane[which].slots) return;
    const tile = buildTile(saved.file, kind, which);
    delete tile.dataset.kindsGuess; // comes back with the saved data when it still is one
    for (const [k, v] of Object.entries(saved.data)) {
      if (k !== 'selected' && k !== 'dragging' && k !== 'dropbefore') tile.dataset[k] = v;
    }
    const stream = tile.dataset.stream || 'video';
    for (const b of $$('.mmd-stream', tile)) {
      b.setAttribute('aria-pressed', String(b.dataset.stream === stream));
      if (tile.dataset.hasAudio === 'false' && b.dataset.stream !== 'video') b.disabled = true;
    }
    stampMeta(tile);
    syncReadingButton(tile);
    // Left while it was still being described: the answer went to the old
    // tile, which is gone. Say so rather than "Describing…" forever.
    if ((tile.dataset.note ?? '').endsWith('…')) {
      tile.dataset.note = 'The model was switched before this was described. Type the traits yourself, or remove it and add it again.';
    }
    tile._encoded = saved.encoded;
    tile._frames = saved.frames ?? null;
    if (!tile._encoded && kind === 'image') {
      encodeForModel(saved.file).then((e) => { tile._encoded = e; renderCast(); }).catch(() => {});
    }
  }

  async function addReference(file) {
    const limits = TAGGERS?.limits;
    const kind = laneForFile(file, limits);
    if (limits && !kind) {
      toast(`${file.type || 'That file'} is not an accepted reference type`);
      return;
    }
    const which = kind === 'audio' ? 'audio' : 'visual';
    if (which !== pickingFor && limits) {
      // Dropped on the wrong lane. Put it where it belongs rather than
      // refusing it — the node routes by type too.
      pickingFor = which;
    }
    if (limits) {
      const maxMb =
        kind === 'image' ? limits.max_image_mb
        : kind === 'video' ? limits.max_video_mb
        : limits.max_audio_mb;
      // Checked here as well as on the server so a 500MB video is refused
      // before it goes over the tailnet, not after.
      if (maxMb && file.size > maxMb * 1024 * 1024) {
        toast(`${file.name} is over the ${maxMb} MB limit for ${kind}`);
        return;
      }
    }

    const tile = buildTile(file, kind, which);
    renumber();
    select(tile);

    // The picture, for the model to look at — 9 Sep 2026. A tile used to
    // reach the prompt writer as role, keep, drop and length, which describes
    // what a file is FOR in the Director's pipeline and not one thing about
    // what is in it. <Subject 1> with no picture is a placeholder.
    //
    // Stills only. A video or an audio clip cannot be handed to a projector,
    // and those two lanes stay exactly as they were: their traits come from
    // sampled frames and the analyzer, which is the right tool for them.
    // Kept off the dataset for the reason wireFrame gives — this is ~100KB of
    // base64 and the dataset puts it in an HTML attribute.
    if (kind === 'image') tile._encoded = await encodeForModel(file);
    // The Cast list can read them now.
    if (kind === 'image') renderCast();

    // Describe it. The tile is already usable by hand if this fails or is slow.
    tile.dataset.note =
      kind === 'video' ? 'Sampling frames…'
      : kind === 'audio' ? 'Reading the clip…'
      : 'Describing the image…';
    fillEditor(tile);

    try {
      const res = await fetch('/api/references/analyze', {
        method: 'POST',
        headers: { 'content-type': file.type },
        body: file,
      });
      if (!res.ok) {
        const body = await res.json().catch(() => ({}));
        tile.dataset.note = `Could not describe it (${body.message ?? body.error ?? res.status}). Type the traits yourself.`;
        fillEditor(tile);
        return;
      }
      const data = await res.json();

      // A few frames from inside a video (11 Nov 2026), for the model to look
      // at on Generate. Off the dataset for the reason _encoded is.
      if (kind === 'video' && Array.isArray(data.frames)) tile._frames = data.frames;

      // Duration and the stream facts ride on the tile and go up with the
      // generate request — the model can use how long a source clip runs when
      // it is asked to edit or continue one. The crop defaults to the whole
      // clip, which is what the node shows before anyone drags a marker.
      if (data.duration_seconds) {
        tile.dataset.sourceDuration = String(data.duration_seconds);
        tile.dataset.duration = String(data.duration_seconds);
        if (kind !== 'image') {
          tile.dataset.cropStart = '0';
          tile.dataset.cropEnd = String(data.duration_seconds);
        }
        stampMeta(tile);
      }

      // A video with no sound cannot offer the audio modes honestly.
      if (kind === 'video' && data.has_audio === false) {
        tile.dataset.stream = 'video';
        tile.dataset.hasAudio = 'false';
        for (const b of $$('.mmd-stream', tile)) {
          if (b.textContent !== 'V') b.disabled = true;
          b.setAttribute('aria-pressed', String(b.textContent === 'V'));
        }
        tile.dataset.note = 'This clip has no audio track.';
      }

      if (!data.described) {
        tile.dataset.note = data.reason ?? 'Not described. Type the traits yourself.';
        fillEditor(tile);
        renumber();
        return;
      }

      const detected = [...(data.character ?? []), ...(data.general ?? [])]
        .slice(0, REFERENCE_TAG_LIMIT)
        .map((t) => tagForModel(t.tag, model));

      if (!detected.length) {
        tile.dataset.note = 'Nothing detected above the thresholds. Type the traits yourself.';
        fillEditor(tile);
        renumber();
        return;
      }
      const from =
        (data.sampled_at?.length ? `${data.model}, ${data.sampled_at.length} frames` : data.model) +
        // Said here as well as on the image reference cards: the preference
        // asked for the model and the taggers stood in. Two words about why
        // beats a tile that looks exactly like a working one.
        (data.fell_back_from === 'llm' ? ` (the model could not: ${data.fallback_reason})` : '');
      // Never overwrite what the user typed. If they got there first, offer
      // the detection instead of replacing it.
      if (!(tile.dataset.keep ?? '').trim()) {
        tile.dataset.keep = detected.join(', ');
        // Marked as the tagger's, so a labelled picture can leave it out: H3 sees the
        // picture, and tags like "solo" or "pixel art" steered the whole
        // video wrong (1 Oct 2026). Typing in the field clears the mark.
        tile.dataset.keepAuto = '1';
        tile.dataset.note = `Detected by ${from} — edit freely.`;
      } else {
        tile.dataset.note = `Detected: ${detected.join(', ')}`;
      }
      fillEditor(tile);
      renumber();
    } catch (err) {
      tile.dataset.note = `Could not describe it (${err.message}). Type the traits yourself.`;
      fillEditor(tile);
    }
  }
}

/** Object URLs are held until revoked, and a row can carry any of three
 *  preview elements. Missing one leaks the whole file for the session. */
export function releasePreviews(root) {
  // The audio lane's tile has no <audio> element any more — it is a painted
  // band, which holds no object URL — so preview_wave is not listed here. A
  // root that IS a tile has to be considered as well as its descendants, since
  // removing a single tile passes the tile itself.
  const sel = '[data-bind="preview"], [data-bind="preview_video"], [data-bind="preview_audio"]';
  // $$, not $. This read [...$(sel, root)] — and $ is querySelector, which
  // returns one element or null, neither of them iterable — so every call
  // threw before revoking anything. Every caller runs this BEFORE removing the
  // tile, so the h3 Director's Remove, Clear and Delete key all died on it:
  // a user's "after inserting an image, I cannot remove it, the
  // buttons do not work", 11 Sep 2026. Found in a real browser that day.
  const els = [...$$(sel, root), ...(root.matches?.(sel) ? [root] : [])];
  for (const el of els) {
    if (el.src?.startsWith('blob:')) URL.revokeObjectURL(el.src);
  }
}

/** The stream vocabulary and the lane limits, both served by /api/status so
 *  the labels shown and the keys the server honours cannot drift. Filled at
 *  boot; the fallback is the picture-only mode, which is the safe default. */
export let REFERENCE_STREAM_MODES = [{ key: 'video', label: 'Video only' }];
export let REFERENCE_LANE_LIMITS = null;
/** The Director's caps per mode. REFERENCE_LANE_LIMITS is the loosest set and
 *  stays the fallback for a model or a mode this has nothing for. */
export let REFERENCE_MODE_LIMITS = null;
export let REFERENCE_CLIP_SECONDS = null;
/** role -> label class, from server/references.mjs. The tile badges show the
 *  label the prompt will really use, so this must never be a local copy. */
export let REFERENCE_ROLE_LABELS = null;
/** Where this box serves the Director documentation, or null when it has not
 *  been fetched. The panel's help button stays hidden while this is null. */
export let REFERENCE_DIRECTOR_DOC = null;
/** Whether the server has the second-pass instruction loaded. The toggle is
 *  not rendered at all while this is false. */
export let SECOND_PASS_AVAILABLE = false;
/** Whether this box can read a keyframe off the LTX Director's timeline — the
 *  reader's instruction file has to be on disk. The upload is hidden rather
 *  than disabled while this is false: a control that silently does nothing is
 *  worse than one that is not offered. */
export let DIRECTOR_KEYFRAMES = false;
export let REFERENCE_MEDIA = null;

/** Say what may be attached and how many, under the picker. The Director's
 *  limits are worth stating up front — it refuses past them, and finding that
 *  out in ComfyUI is a long way from here.
 *
 *  Per mode since 4 Sep 2026. This used to state REF2VA's numbers whatever was
 *  selected, and REF2VA's are the loosest of the three: it told people nine
 *  images and three videos were fine in T2VA, where the Director accepts no
 *  video at all. Re-runs on every mode change, which is why setupReferences
 *  wires the Mode select to it. */
function describeLanes(mount) {
  const el = $('[data-bind="reference_limits"]', mount);
  if (!el) return;
  const mode = $('[data-bind="mode"]', mount)?.value ?? null;
  const lim = (mode && REFERENCE_MODE_LIMITS?.[mode]) || REFERENCE_LANE_LIMITS;
  const parts = [];
  if (lim) {
    // A mode that takes nothing but stills reads better as a sentence about
    // stills than as a list with two zeroes in it.
    const named = mode ? `In ${mode} the Director accepts` : 'The Director accepts';
    if (!lim.image && !lim.video && !lim.audio) {
      parts.push(`${named} no references — ${mode} is the text-only mode.`);
    } else if (!lim.video && !lim.audio) {
      parts.push(
        `${named} ${lim.image} image${lim.image === 1 ? '' : 's'} and no video or audio.`
      );
    } else {
      parts.push(
        `${named} ${lim.image} images, ${lim.video} videos and ${lim.audio} audio clips, ${lim.total} files in total.`
      );
    }
  }
  if (REFERENCE_CLIP_SECONDS && lim && (lim.video || lim.audio)) {
    parts.push(
      `Clips run ${REFERENCE_CLIP_SECONDS.min}–${REFERENCE_CLIP_SECONDS.max} seconds each.`
    );
  }
  if (REFERENCE_MEDIA && !REFERENCE_MEDIA.available) {
    parts.push(REFERENCE_MEDIA.reason ?? 'ffmpeg is not available, so video is not described automatically.');
  } else if (REFERENCE_MEDIA) {
    parts.push('Video is described by sampling frames; audio is never described automatically.');
  }
  el.textContent = parts.join(' ');
}

/**
 * The segments that belong in a copied prompt.
 *
 * "Copy all" used to join every segment body, which put the model's own
 * Reasoning paragraph — and any N/A placeholders — into text headed for a
 * prompt box. For h3 that is measurable: the DaSiWa Director assembles a
 * base-mode prompt from three official fields, and a copy carrying three bare
 * "N/A" lines plus a paragraph of the model explaining its own choices is not
 * that. Verified against a real generation on 21 Aug.
 *
 * Two exclusions, both read from the registry rather than from any name this
 * file knows: segments the model declares as `meta_segments`, and segments
 * whose body is exactly N/A — which by SKILL.md's own rule means "nothing to
 * say here", so there is nothing to paste.
 *
 * Download is deliberately left alone. It writes label + body and is the
 * archive of what was generated, where the reasoning is the point.
 */
export function promptSegments(segments, model) {
  const meta = new Set(model?.meta_segments ?? []);
  return (segments ?? []).filter(
    (s) => !meta.has(s.label) && !/^n\/a$/i.test((s.body ?? '').trim())
  );
}

/**
 * The segments the output panel shows for a result, given the prompt style.
 *
 * Structured is the result as generated. Simple swaps every prompt segment for
 * one card holding the whole assembled prompt the server sent as
 * `simple_prompt` — the Director node's Simple box sends its text verbatim,
 * so the alignment line and field names have to be in it — and keeps the meta
 * segments below it, since the Reasoning is still worth reading.
 *
 * Falls back to the fields whenever there is no Simple text: a model without
 * `simple_prompt`, a refusal, or a result recorded before this existed. Never
 * a blank panel, and never the fields under a "Simple prompt" label.
 */
export function shownSegments(result, model, style) {
  const segments = result?.segments ?? [];
  if (style !== 'simple' || !model?.simple_prompt || !result?.simple) return segments;
  const meta = new Set(model.meta_segments ?? []);
  return [{ label: 'Simple prompt', body: result.simple }, ...segments.filter((s) => meta.has(s.label))];
}

/** Re-render the result's cards in place, leaving notes and the reading be. */
export function repaintSegments() {
  const mount = $('#output-mount');
  // Not while a new prompt is arriving there.
  if (!mount || !lastResult?.segments?.length || isReplacing()) return;
  const old = $$('.segment', mount);
  const frag = document.createDocumentFragment();
  for (const seg of shownSegments(lastResult, currentModel, promptStyle)) {
    frag.appendChild(segmentEl(currentModel, seg));
  }
  if (old.length) old[0].before(frag);
  else mount.appendChild(frag);
  for (const el of old) el.remove();
}

/**
 * The Structured / Simple toggle in the h3 Director toolbar.
 *
 * Changes what is shown and copied, never what is generated — the server
 * sends both forms with every result, so switching is instant and needs no
 * second generation. Shown only for a model that declares `simple_prompt`.
 */
export function setupPromptStyle(mount, model) {
  const wrap = $('[data-bind="prompt_style"]', mount);
  if (!wrap) return;
  wrap.hidden = !model.simple_prompt;
  if (wrap.hidden) return;
  const buttons = $$('[data-style]', wrap);
  const paint = () => {
    for (const b of buttons) b.setAttribute('aria-pressed', String(b.dataset.style === promptStyle));
  };
  paint();
  for (const b of buttons) {
    b.addEventListener('click', () => {
      setPromptStyle(b.dataset.style === 'simple' ? 'simple' : 'structured');
      try {
        localStorage.setItem(PROMPT_STYLE_KEY, promptStyle);
      } catch {
        // Private window or blocked storage: the switch still works this visit.
      }
      paint();
      if (promptStyle === 'simple' && lastResult?.segments?.length && !lastResult.simple) {
        toast('This result has no Simple version — generate it again to get one.');
      }
      repaintSegments();
    });
  }
}

/**
 * A file, downscaled and encoded for the model, or null.
 *
 * In the browser rather than on the server because the server would have to
 * be handed the full-size original first, which is the round trip this
 * avoids: the bytes go up once, already the size they will be used at.
 *
 * JPEG, and not the original format, for the same reason — a 4MB PNG
 * screenshot base64s to 5.5MB of request body for a picture the projector is
 * about to reduce anyway. The exception is a picture already small enough,
 * which is passed through untouched rather than re-encoded, since re-encoding
 * a small JPEG only loses to it.
 */
// ── What the model saw in each h3 reference picture ──────────────────────
//
// The server reads each picture on its own before writing (server/
// picture-readings.mjs) and sends the readings as `picture_readings`. They
// live on the tile, not the number, so dragging tiles around cannot attach a
// reading to the wrong picture. The eye button on the tile opens one shared
// card over it; nothing shows until asked.

/** h3's picture tiles in the order collectControls sends them, which is the
 *  order the server numbers <Picture N> in. */
export function currentPictureTiles() {
  return $$('#builder-mount [data-bind="reference_list"] .mmd-tile')
    .filter((t) => !t.hidden && (t.dataset.kind || 'image') === 'image');
}

/** A description onto the tiles its labels name ("<Picture 1>, <Picture 3>"). */
export function placeReading(tiles, labels, text) {
  if (!text) return;
  for (const n of String(labels ?? '').match(/\d+/g) ?? []) {
    const tile = tiles[Number(n) - 1];
    if (tile) setTileReading(tile, labels, text);
  }
}

/**
 * Have the model look at the pictures now (POST /api/references/scan).
 * Pictures that already have a description are skipped unless `force`;
 * `pictures` narrows it to those numbers. Descriptions land on the tiles as
 * they arrive. Throws with a readable message on failure.
 */
async function scanPictures({ pictures = null, force = false, onProgress = () => {} } = {}) {
  if (!currentModel) return;
  const tiles = currentPictureTiles();
  onProgress('Waiting…');
  const res = await fetch('/api/references/scan', {
    method: 'POST',
    headers: { 'content-type': 'application/json' },
    body: JSON.stringify({ model: currentModel.key, controls: collectControls(), pictures, force }),
  });
  if (!res.ok) {
    const err = await res.json().catch(() => ({ message: `HTTP ${res.status}` }));
    throw new Error(err.message ?? 'The scan failed.');
  }
  const reader = res.body.getReader();
  const dec = new TextDecoder();
  let buf = '';
  let result = null;
  for (;;) {
    const { done, value } = await reader.read();
    if (done) break;
    buf += dec.decode(value, { stream: true });
    let i;
    while ((i = buf.indexOf('\n\n')) !== -1) {
      const frame = buf.slice(0, i);
      buf = buf.slice(i + 2);
      const ev = /^event: (.+)$/m.exec(frame)?.[1];
      const da = /^data: (.+)$/m.exec(frame)?.[1];
      if (!ev || !da) continue;
      const data = JSON.parse(da);
      if (ev === 'queued') onProgress(`Queued (${data.position})…`);
      else if (ev === 'status') {
        const total = Number(data.total) || 0;
        onProgress(total > 1 ? `Scanning ${(Number(data.done) || 0) + 1} of ${total}…` : 'Scanning…');
      } else if (ev === 'reading') placeReading(tiles, data.labels, data.text);
      else if (ev === 'warning') toast(data.message);
      else if (ev === 'error') throw new Error(data.message ?? 'The scan failed.');
      else if (ev === 'done') result = data;
    }
  }
  return result;
}

function syncReadingButton(tile) {
  const btn = $('[data-bind="read_btn"]', tile);
  if (btn) btn.hidden = !tile.dataset.reading;
}

export function setTileReading(tile, labels, text, { edited = false } = {}) {
  tile.dataset.reading = text;
  tile.dataset.readingLabels = labels;
  if (edited) tile.dataset.readingEdited = '1';
  else delete tile.dataset.readingEdited;
  syncReadingButton(tile);
}

function clearTileReading(tile) {
  if (!tile?.dataset.reading) return;
  delete tile.dataset.reading;
  delete tile.dataset.readingLabels;
  delete tile.dataset.readingEdited;
  syncReadingButton(tile);
  if (readingCard?.tile === tile) closeReadingCard();
}

/** The tiles that share this tile's description: its subject group, as scanned. */
function readingSiblings(tile) {
  const labels = tile.dataset.readingLabels;
  return currentPictureTiles().filter((t) => t === tile || (labels && t.dataset.readingLabels === labels));
}

let readingCard = null; // { el, tile }

export function closeReadingCard() {
  if (!readingCard) return;
  readingCard.el.remove();
  $('[data-bind="read_btn"]', readingCard.tile)?.setAttribute('aria-expanded', 'false');
  readingCard = null;
  document.removeEventListener('pointerdown', onReadingOutside, true);
  document.removeEventListener('keydown', onReadingKey, true);
  window.removeEventListener('scroll', onReadingScroll, true);
  window.removeEventListener('resize', closeReadingCard);
}

function onReadingOutside(e) {
  if (!readingCard) return;
  if (readingCard.el.contains(e.target)) return;
  // The eye button toggles on its own click; closing here first would reopen it.
  if (e.target.closest?.('[data-bind="read_btn"]') && readingCard.tile.contains(e.target)) return;
  closeReadingCard();
}

// A long reading scrolls inside the card; only a page scroll moves the tile.
function onReadingScroll(e) {
  if (readingCard?.el.contains(e.target)) return;
  closeReadingCard();
}

function onReadingKey(e) {
  if (e.key === 'Escape') closeReadingCard();
}

function toggleReadingCard(tile, anchor) {
  if (readingCard?.tile === tile) return closeReadingCard();
  closeReadingCard();
  const text = tile.dataset.reading;
  if (!text) return;

  const el = document.createElement('div');
  el.className = 'mmd-reading-card';
  el.setAttribute('role', 'dialog');
  el.setAttribute('aria-label', 'What the model saw');
  const head = document.createElement('div');
  head.className = 'mmd-reading-head';
  const title = document.createElement('span');
  const setTitle = () => {
    const labels = tile.dataset.readingLabels ?? '';
    title.textContent = (labels.includes(',') ? `What the model saw · ${labels}, read together` : 'What the model saw') +
      (tile.dataset.readingEdited ? ' · edited' : '');
  };
  setTitle();
  const close = document.createElement('button');
  close.type = 'button';
  close.className = 'mmd-reading-close';
  close.setAttribute('aria-label', 'Close');
  close.textContent = '×';
  close.addEventListener('click', closeReadingCard);
  head.append(title, close);
  const body = document.createElement('p');
  body.className = 'mmd-reading-text';
  body.textContent = text;

  // Rescan this picture (its whole group, if it has one), or fix the words.
  const foot = document.createElement('div');
  foot.className = 'mmd-reading-foot';
  const button = (label, onClick) => {
    const b = document.createElement('button');
    b.type = 'button';
    b.className = 'mmd-btn';
    b.textContent = label;
    b.addEventListener('click', onClick);
    return b;
  };
  const rescan = button('Rescan', async () => {
    const n = currentPictureTiles().indexOf(tile) + 1;
    if (!n) return;
    rescan.disabled = edit.disabled = true;
    try {
      await scanPictures({ pictures: [n], force: true, onProgress: (t) => { rescan.textContent = t; } });
    } catch (err) {
      toast(err.message);
    } finally {
      rescan.textContent = 'Rescan';
      rescan.disabled = edit.disabled = false;
      if (readingCard?.tile === tile) {
        body.textContent = tile.dataset.reading ?? '';
        setTitle();
      }
    }
  });
  const edit = button('Edit', () => {
    const box = document.createElement('textarea');
    box.className = 'mmd-reading-edit';
    box.value = tile.dataset.reading ?? '';
    box.rows = 7;
    const save = button('Save', () => {
      const next = box.value.trim();
      for (const t of readingSiblings(tile)) {
        if (next) setTileReading(t, tile.dataset.readingLabels ?? '', next, { edited: true });
        else clearTileReading(t);
      }
      if (!next) return closeReadingCard();
      body.textContent = next;
      setTitle();
      box.replaceWith(body);
      editFoot.replaceWith(foot);
    });
    const cancel = button('Cancel', () => {
      box.replaceWith(body);
      editFoot.replaceWith(foot);
    });
    const editFoot = document.createElement('div');
    editFoot.className = 'mmd-reading-foot';
    editFoot.append(cancel, save);
    body.replaceWith(box);
    foot.replaceWith(editFoot);
    box.focus();
  });
  foot.append(rescan, edit);
  el.append(head, body, foot);
  document.body.appendChild(el);

  // Over the tile, kept inside the window.
  const r = tile.getBoundingClientRect();
  const w = el.offsetWidth;
  const h = el.offsetHeight;
  const left = Math.max(8, Math.min(r.left, window.innerWidth - w - 8));
  const top = Math.max(8, Math.min(r.top, window.innerHeight - h - 8));
  el.style.left = `${left}px`;
  el.style.top = `${top}px`;

  readingCard = { el, tile };
  document.addEventListener('pointerdown', onReadingOutside, true);
  document.addEventListener('keydown', onReadingKey, true);
  window.addEventListener('scroll', onReadingScroll, true);
  window.addEventListener('resize', closeReadingCard);
  close.focus({ preventScroll: true });
  anchor?.setAttribute('aria-expanded', 'true');
}

export async function encodeForModel(file) {
  try {
    const bitmap = await createImageBitmap(file);
    const scale = Math.min(1, REFERENCE_SEND_PX / Math.max(bitmap.width, bitmap.height));
    const w = Math.max(1, Math.round(bitmap.width * scale));
    const h = Math.max(1, Math.round(bitmap.height * scale));
    const canvas = document.createElement('canvas');
    canvas.width = w;
    canvas.height = h;
    const ctx = canvas.getContext('2d');
    ctx.drawImage(bitmap, 0, 0, w, h);
    bitmap.close?.();
    // 0.85 rather than 0.92: the difference is invisible at this size and
    // roughly halves the body.
    return canvas.toDataURL('image/jpeg', 0.85);
  } catch (err) {
    // Never fatal. A reference whose picture could not be encoded still
    // travels on its role, its note and whatever was picked off it — which
    // is exactly the state every reference was in before today.
    console.warn(`[image-references] could not encode ${file?.name} for the model: ${err.message}`);
    return null;
  }
}

/**
 * The read-back panel: open it, stream into it, close it.
 *
 * One panel shared by every card, because two references analysed side by
 * side is two long prose blocks competing for the same column and neither
 * readable. The text lives on the reference (`ref.analysis`), so switching
 * cards and coming back shows what that card actually got rather than
 * re-spending a generation on it.
 *
 * **A read-back is a confirmation of the instructions it ran under.** Role,
 * fidelity and note go into the question, so when any of the three changes
 * afterwards the answer on screen is describing a reference that no longer
 * exists. That is not a small staleness — it is the model saying it will
 * ignore the pose under a card that has since been switched to Pose. So the
 * panel says so, loudly, rather than quietly showing prose that reads fine.
 */
/**
 * Which reference surface the builder is showing: 'analysis' or 'tags'.
 *
 * A front-end mode, stored per account so it is where you left it. NOT the
 * same setting as the account panel's "who reads a reference" — that one
 * decides who produces the tags at upload, this one decides what you look at.
 * They are independent because the taggers are free: their list is still on
 * the card in analysis mode, one click away, already fetched.
 */
let imgrefMode = 'analysis';

export const REFANALYSIS = {
  panel: () => document.getElementById('refanalysis-panel'),
  output: () => document.getElementById('output-panel'),
  body: () => document.getElementById('refanalysis-body'),
  open: null,   // the ref currently on screen
  abort: null,  // the in-flight read, if any
};

/** What the read-back was generated under, as a comparable string. */
export function refAnalysisKey(ref) {
  return `${ref.role}\u0000${ref.fidelity}\u0000${ref.note ?? ''}`;
}

/**
 * Model prose into nodes. Bold runs and list bullets, nothing else.
 *
 * Built as text nodes rather than assigned as innerHTML. This file has had
 * three innerHTML incidents already — the note on the session list says so —
 * and this is the one place in the app where a MODEL's free text is put on
 * screen with any formatting at all.
 */
function renderReadback(host, text) {
  host.replaceChildren();
  for (const block of String(text).split(/\n{2,}/)) {
    const trimmed = block.trim();
    if (!trimmed) continue;
    for (const rawLine of trimmed.split('\n')) {
      const line = rawLine.trim();
      if (!line) continue;
      const bullet = /^[-*•]\s+/.test(line);
      const el = document.createElement(bullet ? 'li' : 'p');
      // `**bold**` becomes <strong>; the delimiters go. Odd trailing runs
      // stay literal, which is what a model mid-sentence would have meant.
      const parts = (bullet ? line.replace(/^[-*•]\s+/, '') : line).split(/\*\*/);
      parts.forEach((part, i) => {
        if (!part) return;
        if (i % 2 === 1) {
          const b = document.createElement('strong');
          b.textContent = part;
          el.appendChild(b);
        } else {
          el.appendChild(document.createTextNode(part));
        }
      });
      host.appendChild(el);
    }
  }
}

/** Draw whatever state the open reference is in. */
export function paintReadback() {
  const ref = REFANALYSIS.open;
  const panel = REFANALYSIS.panel();
  if (!panel) return;
  if (!ref) {
    panel.hidden = true;
    if (REFANALYSIS.output()) REFANALYSIS.output().hidden = false;
    return;
  }
  panel.hidden = false;
  // The Output panel gives up the slot rather than being pushed down it.
  if (REFANALYSIS.output()) REFANALYSIS.output().hidden = true;

  const thumb = document.getElementById('refanalysis-thumb');
  if (thumb) thumb.src = ref.previewUrl;

  const roles = REGISTRY?.defaults?.image_reference_roles ?? {};
  const fidelities = REGISTRY?.defaults?.reference_fidelity ?? {};
  const what = document.getElementById('refanalysis-what');
  if (what) {
    what.textContent =
      `${roles[ref.role]?.label ?? ref.role} reference · ${fidelities[ref.fidelity]?.label ?? ref.fidelity}`;
  }
  const note = document.getElementById('refanalysis-note');
  if (note) {
    note.textContent = ref.note
      ? `You asked for: ${ref.note}`
      : 'You have not said what to take from it, so this is the role’s own reading.';
  }

  const again = document.getElementById('btn-refanalysis-again');
  if (again) again.hidden = !ref.analysis || Boolean(REFANALYSIS.abort);

  // Stale, and specific about it. "Something changed" would send someone
  // hunting; naming the three fields does not.
  const stale = document.getElementById('refanalysis-stale');
  if (stale) {
    const changed = ref.analysis && ref.analysis.key !== refAnalysisKey(ref);
    stale.hidden = !changed;
    if (changed) {
      stale.textContent =
        'This was written for a different set of instructions — the role, how closely to follow it, or what to take from it has changed since. Analyze again, or read it knowing that.';
    }
  }
}

/** Run the read-back for one reference, streaming into the panel. */
export async function analyzeReference(ref) {
  REFANALYSIS.abort?.abort();
  REFANALYSIS.open = ref;
  paintReadback();

  const host = REFANALYSIS.body();
  if (!host) return;
  host.replaceChildren();
  const waiting = document.createElement('p');
  waiting.className = 'refanalysis-waiting';
  waiting.textContent = 'Looking at the picture…';
  host.appendChild(waiting);

  const abort = new AbortController();
  REFANALYSIS.abort = abort;

  const params = new URLSearchParams({
    role: ref.role,
    fidelity: ref.fidelity,
    ...(ref.note ? { note: ref.note } : {}),
  });
  // The instructions this answer will be a confirmation OF, captured before
  // the request rather than after it — the person can keep typing while it
  // streams, and what it confirms is what it was asked under.
  const key = refAnalysisKey(ref);

  let text = '';
  try {
    const res = await fetch(`/api/references/readback?${params}`, {
      method: 'POST',
      headers: { 'content-type': ref.file.type },
      body: ref.file,
      signal: abort.signal,
    });
    if (!res.ok) {
      const body = await res.json().catch(() => ({}));
      waiting.classList.remove('refanalysis-waiting');
      waiting.textContent = `Could not read it — ${body.message ?? body.error ?? res.status}`;
      return;
    }

    // The same SSE shape everything else on this page streams, read inline
    // rather than through the shared reader: this one writes into a panel
    // instead of into segments, and has no queue position of its own to show
    // beyond the one event below.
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
          waiting.textContent = `Waiting for the card — ${payload.position} ahead…`;
        } else if (event === 'token') {
          text += payload.text ?? '';
          renderReadback(host, text);
        } else if (event === 'error') {
          renderReadback(host, text);
          const err = document.createElement('p');
          err.className = 'refanalysis-waiting';
          err.textContent = `Stopped — ${payload.message ?? payload.error}`;
          host.appendChild(err);
        }
      }
    }

    if (text.trim()) {
      ref.analysis = { text, key, at: Date.now() };
    } else if (host.contains(waiting)) {
      waiting.textContent = 'The model returned nothing. Try again, or pick a different one.';
    }
  } catch (err) {
    if (abort.signal.aborted) return;
    host.replaceChildren();
    const failed = document.createElement('p');
    failed.className = 'refanalysis-waiting';
    failed.textContent = `Could not read it — ${err.message}`;
    host.appendChild(failed);
  } finally {
    if (REFANALYSIS.abort === abort) REFANALYSIS.abort = null;
    paintReadback();
  }
}

/** Show what a reference was already told, without spending a generation. */
export function showReadback(ref) {
  REFANALYSIS.abort?.abort();
  REFANALYSIS.abort = null;
  REFANALYSIS.open = ref;
  paintReadback();
  const host = REFANALYSIS.body();
  if (host && ref.analysis) renderReadback(host, ref.analysis.text);
}

/**
 * Apply the mode to the reference block, and remember it.
 *
 * The class does the work — see the two rules in styles.css. Nothing is
 * destroyed or refetched: a card in analysis mode still holds its chips and
 * its picks, so switching is instant and reversible, which is the property
 * that lets this be a toggle rather than a decision.
 */
function paintImgrefMode(mount) {
  const block = $('.imgref', mount);
  if (block) {
    block.classList.toggle('mode-analysis', imgrefMode === 'analysis');
    block.classList.toggle('mode-tags', imgrefMode === 'tags');
  }
  for (const btn of $$('[data-bind="imgref_mode"] button', mount)) {
    btn.setAttribute('aria-pressed', btn.dataset.mode === imgrefMode ? 'true' : 'false');
  }
  // Leaving analysis mode takes the panel with it. A read-back on screen
  // under a card showing chips is the two modes contradicting each other.
  if (imgrefMode !== 'analysis') closeReadback();
}

export function wireImgrefMode(mount) {
  const seg = $('[data-bind="imgref_mode"]', mount);
  if (!seg) return;
  imgrefMode = ['analysis', 'tags'].includes(PREFS?.reference_mode)
    ? PREFS.reference_mode
    : 'analysis';
  seg.addEventListener('click', async (ev) => {
    const btn = ev.target.closest('button[data-mode]');
    if (!btn || btn.dataset.mode === imgrefMode) return;
    imgrefMode = btn.dataset.mode;
    paintImgrefMode(mount);
    // Optimistic, like the segment toggles: PREFS is what the builder reads,
    // and a round trip between clicking and switching would read as a stuck
    // control. A failed save costs the stickiness, not the mode.
    replacePrefs({ ...(PREFS ?? {}), reference_mode: imgrefMode });
    try {
      await rawFetch('/api/account', {
        method: 'POST',
        headers: { 'content-type': 'application/json' },
        body: JSON.stringify({ preferences: { reference_mode: imgrefMode } }),
      });
    } catch {
      // Deliberately quiet. The mode is applied either way and saying so
      // would be a toast about a preference nobody asked to persist.
    }
  });
  paintImgrefMode(mount);
}

export function closeReadback() {
  REFANALYSIS.abort?.abort();
  REFANALYSIS.abort = null;
  REFANALYSIS.open = null;
  paintReadback();
}

// Another file cannot assign to a variable it imports, so those that need to call these.
export function setReferenceStreamModes(value) { return (REFERENCE_STREAM_MODES = value); }
export function setReferenceLaneLimits(value) { return (REFERENCE_LANE_LIMITS = value); }
export function setReferenceModeLimits(value) { return (REFERENCE_MODE_LIMITS = value); }
export function setReferenceClipSeconds(value) { return (REFERENCE_CLIP_SECONDS = value); }
export function setReferenceRoleLabels(value) { return (REFERENCE_ROLE_LABELS = value); }
export function setSecondPassAvailable(value) { return (SECOND_PASS_AVAILABLE = value); }
export function setDirectorKeyframes(value) { return (DIRECTOR_KEYFRAMES = value); }
export function setReferenceDirectorDoc(value) { return (REFERENCE_DIRECTOR_DOC = value); }
export function setReferenceMedia(value) { return (REFERENCE_MEDIA = value); }
