// Tags in the builder, and reference images on the image models.
// Which tags are about the character and which are about the photograph. The
// server strips the second kind out of the prompt off this same list — see
// server/imagerefs.mjs and characterCanon — so what is greyed here is exactly
// what does not travel, and a chip cannot be greyed for one reason and dropped
// for another.
import {
  CLASS_REASON, isAppearanceTag, isGarment, isProp, isRoleTag, ROLE_CARRIES_CHARACTER, tagClass,
  tagFacet,
} from '../appearance.js';
import { tagForModel, TAGGERS } from './analysis.js';
import { $, fillSelect, openPicture, REGISTRY, toast } from './core.js';
import { paintRoleHint } from './library.js';
import {
  analyzeReference, closeReadback, encodeForModel, paintReadback, REFANALYSIS, refAnalysisKey,
  showReadback, wireImgrefMode,
} from './references.js';

// ── tag builder (booru / hybrid templates) ───────────────────
//
// Tags are held per model. Switching models clears them along with the
// output, because a tag list built for Illustrious is in the wrong syntax
// for Pony anyway — the variant differs (underscore vs space).
export let selectedTags = [];      // [{ tag, category_name, weight }]
export let activeTagIndex = -1;

export function renderTagPills(mount, model) {
  const host = $('[data-bind="tag_pills"]', mount);
  if (!host) return;
  host.innerHTML = '';

  selectedTags.forEach((t, i) => {
    const pill = document.createElement('span');
    pill.className = `pill ${t.category_name}${i === activeTagIndex ? ' active' : ''}`;
    pill.title = 'Click to select for weighting · × to remove';

    const label = document.createElement('span');
    label.textContent = t.weight === 1 ? t.tag : `(${t.tag}:${t.weight.toFixed(2)})`;
    label.addEventListener('click', () => {
      activeTagIndex = i;
      renderTagPills(mount, model);
      const w = $('[data-bind="weight"]', mount);
      if (w) {
        w.value = String(t.weight);
        w.dispatchEvent(new Event('input'));
      }
    });

    const del = document.createElement('button');
    del.type = 'button';
    del.className = 'pill-remove';
    del.textContent = '×';
    del.setAttribute('aria-label', `Remove ${t.tag}`);
    del.addEventListener('click', (e) => {
      e.stopPropagation();
      selectedTags.splice(i, 1);
      if (activeTagIndex >= selectedTags.length) activeTagIndex = selectedTags.length - 1;
      renderTagPills(mount, model);
    });

    pill.append(label, del);
    host.appendChild(pill);
  });

  // The header carries the count and Clear all, and only exists when there is
  // something to clear — an always-visible Clear all on an empty list is a
  // button that does nothing.
  const head = $('[data-bind="pills_head"]', mount);
  const count = $('[data-bind="pills_count"]', mount);
  if (head) head.hidden = selectedTags.length === 0;
  if (count) {
    count.textContent = `${selectedTags.length} tag${selectedTags.length === 1 ? '' : 's'}`;
  }
}

// Set by showTraits so clearing the pills can grey the chips back in. The
// chips' added state is derived from selectedTags, so it has to be redrawn
// whenever that changes from outside the trait block.
let refreshTraitChips = () => {};

// The same, for each reference image's detected tags — one redraw PER
// reference, keyed by its id, because there can be several on screen at once
// and a single shared handle would leave every card but the last painting
// stale "added" states. Cleared wholesale on model switch.
const imgrefRedraws = new Map();

// "Applies to" offers the characters named on OTHER cards, so naming one has
// to repaint every card's list rather than only its own. Keyed by reference id
// alongside the chip redraws, and cleared with them on model switch.
const imgrefAppliesRepaint = new Map();
function paintAppliesEverywhere() {
  for (const paint of imgrefAppliesRepaint.values()) paint();
}

function clearTags(mount, model) {
  selectedTags = [];
  activeTagIndex = -1;
  renderTagPills(mount, model);
  refreshTraitChips();
  for (const redraw of imgrefRedraws.values()) redraw();
}

// ── a reference image, on the image models ───────────────────
//
// "Make me something like this" is the commonest thing anyone does with a
// picture, and until 26 Aug 2026 it took two tabs: analyse in Tab 3, press
// Use in Prompt Builder, come back. Tab 3 is still the right place to *study*
// an image — ratings, confidences, per-category copy — and it keeps that job.
// This is the same tagger reached from where the prompt is being written.
//
// **The picture never leaves this machine and never reaches the LLM.** WD v3
// runs on the CPU here and only its tags travel, which is the same contract
// H3's references have had since they were built, and the reason this needs
// no vision model and no VRAM.
//
// Two things it does that Tab 3's hand-off does not:
//
//   - the detected tags are VISIBLE and individually clickable, rather than
//     being pushed into the pills wholesale. A tagger reading `1girl, solo,
//     long_hair, indoors, cup` for a reference is right about all five and
//     you probably wanted two.
//   - a detected CHARACTER opens the traits panel. That is the Frieren case
//     the owner asked for: the tagger says `frieren`, and what appears is not
//     just the word but what she actually looks like, from danbooru. Both
//     halves already existed and had never been connected — see showTraits.
//
// Present only where the template carries the block, which is the three image
// templates. That is the same switch reference_upload uses in video-h3.html,
// and it means no model is named here to decide it.
// Every reference currently attached, in upload order. Read by
// collectControls and swapped on model switch: a reference list built for one
// model means nothing to the next, but comes back with its own model
// (builderStash in builder.js), as H3's tiles do.
export let imageReferences = [];

/** Freed on removal and on model switch. An object URL held after its <img>
 *  is gone keeps the whole file in memory, and these are photographs. */
function releaseImageReference(ref) {
  if (ref?.previewUrl) URL.revokeObjectURL(ref.previewUrl);
}

/**
 * How Tab 3 hands a configured reference to Tab 1.
 *
 * Set by setupImageReference and reset to a refusal when the current template
 * has no reference list — the video templates carry H3's own uploader, which
 * is a different contract this must not pretend to satisfy. Returns false
 * rather than throwing so the caller can leave the user where they are.
 */
export let adoptImageReference = () => false;

