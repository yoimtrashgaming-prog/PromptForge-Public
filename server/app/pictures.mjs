// Pictures and clips on their way to a model that can see.
import { createHash } from 'node:crypto';
import {
  inferenceQueue, keyframeCache, llm, pictureCache, prompts, registry, storage, visionTags,
} from './context.mjs';
import { orderReferences } from '../imagerefs.mjs';
import {
  declined, KEYFRAME_BUDGET, KEYFRAME_TEMPERATURE, keyframeHash, keyframeMessage, usableReading,
} from '../keyframes.mjs';
import { LLMError } from '../llm.mjs';
import { transcodeImage } from '../media.mjs';
import { cropImage } from '../people-boxes.mjs';
import { applyPictureLabels } from '../picture-labels.mjs';
import {
  givenReading, PICTURE_BUDGET, PICTURE_TEMPERATURE, readingHash, readingMessage, readingUnits,
} from '../picture-readings.mjs';
// The look-first half of the reference pipeline. One call reads the pictures
// under their roles, the pictures come off the wire, and the compile call
// writes from the text. See the header of server/refblueprint.mjs.
import {
  BLUEPRINT_TEMPERATURE, blueprintBudget, blueprintUsable, buildBlueprintMessage, stripFence,
} from '../refblueprint.mjs';
import { formatReferences } from '../references.mjs';
import { whoIs } from './access.mjs';
import { GENERATE_BODY_LIMIT, openSSE, readBody, sendJSON } from './http.mjs';
import { pictureModel } from './people.mjs';
import { ROLE_CARRIES_CHARACTER } from '../../web/appearance.js';

/**
 * The reference pictures themselves, as OpenAI content parts — or none.
 *
 * The point of the whole feature, and it did not work until 8 Sep 2026: the
 * model writing the prompt looks at the picture, instead of reading a tag
 * list somebody else made from it.
 *
 * **The browser downscales before sending.** These arrive as data URIs in the
 * control payload rather than as a second upload, because the analyze route
 * already had the bytes once and making the person wait through a second
 * round trip at generate time would be the slower half of a feature whose
 * cost is already image prefill. The cap below is a backstop, not the
 * mechanism — see the canvas resize in web/app.js.
 *
 * Order matters and is the same order formatImageReferences numbers its
 * lines in, which is what makes "Reference 2" mean anything.
 *
 * **It was not, until 8 Sep 2026.** This iterated the array as the browser
 * sent it — upload order — while the lines were grouped by registry role
 * order. Attach a pose and then a character and the notes call the character
 * Reference 1 while the pictures put the pose there, so every annotation
 * lands on the wrong photograph. Silent, and worst on exactly the case the
 * roles exist for. Both sides now go through orderReferences.
 *
 * @returns { parts, sent, dropped } — parts in registry role order, the
 *          references those parts came from at the SAME indices (which is
 *          what the blueprint pass numbers its blocks from), and the count
 *          that did not fit, so the caller can say so rather than silently
 *          sending fewer pictures than the person attached.
 */
/**
 * Only what the browser is supposed to have produced. A data URI is the one
 * shape this accepts: a remote URL here would have llama-server fetching
 * something off the network on our behalf, which is not a thing this app does
 * and not a thing a reference card can ask for.
 */
export const SENDABLE_IMAGE = /^data:image\/(png|jpeg|webp);base64,[A-Za-z0-9+/=]+$/;

export function referenceImageParts(references = [], defaults = {}) {
  const max = defaults.max_image_references ?? 6;
  const parts = [];
  const sent = [];
  const ordered = orderReferences(references, defaults);
  let dropped = 0;
  for (const ref of ordered) {
    const url = typeof ref?.image === 'string' ? ref.image : null;
    if (!url) continue;
    if (parts.length >= max) { dropped += 1; continue; }
    if (!SENDABLE_IMAGE.test(url)) {
      console.warn('[image-references] a reference image was not a base64 data URI and was dropped');
      dropped += 1;
      continue;
    }
    parts.push({ type: 'image_url', image_url: { url } });
    sent.push(ref);
  }
  return { parts, sent, dropped };
}

