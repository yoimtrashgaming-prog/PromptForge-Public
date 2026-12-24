// Finding people in a picture, and the cast list.
import { createHash } from 'node:crypto';
import {
  config, inferenceQueue, llm, prompts, registry, storage, usageStats, visionTags,
} from './context.mjs';
import { chooseModel, LLMError } from '../llm.mjs';
import { FIND_PEOPLE_PROMPT, parsePeople, pictureSize } from '../people-boxes.mjs';
import {
  applyPictureLabels, castLook, castUnit, describeMessage, describeUnits, labelledCast, sceneUnit,
} from '../picture-labels.mjs';
import { PICTURE_TEMPERATURE } from '../picture-readings.mjs';
import { resolveAutoControls } from '../references.mjs';
import { foldShotBriefs } from '../shots.mjs';
import { whoIs } from './access.mjs';
import { GENERATE_BODY_LIMIT, readBody, sendJSON } from './http.mjs';
import { readPictures, SENDABLE_IMAGE, withCrops } from './pictures.mjs';

/**
 * Find people: boxes round everyone in one picture, for the picture card's
 * people boxes (server/people-boxes.mjs). Asked of the model that reads this
 * model's pictures, so the boxes come from the same eyes as the reading.
 * Measured 13 Oct 2026: r4 boxed a five-girl band in 7s and a piggyback in
 * 5s, both right; Q4_K_P and Q6_K_P gave the same boxes, slower.
 */
export async function handlePeople(req, res) {
  let body;
  try {
    body = await readBody(req, GENERATE_BODY_LIMIT);
  } catch (err) {
    return sendJSON(res, err.statusCode ?? 400, { error: 'bad_request', message: err.message });
  }
  const target = registry.get(body.model);
  if (!target) return sendJSON(res, 400, { error: 'unknown_model', message: `Unknown model "${body.model}".` });
  const image = typeof body.image === 'string' && SENDABLE_IMAGE.test(body.image) ? body.image : null;
  if (!image) return sendJSON(res, 400, { error: 'no_image', message: 'Send the picture as a data URL.' });
  // A model named for boxing wins: on a 27B writer Find people took 103s, on
  // the 4B 2-4s. See people_boxes in config/server.yaml.
  const named = String(config.people_boxes?.model ?? '').trim();
  const model = named || (chooseModel(target, storage.getPrefs(whoIs(req))) ?? llm.model);
  if (!model) return sendJSON(res, 503, { error: 'no_model', message: 'No model is selected.' });
  if ((await visionTags.canSee(model)) === false) {
    return sendJSON(res, 503, { error: 'no_vision', message: `${model} cannot see pictures, so it cannot find people. Add the boxes yourself with Add character.` });
  }

  const abort = new AbortController();
  res.on('close', () => abort.abort());
  const ticket = inferenceQueue.enqueue({ user: whoIs(req), model, kind: 'people' });
  const started = Date.now();
  try {
    if (!(await ticket.turn(abort.signal))) return;
    usageStats.record(model);
    let text = '';
    for await (const ev of llm.stream({
      messages: [{ role: 'user', content: [{ type: 'image_url', image_url: { url: image } }, { type: 'text', text: FIND_PEOPLE_PROMPT }] }],
      model,
      temperature: 0,
      thinking: false,
      maxTokens: 1500,
      signal: abort.signal,
    })) {
      if (ev.type === 'token') text += ev.text ?? '';
    }
    const people = parsePeople(text, await pictureSize(image).catch(() => null));
    console.log(`[people] ${target.key}: ${people.length} found by ${model} in ${((Date.now() - started) / 1000).toFixed(1)}s`);
    if (!people.length) console.warn(`[people] ${target.key}: no boxes in the answer, began: ${JSON.stringify(text.slice(0, 200))}`);
    return sendJSON(res, 200, { people, model, ms: Date.now() - started });
  } catch (err) {
    if (abort.signal.aborted) return undefined;
    return sendJSON(res, 502, { error: err instanceof LLMError ? err.code : 'failed', message: `Finding people failed (${err.message}). Add the boxes yourself with Add character.` });
  } finally {
    ticket.release();
  }
}

/**
 * Which model reads h3's pictures - Cast cards, Scan, and the reads at
 * Generate: the person's `picture_llm` when they saved one, else the model
 * writing their prompts, which is the one usually already loaded (28 Oct
 * 2026, the owner's call). Find people keeps people_boxes.model.
 */
export function pictureModel(target, prefs) {
  return String(prefs?.picture_llm ?? '').trim() || (chooseModel(target, prefs) ?? llm.model);
}