/** `restore`: this model's own cards, from builderStash. */
export function setupImageReference(mount, model, restore = []) {
  const host = $('[data-bind="image_reference"]', mount);
  const input = $('[data-bind="imgref_upload"]', mount);
  const list = $('[data-bind="imgref_list"]', mount);
  const tpl = $('template[data-bind="imgref_row"]', mount);
  const status = $('[data-bind="imgref_status"]', mount);
  // A template with no reference list must not silently accept one from Tab 3
  // and drop it. Reset before the early return, so switching from an image
  // model to a video one takes the handle with it.
  adoptImageReference = () => false;
  // Before the early return, for the same reason the handle above is: a video
  // model has no reference cards, so this is exactly the switch that would
  // leave a read-back of an image model's picture on screen with no card
  // under it. Same rule the output panels follow.
  closeReadback();
  // And the list itself, for the same reason. This sat after the early return
  // until 11 Sep 2026, so anima -> h3 kept anima's pictures in memory, and
  // collectControls sends image_references whenever the list is non-empty:
  // one model's references rode along with another model's generation.
  for (const ref of imageReferences) releaseImageReference(ref);
  imageReferences = [];
  if (!host || !input || !list || !tpl) return;

  list.replaceChildren();

  // From the server rather than the template, so the picker and the validator
  // cannot disagree about what may be attached.
  // Read on the click: the first builder after a page load is drawn before the
  // server has said what it takes.
  input.addEventListener('click', () => {
    const types = TAGGERS?.limits?.allowed_image_types;
    if (types?.length) input.accept = types.join(',');
  });

  const roles = REGISTRY.defaults?.image_reference_roles ?? {};
  const fidelities = REGISTRY.defaults?.reference_fidelity ?? {};
  const maxRefs = REGISTRY.defaults?.max_image_references ?? 6;

  // ── the two selectors, before there is anything to select them for ──
  //
  // Reported 27 Aug 2026: "you can't select 'this picture is for' and 'how
  // closely to follow it' till image is uploaded". True, and it had the
  // ordering backwards — a person knows what they want a picture FOR before
  // they go and find it, and the role is the setting that decides whether the
  // tagger's output is even worth reading.
  //
  // So the pair lives beside the file input too, and sets what the next
  // upload arrives as. Every card keeps its own pair; this one does not
  // reach back and change a card that already exists, because that would
  // silently rewrite a decision already made about a different picture.
  const defaultRoleSel = $('[data-bind="imgref_default_role"]', mount);
  const defaultFidelitySel = $('[data-bind="imgref_default_fidelity"]', mount);
  let nextRole = REGISTRY.defaults?.default_image_reference_role ?? Object.keys(roles)[0];
  let nextFidelity = REGISTRY.defaults?.default_reference_fidelity ?? Object.keys(fidelities)[0];
  if (defaultRoleSel) {
    fillSelect(defaultRoleSel, Object.keys(roles), nextRole, (k) => roles[k]?.label ?? k);
    // The role's ⓘ beside this label too (26 Sep 2026): this is where the
    // choice is made, before any card exists to carry it.
    const labelText = defaultRoleSel.closest('label')?.querySelector('span');
    const paintDefaultInfo = () => {
      labelText?.querySelector('.role-info')?.remove();
      const info = roles[defaultRoleSel.value]?.info;
      if (!labelText || !info) return;
      const more = document.createElement('details');
      more.className = 'role-info';
      const tip = document.createElement('summary');
      tip.textContent = 'ⓘ';
      tip.title = 'What is this one for?';
      const body = document.createElement('div');
      body.className = 'role-info-body';
      body.textContent = info;
      more.append(tip, body);
      labelText.append(' ', more);
    };
    paintDefaultInfo();
    defaultRoleSel.addEventListener('change', () => { nextRole = defaultRoleSel.value; paintDefaultInfo(); });
  }
  if (defaultFidelitySel) {
    fillSelect(defaultFidelitySel, Object.keys(fidelities), nextFidelity, (k) => fidelities[k]?.label ?? k);
    defaultFidelitySel.addEventListener('change', () => { nextFidelity = defaultFidelitySel.value; });
  }
  wireImgrefMode(mount);

  const paintStatus = () => {
    if (!status) return;
    if (!imageReferences.length) {
      // This said "the pictures are never sent to the model" until 8 Sep
      // 2026, and it was the accurate description of a feature that did not
      // do what it was for. It is now false in the good way — but it stays
      // true that nothing leaves this box, and that is the half people
      // actually care about, so that is the half this line keeps.
      status.textContent =
        'Read on this machine, and shown to the model that writes your prompt. Nothing leaves this box.';
      status.classList.remove('over-limit');
      return;
    }
    const over = imageReferences.length > maxRefs;
    status.textContent = over
      ? `${imageReferences.length} references, and ${maxRefs} is the ceiling — past that they start contradicting each other.`
      : `${imageReferences.length} of ${maxRefs}. The pictures never leave this machine.`;
    status.classList.toggle('over-limit', over);
  };
  paintStatus();

  input.addEventListener('change', async () => {
    const files = [...(input.files ?? [])];
    input.value = '';                     // so the same file can be re-picked
    for (const file of files) await addImageReference(file);
  });

  // Tab 3's hand-off. Fire and forget: the card appears immediately and fills
  // itself in, which is the same thing the file picker does, and the caller
  // wants to switch tabs now rather than wait on a tagger pass.
  adoptImageReference = ({ file, role, fidelity, analysis }) => {
    if (!file) return false;
    addImageReference(file, { role, fidelity, analysis });
    return true;
  };

  /**
   * @param opts.role      preselected, from Tab 3's hand-off
   * @param opts.fidelity  likewise
   * @param opts.analysis  an /api/analyze result for this exact file, so a
   *                       picture already read in Tab 3 is not read twice —
   *                       ~2.5s on the EVA02 weights, which reads as the
   *                       button having done nothing.
   */
  async function addImageReference(file, opts = {}) {
    const limits = TAGGERS?.limits;
    const maxMb = limits?.max_image_mb;
    // Refused here as well as on the server, so an oversized file is stopped
    // before it goes over the tailnet rather than after.
    if (maxMb && file.size > maxMb * 1024 * 1024) {
      toast(`${file.name} is ${(file.size / 1048576).toFixed(1)} MB. The limit is ${maxMb} MB.`);
      return;
    }
    if (limits?.allowed_image_types?.length && !limits.allowed_image_types.includes(file.type)) {
      toast(`${file.type || 'That file'} is not an accepted image type`);
      return;
    }

    const saved = opts.saved ?? null;
    const ref = {
      id: `ref_${Math.random().toString(36).slice(2, 10)}`,
      file,
      previewUrl: URL.createObjectURL(file),
      // Tab 3's hand-off names both explicitly and wins; otherwise the pair
      // beside the file input decides, which is what it is for.
      role: roles[opts.role] ? opts.role : nextRole,
      fidelity: fidelities[opts.fidelity] ? opts.fidelity : nextFidelity,
      note: saved?.note ?? '',
      tags: [],          // [{ raw, tag, confidence, category_name }]
      data: null,        // what the tagger answered, so coming back does not ask again
      character: null,   // the raw danbooru tag, when one was recognised
      // The tags the person actually clicked, by raw danbooru spelling.
      //
      // Empty on purpose, and it stays empty until somebody picks something.
      // Until 8 Sep 2026 the whole of `tags` went up with every generation
      // and the server filtered it by role — which made a reference exactly
      // as good as a class filter over Danbooru vocabulary, and is the thing
      // the owner objected to: "the whole point was that the llm sees the
      // reference image, not the tagger auto inject". The picture goes to the
      // model now; these are an optional hint on top of it.
      picked: new Set(saved?.picked),
      // The read-back, once Analyze has been pressed. Held on the reference
      // rather than in the panel because the panel is one shared surface and
      // this must survive looking at another card and coming back.
      analysis: saved?.analysis ?? null,    // { text, role, fidelity, note, model, at }
    };
    imageReferences.push(ref);

    const row = tpl.content.firstElementChild.cloneNode(true);
    row.dataset.refId = ref.id;
    list.appendChild(row);
    paintStatus();

    const preview = $('[data-bind="imgref_preview"]', row);
    if (preview) {
      preview.src = ref.previewUrl;
      preview.alt = file.name;
      preview.title = 'See the picture';
      preview.addEventListener('click', () => openPicture(preview.src, file.name));
    }

    const roleSel = $('[data-bind="imgref_role"]', row);
    const fidelitySel = $('[data-bind="imgref_fidelity"]', row);
    const hint = $('[data-bind="imgref_role_hint"]', row);
    const noteInput = $('[data-bind="imgref_note"]', row);
    const title = $('[data-bind="imgref_title"]', row);
    const chips = $('[data-bind="imgref_chips"]', row);
    const addAll = $('[data-bind="imgref_add_all"]', row);
    const analyzeBtn = $('[data-bind="imgref_analyze"]', row);
    const remove = $('[data-bind="imgref_remove"]', row);

    // Wired first, before anything below that can throw. Reported 11 Sep
    // 2026 by a user: an inserted image that could not be removed,
    // "the buttons do not work", fixed only by a refresh. This was wired
    // after paintRole() ran, so any throw in the card's setup left a picture
    // with no way out. Removing must never depend on the rest working.
    remove?.addEventListener('click', () => {
      // Take the panel down with the card. A read-back of a picture that is
      // no longer attached is the stalest thing this screen could show.
      if (REFANALYSIS.open === ref) closeReadback();
      releaseImageReference(ref);
      imageReferences = imageReferences.filter((r) => r !== ref);
      imgrefRedraws.delete(ref.id);
      imgrefAppliesRepaint.delete(ref.id);
      row.remove();
      paintStatus();
      // Removing a character changes what every other card may bind to, and
      // may take the "applies to" field away entirely by dropping the count
      // back to one.
      paintAppliesEverywhere();
    });

    // Both selectors are built from the registry, so the wording stays the
    // owner's and adding a role is a config edit. `rule` is what reaches the
    // model; only `label` is ever shown.
    fillSelect(roleSel, Object.keys(roles), ref.role, (k) => roles[k]?.label ?? k);
    fillSelect(fidelitySel, Object.keys(fidelities), ref.fidelity, (k) => fidelities[k]?.label ?? k);

    // ── the character field ──
    //
    // The tagger recognises a great many characters and misses plenty: an OC,
    // anyone recent, anyone drawn rarely. A user's build lets you type the
    // name and looks it up in the catalog, and that is the difference between
    // a reference that carries an identity and one that carries "1girl,
    // long_hair". Autocompleted against category 4 — the danbooru character
    // category — so what lands is a real tag rather than a spelling of one.
    const charField = $('[data-bind="imgref_character_field"]', row);
    const charInput = $('[data-bind="imgref_character"]', row);
    const charList = $('[data-bind="imgref_character_suggestions"]', row);

    const setCharacter = (rawTag) => {
      ref.character = rawTag || null;
      if (charInput) charInput.value = rawTag ? tagForModel(rawTag, model) : '';
      if (charList) charList.hidden = true;
      // Only when this reference is about the character. An outfit reference
      // that happens to name her should not reopen her appearance panel.
      if (ref.character && ROLE_CARRIES_CHARACTER.has(ref.role)) showTraits(mount, model, ref.character);
      paintAppliesEverywhere();
    };

    let charTimer;
    charInput?.addEventListener('input', () => {
      // Typed text stands on its own until a suggestion is taken. Someone
      // naming an OC the catalog has never heard of still gets their name
      // into the prompt, which is the case the whole field exists for.
      ref.character = charInput.value.trim() || null;
      paintAppliesEverywhere();
      clearTimeout(charTimer);
      charTimer = setTimeout(async () => {
        const q = charInput.value.trim();
        if (!charList) return;
        if (q.length < 2) { charList.hidden = true; return; }
        try {
          // `variant=underscore` deliberately, not `model=`. What is needed
          // here is the RAW danbooru tag — it is what /api/traits is keyed on
          // and what the request carries — and asking for the model's variant
          // would mean converting a spaced result back, which is guesswork on
          // any name with real punctuation in it. The list is spelled for the
          // model on the way out instead, by tagForModel.
          const res = await fetch(
            `/api/tags/search?q=${encodeURIComponent(q)}&category=4&limit=8&variant=underscore`
          );
          const data = await res.json();
          const hits = data.results ?? [];
          charList.replaceChildren();
          if (!hits.length) { charList.hidden = true; return; }
          for (const hit of hits) {
            const li = document.createElement('li');
            li.dataset.noI18n = '';
            // Shown in the model's spelling, stored in danbooru's.
            li.textContent = tagForModel(hit.tag, model);
            if (hit.post_count) {
              const n = document.createElement('span');
              n.className = 'ac-count';
              n.textContent = Number(hit.post_count).toLocaleString();
              li.appendChild(n);
            }
            // mousedown, not click: blur fires first on a click and would hide
            // the list before the handler ran.
            li.addEventListener('mousedown', (e) => {
              e.preventDefault();
              setCharacter(hit.tag);
            });
            charList.appendChild(li);
          }
          charList.hidden = false;
        } catch {
          charList.hidden = true;      // search is a convenience, never a gate
        }
      }, 180);
    });
    charInput?.addEventListener('blur', () => setTimeout(() => { if (charList) charList.hidden = true; }, 120));

    // ── "applies to" ──
    //
    // In a two-character scene an outfit reference is ambiguous: the model has
    // no way to know whose coat it is. Naming the character it belongs to is
    // the whole of the fix, and it only makes sense for the roles that attach
    // to a person — a background does not belong to anybody.
    const appliesField = $('[data-bind="imgref_applies_field"]', row);
    const appliesSel = $('[data-bind="imgref_applies"]', row);
    const ATTACHABLE = new Set(['outfit', 'pose', 'object']);

    const paintApplies = () => {
      if (!appliesField || !appliesSel) return;
      const named = imageReferences
        .filter((r) => ROLE_CARRIES_CHARACTER.has(r.role) && r.character)
        .map((r) => r.character);
      // Offered only when there is more than one character to be confused
      // between. With one, or none, the question has no useful answer and the
      // field would be a control that never changes anything.
      const useful = ATTACHABLE.has(ref.role) && named.length > 1;
      appliesField.hidden = !useful;
      if (!useful) { ref.applies_to = null; return; }
      const kept = appliesSel.value || ref.applies_to || '';
      fillSelect(appliesSel, ['', ...named], kept, (k) => (k ? tagForModel(k, model) : 'The whole scene'));
      ref.applies_to = appliesSel.value || null;
    };
    // Every card's list changes when any card names a character, so all of
    // them repaint rather than only this one.
    appliesSel?.addEventListener('change', () => { ref.applies_to = appliesSel.value || null; });
    imgrefAppliesRepaint.set(ref.id, paintApplies);

    // Assigned once the tagger has answered. Held as a mutable handle because
    // paintRole runs immediately — long before the tags exist — and has to be
    // able to redraw them later without knowing whether they have arrived.
    let renderChips = () => {};

    const paintRole = () => {
      ref.role = roleSel.value;
      if (hint) paintRoleHint(hint, roles[ref.role]);
      if (charField) charField.hidden = !ROLE_CARRIES_CHARACTER.has(ref.role);
      // The other half of the 27 Aug report: "when you change either it
      // doesn't reload tags". The tagger's output does not change — the same
      // picture reads the same either way, and re-running it would cost 2.5s
      // to arrive at the identical list. What changes is which of those tags
      // COUNT, and that was being decided once at upload and never revisited.
      // Switch a card from Background to Character and `brick_wall` has to
      // grey out; switch it back and it has to come in again.
      renderChips();
      // The role is half of what a read-back was a confirmation OF, so
      // changing it is the loudest reason for the stale banner to appear.
      if (REFANALYSIS.open === ref) paintReadback();
      // The traits panel belongs to the character role and nothing else. A
      // background reference that happens to contain a recognisable character
      // should not drag her hair colour into the prompt.
      if (ROLE_CARRIES_CHARACTER.has(ref.role) && ref.character) {
        showTraits(mount, model, ref.character);
      }
      paintAppliesEverywhere();
    };
    // Analyze, and Analyze-again once there is something to replace. A card
    // that already has a read-back opens it rather than re-running: the
    // second press of a button that costs 20-60s of the card should not be
    // the accidental one.
    analyzeBtn?.addEventListener('click', () => {
      if (ref.analysis && ref.analysis.key === refAnalysisKey(ref)) showReadback(ref);
      else analyzeReference(ref);
    });

    roleSel.addEventListener('change', paintRole);
    fidelitySel.addEventListener('change', () => {
      ref.fidelity = fidelitySel.value;
      // Repaint if this card's read-back is the one on screen — the stale
      // banner turns on here, and silently letting it not is the whole
      // failure this feature is built to avoid.
      if (REFANALYSIS.open === ref) paintReadback();
    });
    if (noteInput) noteInput.value = ref.note;
    noteInput?.addEventListener('input', () => {
      ref.note = noteInput.value.trim();
      if (REFANALYSIS.open === ref) paintReadback();
    });
    paintRole();
    if (saved?.character) setCharacter(saved.character);

    // Encode it for the model, alongside the tagger rather than after it —
    // this is canvas work on the client and owes nothing to the round trip.
    if (saved?.encoded) ref.encoded = saved.encoded;
    else encodeForModel(file).then((encoded) => { ref.encoded = encoded; });

    // Describe it. The row is usable by hand the moment it appears, so a slow
    // or failed tagger costs the detected tags and nothing else.
    let data = opts.analysis ?? null;
    if (!data) {
      if (title) title.textContent = 'Reading the image…';
      try {
        const res = await fetch('/api/references/analyze', {
          method: 'POST',
          headers: { 'content-type': file.type },
          body: file,
        });
        data = await res.json();
        if (!res.ok) {
          if (title) title.textContent = `Could not read it — ${data.message ?? data.error ?? res.status}. Say what to take from it instead.`;
          return;
        }
      } catch (err) {
        if (title) title.textContent = `Could not read it — ${err.message}. Say what to take from it instead.`;
        return;
      }
    }

    ref.data = data;
    // Removed meanwhile, or another model is showing: its builder must not get
    // this picture's traits. The answer is kept for when this one comes back.
    if (!imageReferences.includes(ref)) return;

    // Character first, then general, each keeping its raw danbooru spelling
    // alongside the model's. The raw form is what /api/traits is keyed on and
    // what de-duplicates against the pills; the converted form is what a
    // person sees and what travels with the prompt.
    //
    // Ratings are deliberately absent. They are metadata about the source
    // image rather than a description of it, and Tab 3 does not send them
    // either — a reference that happens to be rated `general` should not put
    // the word `general` in anyone's prompt.
    ref.tags = [
      ...(data.character ?? []).map((t) => ({ ...t, category_name: 'character' })),
      ...(data.general ?? []).map((t) => ({ ...t, category_name: 'general' })),
    ].map((t) => ({
      raw: t.tag,
      tag: tagForModel(t.tag, model),
      confidence: t.confidence,
      category_name: t.category_name,
      // Carried through so the chip can say where it came from. A tag the
      // vision pass added was never scored by the tagger and arrives with a
      // null confidence; without this flag the tooltip below renders it as
      // "0% confident", which is not a weaker claim than the truth but a
      // different and false one.
      added_by_vision: t.added_by_vision === true,
    }));

    if (!ref.tags.length) {
      // Two different empties. A tagger returns nothing when everything it
      // scored fell under the floor; the model returns nothing when it read
      // the picture and wrote no tag the danbooru check would accept. Saying
      // "above the thresholds" on the second one names a knob that had no
      // part in it and would send someone to change the wrong number.
      if (title) {
        title.textContent =
          data.read_by === 'llm'
            ? `${data.model ?? 'The model'} read it and produced no usable tags.`
            : `${data.model ?? 'The tagger'} found nothing above the thresholds.`;
      }
      return;
    }

    /**
     * Which of this card's tags are worth anything at the CURRENT role.
     *
     * Every role narrows, each by its own classes — a Background reference
     * wants `brick_wall` and a Pose one wants `looking_at_viewer`, and until
     * 6 Sep 2026 only `character` narrowed at all, so the other seven sent
     * the whole picture. Recomputed on each draw rather than stored, because
     * the role is a dropdown and the answer changes under it.
     *
     * This must agree with splitForRole in server/imagerefs.mjs exactly. It
     * does because it is the same list in the same file — which is the whole
     * reason appearance.js lives under web/ and not under server/.
     */
    const offRole = (t) => !isRoleTag(t.raw, ref.role);

    // Filled in below if the tagger recognised somebody. Held here rather
    // than written straight into the title, because render() owns that line
    // now and a role change redraws it — the name has to survive that.
    let detectedName = null;

    // Off-role chips start collapsed. They used to all render, greyed, and
    // that was right when a reference produced 25 tags — the tagger was not
    // WRONG about `brick_wall` and hiding it would make a true fact about
    // someone's own photograph vanish with no way to ask why.
    //
    // Two taggers at a 0.05 floor produce 70-plus, and 75 greyed chips under
    // a Pose reference's 7 is not a nuance, it is a wall. Reported 7 Sep 2026
    // with a screenshot: "there is so much scrolling".
    //
    // So they are collapsed rather than hidden, behind a control that says
    // how many and why. One click and the old behaviour is back, per card,
    // and the state survives a role change because the question "do I want to
    // see the rest" does not change when the role does.
    let showOffRole = false;

    const render = () => {
      chips.replaceChildren();
      const visible = showOffRole ? ref.tags : ref.tags.filter((t) => !offRole(t));
      for (const t of visible) {
        // Picked ON THIS REFERENCE, not present in the global pill list. The
        // two were the same thing until 8 Sep 2026, when clicking a chip
        // pushed it into the prompt's own tag list and lost which picture it
        // came from — so `applies to` could not apply to it and the role
        // could not describe it. A tag picked off a reference stays with the
        // reference.
        const already = ref.picked.has(t.raw);
        const off = offRole(t);
        const chip = document.createElement('button');
        chip.type = 'button';
        chip.className = `pill imgref-chip${already ? ' added' : ''}` +
          `${t.category_name === 'character' ? ' is-character' : ''}${off ? ' off-role' : ''}`;
        chip.textContent = t.tag;
        chip.dataset.noI18n = '';
        // Not disabled any more. A picked chip has to be clickable to be
        // unpicked, and a selection you cannot undo is not a selection.
        chip.setAttribute('aria-pressed', already ? 'true' : 'false');
        // Greyed, never hidden. The tagger was not WRONG about `brick_wall` —
        // it is genuinely in the picture — and a person who wants it as a
        // background hint can still click it in, which puts it in the pills
        // and out of this filter's reach. Hiding it would make a true fact
        // about their own photograph disappear with no way to ask why.
        chip.title = already
          ? 'Going up with this reference · click to take it back out'
          : off
            // The wording changed with the behaviour. This used to say "left
            // out of the prompt", which was true when the role filter decided
            // what travelled. Nothing is left out now — nothing goes at all
            // until it is clicked — so the grey means "a lighting reference
            // does not usually want this", which is advice, not a gate.
            ? `${CLASS_REASON[tagFacet(t.raw)]} · not what this role usually wants · click to send it anyway`
            : t.added_by_vision
              // No percentage, because there is no number: the tagger never
              // scored this one. It was read off the picture by the model and
              // checked against the danbooru database before it was allowed
              // through, and saying so is more use than a fabricated score.
              ? `${data.vision?.model ?? 'the model'} saw this in the picture · click to add`
              : `${Math.round((t.confidence ?? 0) * 100)}% confident · click to add`;
        chip.addEventListener('click', () => {
          if (ref.picked.has(t.raw)) ref.picked.delete(t.raw);
          else ref.picked.add(t.raw);
          render();
        });
        chips.appendChild(chip);
      }

      // The toggle, last in the strip so it reads as the end of the list
      // rather than a heading over it. Only when there is something behind
      // it — a role that keeps everything must not grow a control that does
      // nothing.
      const hidden = ref.tags.filter(offRole).length;
      if (hidden) {
        const more = document.createElement('button');
        more.type = 'button';
        more.className = 'pill imgref-more';
        more.dataset.noI18n = '';
        more.textContent = showOffRole ? 'show fewer' : `+${hidden} more`;
        more.title = showOffRole
          ? 'Hide the tags this role does not use'
          : `${hidden} tags the tagger found that a ${(roles[ref.role]?.label ?? ref.role).toLowerCase()} reference does not use. They are still clickable.`;
        more.addEventListener('click', () => { showOffRole = !showOffRole; render(); });
        chips.appendChild(more);
      }

      // Say what the role cost, so a shrinking list is explained rather than
      // just smaller. "27 tags from animetimm" was the reported wording and
      // it was true and unhelpful — the complaint was about the seven of them
      // that had nothing to do with her.
      //
      // Named after the role rather than hardcoded to "the character", since
      // every role narrows now. The label is the owner's word from the
      // registry, so this line rewords itself when he rewords a role.
      const roleWord = (roles[ref.role]?.label ?? ref.role).toLowerCase();
      // Where the tags came from. Two sources now: the CPU tagger, and the
      // model looking at the picture — which on this box is what supplies the
      // lighting and framing the tagger is blind to. Naming both beats
      // crediting animetimm with a tag it never returned.
      const seen = ref.tags.filter((t) => t.added_by_vision).length;
      const source =
        // The whole list came from the model looking at the picture, so
        // crediting it per tag ("+ 41 the model saw") would be counting the
        // same fact forty-one times.
        data.read_by === 'llm'
          ? `${data.model}, looking at it`
          : seen
            ? `${data.model} + ${seen} the model saw`
            : data.model;
      // The preference said the model should read this one and something
      // stopped it — no vision on that model, or the vision backend has never
      // heard of it. The taggers stood in, which is why there are tags at
      // all, and this is the only place that says so. Silence here is the
      // exact failure this route has already been bitten by twice.
      const stoodIn = data.fell_back_from === 'llm'
        ? ` — the model could not read it (${data.fallback_reason}), so the taggers did`
        : '';
      const dropped = ref.tags.filter(offRole).length;
      const kept = ref.tags.length - dropped;
      if (title) {
        title.textContent =
          (detectedName ? `${detectedName} · ` : '') +
          (!dropped
            ? `${ref.tags.length} tags from ${source}`
            : kept
              ? `${ref.tags.length} tags from ${source} — ${kept} describe the ${roleWord}`
              // Both ways to reach zero say the same thing to the person
              // holding the picture: the tags are not going to carry this
              // one, so the note has to. An Object reference is always here.
              : `${ref.tags.length} tags from ${source}, none describing the ${roleWord} — say what to take in the note`) +
          stoodIn;
      }

      // Bulk pick, and bulk unpick once everything is on — the same button,
      // because "select all" that cannot be undone in one click is a trap
      // when the list is seventy tags long.
      //
      // Still only the on-role ones. Picking the greyed ones in bulk would
      // put back by hand exactly what the role is advising against, and
      // anyone who wants one can click it.
      const bulk = ref.tags.filter((t) => !offRole(t));
      if (addAll) {
        const allOn = bulk.length > 0 && bulk.every((t) => ref.picked.has(t.raw));
        addAll.hidden = !bulk.length;
        addAll.textContent = allOn ? 'Clear picked' : 'Pick all';
        addAll.title = allOn
          ? 'Takes them all back out of this reference.'
          : dropped
            ? `Sends the ${bulk.length} that describe the ${roleWord} with this reference. The greyed ones stay out.`
            : 'Sends all of them with this reference.';
        addAll.onclick = () => {
          if (allOn) for (const t of bulk) ref.picked.delete(t.raw);
          else for (const t of bulk) ref.picked.add(t.raw);
          render();
        };
      }
    };
    // So a later role change can redraw these. See paintRole.
    renderChips = render;
    render();
    // So clearing the pills greys these back in. Every reference registers its
    // own redraw, and all of them run — one shared handle would leave every
    // card but the last stale.
    imgrefRedraws.set(ref.id, render);

    // The Frieren case. A character in the picture is worth far more than the
    // word for it: showTraits turns `frieren` into what she actually looks
    // like, out of danbooru rather than out of the model's memory — which the
    // dialect suite once caught putting black hair on a redhead.
    //
    // The RAW spelling goes to /api/traits: that endpoint is keyed on the
    // danbooru tag, and the converted form would miss on every model that
    // wants spaces.
    const character = ref.tags.find((t) => t.category_name === 'character');
    if (character) {
      detectedName = character.tag;
      render();
      // Through setCharacter rather than by assigning ref.character directly,
      // so the text field shows what was detected, the traits panel opens if
      // the role calls for it, and every other card's "applies to" list picks
      // her up. Three things that were each easy to forget separately.
      // A name the person typed, or cleared, is theirs and stays.
      if (!ref.character && !saved?.data) setCharacter(character.raw);
    }
  }

  // Back to a model: its cards as they were left. "Applies to" last, since it
  // names a character on another card.
  const back = (restore ?? []).map((saved) => {
    addImageReference(saved.file, { role: saved.role, fidelity: saved.fidelity, analysis: saved.data, saved });
    return [imageReferences.at(-1), saved];
  });
  for (const [ref, saved] of back) if (ref) ref.applies_to = saved.applies_to ?? null;
  if (back.length) paintAppliesEverywhere();
}