/**
 * The same thing for the video models, whose references live on two other
 * control keys entirely.
 *
 * **Added 9 Sep 2026, and it is the same defect twice.** The image models
 * stopped working from a tag dump on 8 Sep — "the whole point was that the
 * llm sees the reference image, not the tagger auto inject" — and the video
 * models were still doing exactly that a day later. wan's first and last
 * frames were run through the tagger and reached the model as a comma list;
 * h3's references reached it as role, keep, drop and length, which describes
 * a file's job in the Director's pipeline and not one thing about what is in
 * the photograph. Neither model had ever been shown a picture.
 *
 * Two sources rather than one because they are two different contracts, and
 * merging them is the mistake server/imagerefs.mjs was split out to avoid:
 *
 *   i2v_reference / i2v_last_reference  wan's frame pair. Ordered first then
 *                                       last, because that is a direction of
 *                                       travel and not a list.
 *   references[]                        h3's Director rows, in the order
 *                                       formatReferences numbers them, each
 *                                       named by the label it was given.
 *
 * The labels come back with the parts so the message can say WHICH line each
 * attached picture belongs to. Without that, four pictures under a list of
 * five references is a correspondence the model has to guess at, and the one
 * it guesses wrong is the one that matters.
 *
 * Capped at the same `max_image_references` as the image lane. The Director
 * itself allows 9 images in REF2VA and this ceiling is lower on purpose: nine
 * projector passes is prefill paid on a Pascal card on every re-roll, and the
 * lines for the references past the cap still travel.
 *
 * @returns { parts, labels, dropped } — labels parallel to parts.
 */
export function videoReferenceParts(controls = {}, defaults = {}) {
  const max = defaults.max_image_references ?? 6;
  const parts = [];
  const labels = [];
  let dropped = 0;

  const add = (url, label) => {
    if (typeof url !== 'string' || !url) return;
    if (parts.length >= max) { dropped += 1; return; }
    if (!SENDABLE_IMAGE.test(url)) {
      console.warn('[video-references] a reference image was not a base64 data URI and was dropped');
      dropped += 1;
      return;
    }
    parts.push({ type: 'image_url', image_url: { url } });
    labels.push(label);
  };

  add(controls.i2v_reference?.image, 'the first frame');
  add(controls.i2v_last_reference?.image, 'the last frame');

  if (Array.isArray(controls.references) && controls.references.length) {
    // Recomputed rather than threaded through from buildUserMessage: this is
    // a pure function of the same rows, it runs once per generation, and the
    // alternative is a second argument that has to be kept in step by hand.
    const { images } = formatReferences(controls.references, controls.mode);
    for (const { ref, label } of images) add(ref?.image, label);
  }

  return { parts, labels, dropped };
}

/**
 * The attached pictures as message parts, each one behind its own label.
 *
 * `parts` stays pictures only, because its length is the picture count
 * everywhere else. Labels ride only here, at the moment the message is built:
 * "in that order" in the text was not enough. With five pictures and a brief
 * that names none, the 8B and both 27Bs swapped <Picture 2> and <Picture 4>
 * on every run (29 Sep 2026, a user's own references). A picture with no label
 * (the image lane has none) goes as it did before.
 */
export function labelledImageParts({ parts = [], labels = [] } = {}) {
  return parts.flatMap((part, i) => (labels[i] ? [{ type: 'text', text: `${labels[i]}:` }, part] : [part]));
}

/**
 * Read the pictures under their roles, before anybody writes a prompt.
 *
 * The first of the two calls — see server/refblueprint.mjs for the argument
 * and prompts/_shared/reference-blueprint.md for what the analyst is told.
 * Its output is text, it is never parsed, and it goes into the compile call
 * in place of the pictures.
 *
 * **Every failure here falls back to the old path**, which is the pictures
 * riding along with the compile call. That path works — it is what this app
 * did on 8 Sep 2026 — so there is no failure of this pass that is worth
 * turning into a failure of the generation. The caller says out loud when it
 * happened; it does not stop.
 *
 * @returns { text, reason } — text empty when the caller should fall back,
 *          and reason saying why, for the log and for the user.
 */