/**
 * POST /api/cast — one character's card on the Cast list, read from all
 * their pictures (each from their people box, where they have one). Or,
 * with `subject` ("place", "style", "pose@N"), the card of the place, the
 * style or the pose in <Picture N>, read from its own pictures.
 *
 * Same body as a generation (model, brief, controls) plus `character`, the
 * number to read; `redo` reads again rather than answering from the cache.
 * The reader is the same one Generate runs for that character, with the same
 * message, so a card says what Generate would have read. Read by
 * pictureModel, as Generate's reads are. Answers { number, text, model, ms },
 * the look only: Retention's kept list is made from the card's text.
 */
export async function handleCast(req, res) {
  let body;
  try {
    body = await readBody(req, GENERATE_BODY_LIMIT);
  } catch (err) {
    return sendJSON(res, err.statusCode ?? 400, { error: 'bad_request', message: err.message });
  }
  const target = registry.get(body?.model);
  if (!target || target.type !== 'video') return sendJSON(res, 400, { error: 'bad_model', message: 'The Cast list is for h3 references.' });
  const system = prompts.pictureDescription();
  if (!system) return sendJSON(res, 503, { error: 'describe_off', message: 'Picture descriptions are switched off on this server.' });
  // A character by number, or since 14 Oct 2026 the place, the style or the
  // pose in a picture: `subject` "place", "style" or "pose@N"; since 28 Oct
  // a General picture, "general@N".
  const subject = typeof body.subject === 'string' ? body.subject : null;
  const number = Number(body.character);
  if (!subject && (!Number.isInteger(number) || number < 1)) return sendJSON(res, 400, { error: 'bad_character', message: 'Say which character to read.' });
  const what = !subject ? `Character ${number}` : subject === 'place' ? 'the place' : subject === 'style' ? 'the style' : subject.startsWith('general@') ? 'the reference' : 'the pose';
  const brief = foldShotBriefs(String(body.brief ?? ''), body.controls ?? {});
  const controls = resolveAutoControls(applyPictureLabels({ ...(body.controls ?? {}), picture_labels: true }));
  const cast = labelledCast(controls.references ?? []);
  const found = subject ? sceneUnit(cast, describeUnits(cast), subject) : castUnit(cast, describeUnits(cast), number);
  if (!found || !found.unit.refs.some((r) => r?.image)) {
    return sendJSON(res, 404, { error: 'not_shown', message: subject
      ? `No picture shows ${what} to read. Write its description yourself.`
      : `No picture shows Character ${number} so that they can be read on their own. Write their description yourself.` });
  }
  // See pictureModel. Until 28 Oct 2026 this borrowed people_boxes.model,
  // the 4B that Find people boxes on: fast, but a 4B trained to write h3
  // prompts, not to read pictures.
  const llmModel = pictureModel(target, storage.getPrefs(whoIs(req)));
  if (!llmModel) return sendJSON(res, 503, { error: 'no_model', message: 'No model is selected.' });
  if ((await visionTags.canSee(llmModel)) === false) {
    return sendJSON(res, 503, { error: 'no_vision', message: `${llmModel} cannot see pictures. Write the description yourself.` });
  }

  const abort = new AbortController();
  res.on('close', () => abort.abort());
  const ticket = inferenceQueue.enqueue({ user: whoIs(req), model: llmModel, kind: 'cast' });
  const started = Date.now();
  const warnings = [];
  try {
    if (!(await ticket.turn(abort.signal))) return;
    usageStats.record(llmModel);
    // The role carries the message's hash, as at Generate, so the two share the cache.
    const describe = (u) => describeMessage(u, brief);
    const asked = (u) => createHash('sha256').update(system).update('\0').update(describe(u)).digest('hex').slice(0, 8);
    const [unit] = await withCrops([{ ...found.unit, role: `${found.unit.role}:${asked(found.unit)}` }]);
    const read = await readPictures({
      model: target,
      llmModel,
      units: [unit],
      system,
      signal: abort.signal,
      sse: { send: (ev, data) => { if (ev === 'warning') warnings.push(data.message); } },
      message: describe,
      maxTokens: 240,
      useGiven: false,
      keyOf: (u) => u.tag,
      force: body.redo === true,
      temperature: body.redo === true ? 0.5 : PICTURE_TEMPERATURE,
    });
    const text = castLook(read.get(unit.tag), found);
    console.log(`[cast] ${target.key}: ${what} read by ${llmModel} in ${((Date.now() - started) / 1000).toFixed(1)}s, ${text.length} chars`);
    if (!text) {
      return sendJSON(res, 502, { error: 'no_reading', message: warnings[0] ?? `${llmModel} did not come back with a description. Press ${subject ? 'Scan picture' : 'Scan people'} on its picture to try again, or write it yourself.` });
    }
    return sendJSON(res, 200, { number: subject ? null : number, subject, text, model: llmModel, ms: Date.now() - started });
  } catch (err) {
    if (abort.signal.aborted) return undefined;
    return sendJSON(res, 502, { error: err instanceof LLMError ? err.code : 'failed', message: `Reading ${what} failed (${err.message}).` });
  } finally {
    ticket.release();
  }
}