/**
 * What a character looks like, offered as clickable chips.
 *
 * The model cannot be trusted to know. sdxl.md requires a booru character tag
 * be expanded into plain description because base SDXL has no Danbooru
 * training, and that expansion comes from the LLM's memory — which the dialect
 * suite caught putting black hair on a redhead. These come from danbooru
 * instead, and the user decides which ones they want rather than finding out
 * afterwards.
 *
 * Clicking a chip puts it in the pills above, so it travels with the prompt
 * the same way any hand-picked tag does, weight and all.
 */
async function showTraits(mount, model, characterTag) {
  const block = $('[data-bind="trait_block"]', mount);
  const chips = $('[data-bind="trait_chips"]', mount);
  const title = $('[data-bind="trait_title"]', mount);
  const addAll = $('[data-bind="trait_add_all"]', mount);
  if (!block || !chips) return;

  block.hidden = false;
  chips.innerHTML = '';
  // Sections are laid out as a column; the suggestion chips below are one row.
  chips.classList.remove('trait-sections');
  if (title) title.textContent = `Looking up ${characterTag}…`;
  if (addAll) addAll.hidden = true;

  let data;
  try {
    const res = await fetch(
      `/api/traits?character=${encodeURIComponent(characterTag)}&model=${encodeURIComponent(model.key)}`
    );
    data = await res.json();
  } catch (err) {
    if (title) title.textContent = `Could not look up traits (${err.message})`;
    return;
  }

  // A character nobody has drawn alone, an unknown tag, or no network. Say
  // which — this is a suggestion box, and a silent empty one looks broken.
  if (!data.traits?.length) {
    if (title) title.textContent = `No traits found — ${data.reason ?? 'nothing returned'}`;
    // Usually the name was right and the TAG was not: danbooru disambiguates
    // most characters with a series suffix, so `makima` has no posts while
    // `makima_(chainsaw_man)` has ten thousand. Offered rather than
    // substituted — picking for someone is how the panel ends up showing a
    // stranger's hair colour, and `miku` genuinely does prefix-match a
    // Kancolle ship before it reaches Hatsune.
    if (data.suggestions?.length && chips) {
      chips.replaceChildren();
      for (const s of data.suggestions) {
        const chip = document.createElement('button');
        chip.type = 'button';
        chip.className = 'pill trait-chip';
        chip.dataset.noI18n = '';
        chip.textContent = s.tag;
        chip.title = `${Number(s.post_count).toLocaleString()} posts · look this one up instead`;
        chip.addEventListener('click', () => showTraits(mount, model, s.raw));
        chips.appendChild(chip);
      }
      if (title) title.textContent = `No posts under "${characterTag}" — did you mean:`;
    }
    return;
  }

  if (title) {
    // Who was standing next to them. A character with no solo posts is
    // described by their co-star unless that co-star's own traits are taken
    // back out — Dodoco came back as Klee in every particular — so when that
    // has happened the panel says whose traits went, rather than leaving
    // "may include other characters" to cover a list that no longer does.
    const alongside = String(data.companion ?? '')
      .split(' ')
      .filter(Boolean)
      .map((t) => t.replace(/_\([^()]*\)$/, '').replace(/_/g, ' '))
      .join(', ');

    title.textContent = alongside
      ? `${characterTag} — never drawn alone; from ${data.sampled} posts with ${alongside}, whose traits are removed`
      : data.source === 'table'
        ? `${characterTag} — from danbooru's character table`
        : data.source === 'live+table'
          ? `${characterTag} — from ${data.sampled} posts, filled in from danbooru's character table`
          : data.mixed
            ? `${characterTag} — from ${data.sampled} posts, may include other characters`
            : `${characterTag} — from ${data.sampled} posts`;
  }

  // danbooru's ranking is a tally over posts, so it promotes what the
  // character was DOING as readily as what she looks like — Frieren's list
  // carries `holding`, `holding_staff` and `closed_mouth`. Those no longer
  // reach the prompt (see characterCanon), and the panel greys them to match:
  // this list and the one the model is handed have to agree, or the panel is
  // showing something that is quietly not being used.
  //
  // Still clickable. Sampling says she is usually drawn with a staff, which
  // is a real and sometimes wanted fact — it just is not a fact about her
  // face, and it must not arrive as one.
  const offRole = (t) => !isAppearanceTag(t.raw ?? t.tag);

  // Split the way the prompt splits them (characterCanon in server.mjs): how
  // the character looks goes into every prompt that names them; what they
  // usually wear and carry goes in only when someone adds it. One mixed list
  // put Gran's hood and sword in among his hair colour and left "Add all" to
  // guess which half was wanted — the owner asked for a user's layout instead,
  // physical traits first and the outfit under it, 15 Sep 2026.
  const worn = (t) => isGarment(t.raw ?? t.tag) || isProp(t.raw ?? t.tag);
  const SECTIONS = [
    { label: 'Physical traits', note: 'goes into the prompt with the character', pick: (t) => !offRole(t) && !worn(t), bulk: true },
    { label: 'Common outfit', note: 'only if you add it', pick: (t) => !offRole(t) && worn(t), bulk: true },
    // Greyed as before, and never bulk-added: true about the pictures, silent
    // about the person.
    { label: 'Also in their pictures', note: 'not how they look', pick: offRole, bulk: false },
  ];
  const isAdded = (t) => selectedTags.some((s) => s.tag === t.tag);

  const addTags = (list) => {
    for (const t of list) {
      if (!isAdded(t)) selectedTags.push({ tag: t.tag, category_name: 'general', weight: 1.0 });
    }
    activeTagIndex = selectedTags.length - 1;
    renderTagPills(mount, model);
    render();
  };

  const chipFor = (t) => {
    const already = isAdded(t);
    const off = offRole(t);
    const chip = document.createElement('button');
    chip.type = 'button';
    chip.className = `pill trait-chip${already ? ' added' : ''}${off ? ' off-role' : ''}`;
    chip.textContent = t.tag;
    chip.title = already
      ? 'Already in the prompt'
      : off
        ? `${CLASS_REASON[tagClass(t.raw ?? t.tag)]} · left out of the prompt · click to add it anyway`
        : t.share != null
          ? `On ${Math.round(t.share * 100)}% of this character's posts · click to add`
          : `From danbooru's character table${t.sources?.length ? ` (${t.sources.join(' + ')})` : ''} · click to add`;
    chip.disabled = already;
    chip.addEventListener('click', () => addTags([t]));
    return chip;
  };

  const render = () => {
    chips.replaceChildren();
    chips.classList.add('trait-sections');
    for (const s of SECTIONS) {
      const items = data.traits.filter(s.pick);
      if (!items.length) continue;
      const section = document.createElement('div');
      section.className = 'trait-section';
      const head = document.createElement('div');
      head.className = 'trait-section-head';
      const label = document.createElement('span');
      label.className = 'trait-section-label';
      label.textContent = s.label;
      const note = document.createElement('span');
      note.className = 'trait-section-note';
      note.textContent = s.note;
      head.append(label, note);
      if (s.bulk) {
        const btn = document.createElement('button');
        btn.type = 'button';
        btn.className = 'ghost';
        btn.textContent = 'Add all';
        btn.title = `Adds these ${items.length} to the prompt.`;
        btn.hidden = items.every(isAdded);
        btn.addEventListener('click', () => addTags(items));
        head.appendChild(btn);
      }
      const row = document.createElement('div');
      row.className = 'pills';
      for (const t of items) row.appendChild(chipFor(t));
      section.append(head, row);
      chips.appendChild(section);
    }
    // Each section carries its own now.
    if (addAll) addAll.hidden = true;
  };
  refreshTraitChips = render;
  render();
}