export async function runReferenceBlueprint({ model, llmModel, refImages, brief, signal }) {
  const system = prompts.referenceBlueprint();
  if (!system) return { text: '', reason: 'no instruction file on this server' };
  // The mock backend cannot see anything, and mockStream answers every prompt
  // with canned segments — a "blueprint" of ===SEGMENT: blocks would be worse
  // than no blueprint, because blueprintUsable would accept it.
  if (llm.backend === 'mock') return { text: '', reason: 'mock backend' };

  const userText = buildBlueprintMessage(
    // The references whose pictures are actually going up, in the order they
    // are going up in. Not the raw control array: one that was dropped for
    // being over the ceiling or malformed would shift every number after it.
    refImages.sent,
    brief,
    registry.defaults ?? {},
    (role) => ROLE_CARRIES_CHARACTER.has(role)
  );

  const started = Date.now();
  let text = '';
  try {
    for await (const ev of llm.stream({
      system,
      messages: [{ role: 'user', content: [{ type: 'text', text: userText }, ...labelledImageParts(refImages)] }],
      temperature: BLUEPRINT_TEMPERATURE,
      // Extraction, and thinking on an extraction task buys a longer wait for
      // a reconsidered list of what is in a photograph.
      thinking: false,
      model: llmModel,
      timeoutMs: model.timeout_ms,
      contextLength: model.context_length,
      maxTokens: blueprintBudget(refImages.parts.length),
      signal,
    })) {
      if (ev.type === 'token') text += ev.text ?? '';
    }
  } catch (err) {
    // Including an abort: if the person pressed Stop during the read, the
    // compile call is about to be aborted too and this reason never shows.
    return { text: '', reason: `the read failed (${err.message})` };
  }

  const ms = Date.now() - started;
  // The 27B wraps the whole reading in a ```text fence, copying the schema in
  // the prompt file. Taken off here rather than asked for in the prompt — see
  // stripFence.
  text = stripFence(text);
  if (!blueprintUsable(text)) {
    console.warn(`[blueprint] ${model.key}: unusable read in ${(ms / 1000).toFixed(1)}s — ${JSON.stringify(text.slice(0, 120))}`);
    return { text: '', reason: 'the model did not come back with a usable reading' };
  }
  console.log(`[blueprint] ${model.key}: ${refImages.parts.length} picture(s) read in ${(ms / 1000).toFixed(1)}s, ${text.length} chars`);
  return { text: text.trim(), reason: null };
}

/**
 * Every keyframe on the timeline, read once each.
 *
 * The readings are cached by picture hash, so a re-roll, a moved boundary or
 * a reworded beat costs nothing — see the header of server/keyframes.mjs for
 * why this lane describes where wan and h3 attach.
 *
 * **Serially, not in parallel.** The queue runs at concurrency 1 and there is
 * one GPU; firing eight vision calls at once would not make them finish
 * sooner and would make the progress line meaningless. Each is announced as
 * it starts, because eight of these is minutes of silence otherwise.
 *
 * A failure on one picture is a segment with no keyframe annotation, not a
 * failed generation. The person still gets a prompt built from their own
 * lines, which is what Director mode did before this existed.
 *
 * @returns {Promise<Map<number,string>>} segment index -> reading
 */
export async function readKeyframes({ model, llmModel, blocks, brief, system, signal, sse }) {
  const readings = new Map();
  if (llm.backend === 'mock') return readings;

  for (const [i, block] of blocks.entries()) {
    // Per reader: after one model declines a picture, switching "Written by"
    // has to ask the new one, not hand back the old one's answer.
    const hash = keyframeHash(`${llmModel ?? llm.model}\0${block.image}`);
    const cached = keyframeCache.get(hash);
    if (cached) {
      readings.set(block.index, cached);
      console.log(`[keyframe] ${model.key}: segment ${block.index} already read (${hash})`);
      continue;
    }

    sse.send('status', { state: 'reading_keyframes', done: i, total: blocks.length });

    const started = Date.now();
    let text = '';
    try {
      for await (const ev of llm.stream({
        system,
        messages: [
          {
            role: 'user',
            content: [
              { type: 'text', text: keyframeMessage(block, { brief }) },
              { type: 'image_url', image_url: { url: block.image } },
            ],
          },
        ],
        temperature: KEYFRAME_TEMPERATURE,
        thinking: false,
        model: llmModel,
        timeoutMs: model.timeout_ms,
        contextLength: model.context_length,
        maxTokens: KEYFRAME_BUDGET,
        signal,
      })) {
        if (ev.type === 'token') text += ev.text ?? '';
      }
    } catch (err) {
      // An abort included: the compile call is about to be aborted too, and
      // this warning never reaches anyone.
      console.warn(`[keyframe] ${model.key}: segment ${block.index} failed — ${err.message}`);
      sse.send('warning', {
        message: `The keyframe on segment ${block.index} could not be read (${err.message}). That segment is working from your own line only.`,
      });
      continue;
    }

    // A refusal is not a scene, and it was kept and written from as one.
    const reading = declined(text) ? null : usableReading(stripFence(text));
    const ms = ((Date.now() - started) / 1000).toFixed(1);
    if (!reading) {
      console.warn(`[keyframe] ${model.key}: segment ${block.index} unusable in ${ms}s — ${JSON.stringify(text.slice(0, 120))}`);
      sse.send('warning', {
        message: `${llmModel ?? llm.model} did not come back with a reading for segment ${block.index}'s keyframe. That segment is working from your own line only.`,
      });
      continue;
    }
    console.log(`[keyframe] ${model.key}: segment ${block.index} read in ${ms}s, ${reading.length} chars (${hash})`);
    keyframeCache.set(hash, reading);
    readings.set(block.index, reading);
  }
  return readings;
}

/**
 * h3 REF2VA: read each reference picture (or subject group) on its own.
 * See server/picture-readings.mjs. Returns Map(labels -> reading); a unit that
 * fails is left out with a warning, and the writer still has its row line.
 */
/**
 * Units whose pictures are read from a people box get that crop as their
 * picture. A crop that cannot be cut (not a data URL) leaves the whole
 * picture, which is what was read before boxes existed.
 */
export async function withCrops(units) {
  return Promise.all(units.map(async (u) => {
    if (!(u.crops ?? []).some(Boolean)) return u;
    const refs = await Promise.all(u.refs.map(async (r, i) => {
      const box = u.crops[i];
      if (!box || !r?.image) return r;
      try {
        return { ...r, image: await cropImage(r.image, box) };
      } catch (err) {
        console.warn(`[people] ${u.tag}: crop failed, reading the whole picture - ${err.message}`);
        return r;
      }
    }));
    return { ...u, refs };
  }));
}

/** At most this many frames of one clip go to the reader. */
const CLIP_FRAMES_MAX = 4;

/**
 * Look at each h3 video reference's sampled frames and say what the clip
 * shows. Returns Map(reference index -> reading); empty when there is no
 * instruction, no clip with frames, or a reader that cannot see (said once).
 * Cached by content through readPictures, so a re-roll does not look again.
 */