// The page-wide listeners setupTagBuilder adds, dropped on the next render.
// It runs on every model switch, and until 11 Sep 2026 each run left its
// document click listener behind: harmless one at a time (each only closes
// its own detached suggestion list) but one more per switch for the life of
// the tab, every one holding a whole old template in memory. Aborted at the
// top, before any early return, so a switch to a template with no tag
// builder takes the old one down too.
let tagBuilderListeners = null;

export function setupTagBuilder(mount, model) {
  tagBuilderListeners?.abort();
  tagBuilderListeners = new AbortController();
  selectedTags = [];
  activeTagIndex = -1;
  // Switching models clears the trait block with everything else, and drops
  // the stale redraw with it — the old one closes over the previous model's
  // chips and would repaint them into the new template.
  const traitBlock = $('[data-bind="trait_block"]', mount);
  if (traitBlock) traitBlock.hidden = true;
  refreshTraitChips = () => {};
  // Same reasoning, once per reference: each redraw closes over that card's
  // chips, converted to the previous model's tag_style, and would repaint
  // purple_hair into a template that wants purple hair.
  imgrefRedraws.clear();
  imgrefAppliesRepaint.clear();

  $('[data-bind="clear_tags"]', mount)?.addEventListener('click', () => clearTags(mount, model));

  const weight = $('[data-bind="weight"]', mount);
  const weightOut = $('[data-bind="weight_value"]', mount);
  if (weight && model.weight_range) {
    Object.assign(weight, {
      min: model.weight_range.min,
      max: model.weight_range.max,
      step: model.weight_range.step,
      value: model.weight_range.default,
    });
    const sync = () => {
      if (weightOut) weightOut.textContent = Number(weight.value).toFixed(2);
      // The slider adjusts the selected tag, per the spec.
      if (activeTagIndex >= 0 && selectedTags[activeTagIndex]) {
        selectedTags[activeTagIndex].weight = Number(weight.value);
        renderTagPills(mount, model);
      }
    };
    weight.addEventListener('input', sync);
    sync();
  }

  const input = $('[data-bind="tag_search"]', mount);
  const list = $('[data-bind="tag_suggestions"]', mount);
  if (!input || !list) return;

  function closeList() {
    list.hidden = true;
    list.innerHTML = '';
  }

  function addTag(t) {
    if (!selectedTags.some((s) => s.tag === t.tag)) {
      // Tag click adds it at weight 1.0.
      selectedTags.push({ tag: t.tag, category_name: t.category_name, weight: 1.0 });
      activeTagIndex = selectedTags.length - 1;
      renderTagPills(mount, model);
    }
    input.value = '';
    closeList();
    // Picking a character offers what that character looks like. Only for
    // characters: nothing else has a design to look up.
    if (t.category_name === 'character') showTraits(mount, model, t.tag);
  }

  let debounce;
  input.addEventListener('input', () => {
    clearTimeout(debounce);
    const q = input.value.trim();
    if (!q) return closeList();

    debounce = setTimeout(async () => {
      try {
        const r = await fetch(
          `/api/tags/search?q=${encodeURIComponent(q)}&model=${model.key}&limit=12`
        );
        const data = await r.json();
        // Typed on, or picked a tag, while this was on its way.
        if (input.value.trim() !== q) return;

        if (!data.ok) {
          // Degrade visibly rather than silently doing nothing.
          list.replaceChildren();
          const li = document.createElement('li');
          li.className = 'muted';
          li.textContent = data.error ?? 'tag database not loaded';
          list.appendChild(li);
          list.hidden = false;
          return;
        }
        if (!data.results.length) {
          // Said out loud: an empty box looks like a search that never ran.
          list.replaceChildren();
          const li = document.createElement('li');
          li.className = 'muted';
          li.textContent = 'No tag by that name';
          list.appendChild(li);
          list.hidden = false;
          return;
        }

        list.innerHTML = '';
        for (const t of data.results) {
          const li = document.createElement('li');
          li.className = `suggestion ${t.category_name}`;
          // Built as nodes rather than markup: tag names come from the
          // danbooru list that `npm run update-tags` downloads from a
          // third-party repo, so they are not ours and should not be trusted
          // as HTML.
          const name = document.createElement('span');
          name.className = 's-tag';
          name.textContent = t.tag;
          const count = document.createElement('span');
          count.className = 's-count';
          count.textContent = t.post_count.toLocaleString();
          li.append(name, count);
          // Retired on danbooru. These sort below every live match already —
          // see the note in server/tags.mjs — but they still have to LOOK
          // different, because the count beside them is from our snapshot and
          // is often enormous. `black_footwear` reads as a 284,000-post tag
          // and is one nothing has used since it was split.
          if (t.deprecated) {
            li.classList.add('retired');
            const mark = document.createElement('span');
            mark.className = 's-retired';
            mark.textContent = 'retired';
            li.append(mark);
            li.title = 'Danbooru retired this tag. The count is from our snapshot, taken before it was.';
          }
          if (t.matched_alias) li.title = `matched alias — also known as ${t.aliases.join(', ')}`;
          li.addEventListener('click', () => addTag(t));
          list.appendChild(li);
        }
        list.hidden = false;
      } catch {
        closeList();
      }
    }, 140);
  });

  input.addEventListener('keydown', (e) => {
    if (e.key === 'Escape') closeList();
    if (e.key === 'Enter') {
      e.preventDefault();
      const first = list.querySelector('.suggestion');
      if (first) first.click();
    }
  });

  document.addEventListener('click', (e) => {
    // Outside the search, not outside the builder: left open it covers
    // Generate and the settings below it.
    if (!input.parentElement.contains(e.target)) closeList();
  }, { signal: tagBuilderListeners.signal });
}

// Another file cannot assign to a variable it imports, so those that need to call these.
export function setActiveTagIndex(value) { return (activeTagIndex = value); }