export async function readClips({ model, llmModel, references = [], signal, sse }) {
  const out = new Map();
  const system = prompts.clipDescription();
  if (!system) return out;

  // Numbered the way formatReferences numbers <Video N>: every video whose
  // picture is referenced, in order, whether or not it has frames.
  const units = [];
  let v = 0;
  const instruction = createHash('sha256').update(system).digest('hex').slice(0, 8);
  for (const [i, ref] of references.entries()) {
    if (ref?.kind !== 'video' || ref.stream === 'audio') continue;
    v += 1;
    const frames = (Array.isArray(ref.frames) ? ref.frames : [])
      .filter((f) => SENDABLE_IMAGE.test(String(f?.image ?? '')))
      .slice(0, CLIP_FRAMES_MAX);
    if (!frames.length) continue;
    // A reading the tile already holds (from an earlier run, or corrected
    // by hand behind its eye button) is used as it is: readPictures' given.
    const given = typeof ref.reading === 'string' ? ref.reading : '';
    units.push({
      i,
      video: v,
      labels: [`<Video ${v}>`],
      role: `clip:${ref.role ?? ''}:${instruction}`,
      refs: frames.map((f) => ({ image: f.image, keep: ref.keep ?? '', drop: ref.drop ?? '', reading: given })),
      clip: {
        role: ref.role,
        keep: String(ref.keep ?? '').trim(),
        drop: String(ref.drop ?? '').trim(),
        at: frames.map((f) => Number(f.at_seconds)).filter(Number.isFinite),
        duration: Number(ref.duration_seconds) || null,
      },
    });
  }
  if (!units.length) return out;
  if ((await visionTags.canSee(llmModel ?? llm.model)) === false) {
    sse.send('warning', {
      message: `${llmModel ?? llm.model} cannot see images, so the video ${units.length === 1 ? 'reference goes' : 'references go'} as notes and tags only.`,
    });
    return out;
  }

  // What the reader is told: the frames' order and times, and what the person
  // wants from the clip. Not the brief, for the reason readingMessage gives.
  const FOR = {
    motion: 'The person is using it for its motion: the movement, pacing, cuts and camera work.',
    one_motion: 'The person is copying one movement from it onto their own character: describe that movement, what the body does, its path, speed and timing. Who does it and where matter less.',
    subject: 'The person is using it for its subject: who or what appears and how they look.',
    style: 'The person is using it for its style: how it looks.',
    keyframe: 'The person is using it as a frame of the new video.',
  };
  const message = (u) => {
    const c = u.clip;
    const when = c.at.length ? `, taken at ${c.at.map((s) => `${s.toFixed(1)} s`).join(', ')}` : '';
    const lines = [`These ${u.refs.length} frames come from one video clip${c.duration ? ` ${c.duration.toFixed(1)} s long` : ''}, in order${when}.`];
    if (FOR[c.role]) lines.push(FOR[c.role]);
    if (c.keep) lines.push(`The person wants to keep: ${c.keep}.`);
    if (c.drop) lines.push(`The person wants to leave out: ${c.drop}.`);
    return lines.join('\n');
  };

  const read = await readPictures({
    model,
    llmModel,
    units,
    system,
    signal,
    sse,
    message,
    maxTokens: 260,
    keyOf: (u) => u.labels[0],
  });
  for (const u of units) {
    const text = read.get(u.labels[0]);
    if (text) out.set(u.i, text);
  }
  if (out.size) {
    // What the prompt was written from, to the person (show-me-the-output).
    // Its own event: picture_readings places by <Picture N>, and <Video 1>
    // would land on the first picture.
    sse.send('clip_readings', {
      readings: units.filter((u) => out.has(u.i)).map((u) => ({ video: u.video, labels: u.labels[0], text: out.get(u.i) })),
    });
  }
  return out;
}

export async function readPictures({ model, llmModel, units, system, signal, sse, force = false, temperature = PICTURE_TEMPERATURE, onReading = () => {}, message = readingMessage, maxTokens = PICTURE_BUDGET, useGiven = true, keyOf = (u) => u.labels.join(', ') }) {
  const readings = new Map();
  if (llm.backend === 'mock') return readings;

  for (const [i, unit] of units.entries()) {
    const key = keyOf(unit);
    const hash = readingHash(unit);

    // A description the page already has — scanned earlier, or written by
    // the person — is used as it is. `force` is a rescan, which ignores both
    // it and the cache.
    const given = force || !useGiven ? null : givenReading(unit);
    const cached = force ? null : given ?? pictureCache.get(hash);
    if (cached) {
      readings.set(key, cached);
      onReading(key, cached);
      console.log(`[pictures] ${model.key}: ${key} ${given ? 'described by the page' : 'already read'} (${hash})`);
      continue;
    }

    sse.send('status', { state: 'reading_references', done: i, total: units.length });

    const started = Date.now();
    let text = '';
    try {
      for await (const ev of llm.stream({
        system,
        messages: [
          {
            role: 'user',
            content: [
              { type: 'text', text: message(unit) },
              ...unit.refs.map((r) => ({ type: 'image_url', image_url: { url: r.image } })),
            ],
          },
        ],
        temperature,
        thinking: false,
        model: llmModel,
        timeoutMs: model.timeout_ms,
        contextLength: model.context_length,
        // A unit may need more room than the rest: a picture of several
        // characters read as a group describes each of them.
        maxTokens: unit.maxTokens ?? maxTokens,
        signal,
      })) {
        if (ev.type === 'token') text += ev.text ?? '';
      }
    } catch (err) {
      console.warn(`[pictures] ${model.key}: ${key} failed — ${err.message}`);
      sse.send('warning', { message: `${key} could not be looked at on its own (${err.message}).` });
      continue;
    }

    const reading = usableReading(stripFence(text));
    const ms = ((Date.now() - started) / 1000).toFixed(1);
    if (!reading) {
      console.warn(`[pictures] ${model.key}: ${key} unusable in ${ms}s — ${JSON.stringify(text.slice(0, 120))}`);
      sse.send('warning', { message: `${llmModel ?? llm.model} did not come back with a reading for ${key}.` });
      continue;
    }
    console.log(`[pictures] ${model.key}: ${key} read in ${ms}s, ${reading.length} chars (${hash})`);
    pictureCache.set(hash, reading);
    readings.set(key, reading);
    onReading(key, reading);
  }
  return readings;
}

/**
 * POST /api/references/scan — look at h3 reference pictures ahead of Generate.
 *
 * Same body as a generation (model + controls); the pictures are read the way
 * Generate would read them and each description streams back as `reading`.
 * Pictures that already carry a description are skipped, so pressing Scan
 * again only looks at what is new. `pictures: [n]` narrows it to the units
 * holding those picture numbers, and `force` rescans them, a little looser
 * than a first scan so a rescan can actually come back different.
 */
export async function handleReferenceScan(req, res) {
  let body;
  try {
    body = await readBody(req, GENERATE_BODY_LIMIT);
  } catch (err) {
    return sendJSON(res, err.statusCode === 413 ? 413 : 400, { error: 'bad_request', message: err.message });
  }
  const model = registry.get(body?.model);
  if (!model || model.type !== 'video') {
    return sendJSON(res, 400, { error: 'bad_model', message: 'Scanning pictures is for h3 references.' });
  }
  const system = prompts.referencePicture();
  if (!system) {
    return sendJSON(res, 503, { error: 'scan_off', message: 'Picture scanning is switched off on this server.' });
  }
  const units = readingUnits(applyPictureLabels(body.controls ?? {}).references ?? [], 'REF2VA');
  const only = Array.isArray(body.pictures) ? new Set(body.pictures.map(Number)) : null;
  const chosen = only
    ? units.filter((u) => u.labels.some((l) => only.has(Number(l.match(/\d+/)[0]))))
    : units;
  if (!chosen.length) {
    return sendJSON(res, 400, { error: 'no_pictures', message: 'There are no pictures to scan.' });
  }
  const llmModel = pictureModel(model, storage.getPrefs(whoIs(req)));
  if ((await visionTags.canSee(llmModel ?? llm.model)) === false) {
    return sendJSON(res, 503, {
      error: 'no_vision',
      message: `${llmModel ?? llm.model} cannot see images. Pick one marked vision in Written by, or a picture reader in your account.`,
    });
  }

  const sse = openSSE(req, res);
  const abort = new AbortController();
  res.on('close', () => abort.abort());
  const ticket = inferenceQueue.enqueue({ user: whoIs(req), model: llmModel ?? llm.model, kind: 'scan' });
  ticket.onPosition((position) => {
    if (position > 0) sse.send('queued', { position });
  });
  try {
    if (!(await ticket.turn(abort.signal)) || sse.closed) return;
    const force = Boolean(body.force);
    const readings = await readPictures({
      model,
      llmModel,
      units: chosen,
      system,
      signal: abort.signal,
      sse,
      force,
      temperature: force ? 0.6 : PICTURE_TEMPERATURE,
      onReading: (labels, text) => sse.send('reading', { labels, text }),
    });
    sse.send('done', { read: readings.size, total: chosen.length });
  } catch (err) {
    if (!abort.signal.aborted) {
      sse.send('error', { error: err instanceof LLMError ? err.code : 'failed', message: err.message });
    }
  } finally {
    ticket.release();
    sse.end();
  }
}

/** Content types a vision model reads directly. Everything else is transcoded. */
const VISION_NATIVE = new Set(['image/png', 'image/jpeg', 'image/jpg']);
const VISION_EXT = { 'image/webp': '.webp', 'image/gif': '.gif', 'image/bmp': '.bmp' };

/**
 * The same bytes in a format a vision model can read.
 *
 * Returns the original on anything already readable, and on any conversion
 * failure — a missing ffmpeg must cost the vision pass and nothing else, the
 * same contract every other step here keeps.
 */
export async function visionBytes(buf, contentType) {
  const type = String(contentType ?? '').split(';')[0].trim().toLowerCase();
  if (!type || VISION_NATIVE.has(type)) return buf;
  const converted = await transcodeImage(buf, { suffix: VISION_EXT[type] ?? '' });
  if (!converted.ok) {
    console.warn(`[vision-tags] could not convert ${type} for the vision model: ${converted.message}`);
    return buf;
  }
  return converted.bytes;
}
