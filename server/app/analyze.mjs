// Media Analysis, captions, reference reading and the Layout Studio's Rewrite.
import { readFileSync } from 'node:fs';
import path from 'node:path';
import {
  charCast, inferenceQueue, llm, metrics, prompts, registry, ROOT, storage, taggers, tags,
  usageStats, visionTags,
} from './context.mjs';
import {
  captionInstructions, captionRequest, closestTag, finishCaption, loadCaptionStyles, loadLoraTypes,
  parseExclude,
} from '../captions.mjs';
import { rewriteMessages } from '../layout.mjs';
import { chooseModel, LLMError } from '../llm.mjs';
import { probeMedia, sampleFrames } from '../media.mjs';
import { mayCaption, whoIs } from './access.mjs';
import { openSSE, readBody, readRawBody, sendJSON } from './http.mjs';
import { resolveChatModel } from './llm-helpers.mjs';
import { visionBytes } from './pictures.mjs';

/**
 * The vision cross-check for one analyze result, or null when it does not apply.
 *
 * Which model gets asked is the person's own `prompt_llm`, not a separate
 * captioner — the same model that will write the prompt is the one that looks
 * at the reference. That is the whole reason this is cheap: no second set of
 * weights, nothing extra resident, and a config edit moves both at once.
 *
 * **`vision !== true` skips, so unknown is treated as no.** capabilitiesFor()
 * reports null when /api/show could not be read, and sending an image to a
 * model that might not be able to see it is not a guess worth making — it
 * costs a slow round trip to get back something unparseable.
 */
async function refineWithVision(req, buf, contentType, result) {
  if (!visionTags.enabled) return null;
  const model = chooseModel(undefined, storage.getPrefs(whoIs(req))) ?? llm.model;
  if (!model) return null;
  try {
    // Asked of the vision backend itself — see visionTags.canSee. This used to
    // consult llm.catalog(), which polls whichever backend GENERATES prompts,
    // and on 1 Sep 2026 that became llama.cpp while the picture still goes to
    // Ollama. llama-swap reports null capabilities, `null !== true` read as
    // "cannot see", and this pass stopped running entirely for three days
    // without one line in the log to say so.
    //
    // Only an explicit `false` stops it now. `null` is "the backend did not
    // say", and the right response to not knowing is to try: refine() already
    // answers null on every failure, so a model that genuinely cannot see
    // costs one failed call and the tagger's list stands.
    if ((await visionTags.canSee(model)) === false) return null;
    // Counted like a generation. This one goes to Ollama rather than the
    // prompt backend, and it is real load on a real model — a 27B kept purely
    // because reference analysis leans on it should not read as unused.
    usageStats.record(model);
    metrics.incGenerations(model);
    // The picture has to be in a format the vision model can actually read,
    // and until 7 Sep 2026 the raw upload went straight out.
    //
    // `image/webp` is in `allowed_image_types` and always has been. The
    // TAGGER survives it because decode() falls back to ffmpeg when jimp
    // refuses — and jimp refuses outright, "Mime type image/webp does not
    // support decoding". This pass had no such fallback, so a webp reached
    // Ollama as bytes it could not decode, the model answered the single
    // word UNAVAILABLE exactly as reference-vision.md instructs it to, and
    // parseDecision correctly returned null. Every layer behaved, and the
    // net effect was that the vision pass silently never ran on a webp
    // while looking identical to a model that had nothing to add.
    //
    // Found by running an actual .webp screenshot through it. Three earlier
    // runs used .jpg and all three passed.
    const readable = await visionBytes(buf, contentType);
    const out = await visionTags.refine(readable, { model, general: result.general });
    if (!out) return null;
    return {
      ...result,
      general: out.tags,
      // Reported rather than silent. What the pass changed is the only way to
      // judge whether the confidence floor in config is the right one, and
      // this project's rule is that an unmeasured number stays visible until
      // it is measured.
      vision: {
        model: out.model,
        added: out.added,
        dropped: out.dropped,
        rejected: out.rejected,
        refused: out.refused,
        took_ms: out.took_ms,
      },
    };
  } catch (err) {
    console.warn(`[vision-tags] ${err.message}`);
    return null;
  }
}

/**
 * Read one reference image with the LLM instead of the taggers.
 *
 * The other arm of `reference_analysis` — see server/visiontags.mjs. Returns
 * the tagger-shaped result on success, or a REASON on failure, and the reason
 * is the point: this arm can fail in four ways that all look identical from
 * the outside, and the card says which one happened rather than quietly
 * showing tagger output under a preference that says LLM.
 *
 * Never throws. The caller falls back to the taggers on anything but success.
 */
async function readReferenceWithLLM(req, buf, contentType) {
  if (!visionTags.describeEnabled) {
    return { ok: false, reason: 'the LLM reader is switched off on this server' };
  }
  // The model the person writes prompts with, not a separate captioner —
  // the owner's call, 7 Sep 2026. Same three-source rule as generation, so
  // "the one that's selected" means the one in the picker.
  const model = chooseModel(undefined, storage.getPrefs(whoIs(req))) ?? llm.model;
  if (!model) return { ok: false, reason: 'no model is selected' };

  try {
    // Asked of the backend that will be shown the picture, which is not
    // necessarily the one generating prompts — see visionTags.canSee, and
    // reference_vision.base_url in config/server.yaml. Three answers: false
    // is a model that cannot see, null is a backend that did not say.
    const seen = await visionTags.canSee(model);
    if (seen === false) {
      return { ok: false, reason: `${model} cannot see images` };
    }
    // Counted like a generation. This is real load on a real model, and one
    // kept purely because people read references with it should not read as
    // unused in the admin panel.
    usageStats.record(model);
    metrics.incGenerations(model);
    // webp reaches a vision model as bytes it cannot decode unless this
    // converts it first — the trap documented on refineWithVision, and it
    // costs this arm the entire reference rather than one cross-check.
    const readable = await visionBytes(buf, contentType);
    const out = await visionTags.describe(readable, { model });
    if (!out.ok) {
      // describe() names what went wrong. The one thing it cannot know is
      // that /api/show 404'd on the way in — `seen === null` — and on this
      // box that has a common cause worth naming: llama-swap serves models
      // Ollama has never heard of, and the picker offers them.
      return {
        ok: false,
        reason:
          seen === null && /could not be reached/.test(out.reason)
            ? `${out.reason} — the vision backend may not have that model`
            : out.reason,
      };
    }
    return {
      ok: true,
      result: {
        tagger: 'llm',
        model: out.model,
        // Ratings are the tagger's explicit/questionable/general call. The
        // model was not asked for one and inventing a field it did not answer
        // would be worse than the empty list the frontend already handles.
        ratings: [],
        character: out.character,
        general: out.general,
        // Reported for the same reason the cross-check reports its own: what
        // the tag check threw away is the only evidence for whether the
        // instruction file is working, and this project's rule is that the
        // number stays visible until it is measured.
        llm: { model: out.model, rejected: out.rejected, took_ms: out.took_ms },
      },
    };
  } catch (err) {
    return { ok: false, reason: err.message };
  }
}

/**
 * POST /api/analyze — tag one image.
 *
 * The image is the raw request body, with the tagger and thresholds in the
 * query string. The spec's endpoint list says "tagger selection in body",
 * but base64-in-JSON would inflate a 20MB upload to 27MB and then ask
 * JSON.parse to chew through it. Raw bytes plus query params is the boring
 * version and costs no dependency.
 */
export async function handleAnalyze(req, res, url) {
  const limits = taggers.info().limits;
  const maxMb = limits.max_image_mb;

  let buf;
  try {
    // Read one megabyte past the limit so an oversized upload is rejected
    // with the real limit named rather than a generic socket error.
    buf = await readRawBody(req, (maxMb + 1) * 1024 * 1024);
  } catch {
    return sendJSON(res, 413, {
      error: 'image_too_large',
      message: `Image exceeds the ${maxMb} MB limit.`,
    });
  }

  const check = taggers.validateUpload({
    bytes: buf.length,
    contentType: req.headers['content-type'],
  });
  if (!check.ok) {
    const status = check.code === 'unsupported_type' ? 415 : check.code === 'image_too_large' ? 413 : 400;
    return sendJSON(res, status, { error: check.code, message: check.message });
  }

  const num = (name) => {
    const raw = url.searchParams.get(name);
    if (raw == null || raw === '') return undefined;
    const n = Number(raw);
    return Number.isFinite(n) && n >= 0 && n <= 1 ? n : undefined;
  };

  try {
    // tagger=all: the reference taggers together (animetimm leading, WD EVA02
    // adding what it lacks), merged by server/tagmerge.mjs the same way a
    // reference picture is. Added to Tab 3 on 22 Sep 2026: on two test
    // pictures WD was sure of restrained, demon_girl, fangs and gradient_hair
    // where animetimm alone missed them.
    const tagger = url.searchParams.get('tagger') ?? undefined;
    const opts = {
      generalThreshold: num('general_threshold'),
      characterThreshold: num('character_threshold'),
      // So the ffmpeg fallback can name the input format rather than making
      // ffmpeg sniff it — see decode() in server/taggers.mjs.
      contentType: req.headers['content-type'],
    };
    const result = tagger === 'all'
      ? await taggers.analyzeForReference(buf, opts)
      : await taggers.analyze(buf, { tagger, ...opts });
    // Then, when the person's own model can see, show it the picture and let
    // it settle the list. Additive and never blocking: refineWithVision
    // answers null for every failure — disabled, sightless model, timeout,
    // unparseable reply — and the tagger's result goes out unchanged, which
    // is what this endpoint did before 29 Aug 2026.
    const refined = await refineWithVision(req, buf, req.headers['content-type'], result);
    return sendJSON(res, 200, refined ?? result);
  } catch (err) {
    if (err.code === 'tagger_unavailable') {
      return sendJSON(res, 503, { error: 'tagger_unavailable', message: err.message });
    }
    // A corrupt or truncated image lands here. Name it rather than 500ing.
    return sendJSON(res, 422, {
      error: 'analysis_failed',
      message: `Could not analyse the image: ${err.message}`,
    });
  }
}

/**
 * Describe an H3 reference — still, video, or audio clip.
 *
 * Deliberately NOT folded into /api/analyze. That endpoint is Tab 3's image
 * analysis and its allowlist is stills; teaching it video would mean Tab 3
 * silently accepting a file it has no feature for. Two endpoints, two
 * allowlists, and the one place they overlap — tagging pixels — is a call
 * into the same tagger.
 *
 * What comes back depends on what went in:
 *
 *   image  the tagger's own result, exactly as Tab 3 gets it
 *   video  ffmpeg samples frames from inside the clip, the tagger reads them,
 *          and the tags are merged; plus duration and whether it has sound
 *   audio  metadata only. Nothing on this box listens to audio, and saying so
 *          beats inventing traits for it
 *
 * Every failure path returns 200 with `described: false` and a reason rather
 * than an error status. The row is usable by hand the moment it appears — the
 * description is a convenience, and a red error on an upload that worked would
 * be a lie about what happened.
 */
/**
 * The read-back behind the Analyze button. Streams prose, parses nothing.
 *
 * The model that will write the prompt looks at the picture and says what it
 * sees, what matches the role it was given, what it intends to ignore and
 * where it is unsure. The person reads that and fixes the role, the fidelity
 * or the note before spending a generation — which is the whole point of it,
 * and the reason it is not another way to produce tags.
 *
 * **Parameterised by the same three controls generation uses.** Role,
 * fidelity and note come off the card and go into the question. A read-back
 * generated under one role and displayed beside another confirms nothing, so
 * the browser drops it the moment any of the three changes — see the
 * invalidation in web/app.js. This side has no way to enforce that and does
 * not try; it echoes all three back in the `started` event so the panel can
 * label what it is showing.
 *
 * Queued like a generation, because it is one: same card, same weights, and
 * an unqueued read-back would land on top of somebody's prompt.
 */
export async function handleReferenceReadback(req, res, url) {
  const limits = taggers.info().limits;
  const contentType = String(req.headers['content-type'] ?? '').split(';')[0].trim().toLowerCase();
  if (!limits.allowed_image_types.includes(contentType)) {
    return sendJSON(res, 415, {
      error: 'unsupported_type',
      message: `${contentType || 'that file'} cannot be read. Accepted: ${limits.allowed_image_types.join(', ')}`,
    });
  }

  const instructions = prompts.referenceAnalysis();
  if (!instructions) {
    return sendJSON(res, 503, {
      error: 'no_instructions',
      message: 'The reading instructions are not on this box, so Analyze is switched off.',
    });
  }

  let buf;
  try {
    buf = await readRawBody(req, (limits.max_image_mb ?? 20) * 1024 * 1024);
  } catch (err) {
    return sendJSON(res, err.statusCode === 413 ? 413 : 400, {
      error: err.statusCode === 413 ? 'too_large' : 'unreadable',
      message: err.statusCode === 413 ? `Over the ${limits.max_image_mb} MB limit.` : 'Could not read the upload.',
    });
  }

  const model = chooseModel(undefined, storage.getPrefs(whoIs(req))) ?? llm.model;
  if (!model) {
    return sendJSON(res, 503, { error: 'no_model', message: 'No model is selected.' });
  }
  // Only an explicit `false` stops it, for the reason written on
  // refineWithVision: `null` is a backend that did not answer, and the right
  // response to not knowing is to try and let the failure be specific.
  if ((await visionTags.canSee(model)) === false) {
    return sendJSON(res, 503, {
      error: 'no_vision',
      message: `${model} cannot see images. Pick one that can, or say what to take from it in the note.`,
    });
  }

  const roles = registry.defaults?.image_reference_roles ?? {};
  const fidelities = registry.defaults?.reference_fidelity ?? {};
  const roleKey = roles[url.searchParams.get('role')]
    ? url.searchParams.get('role')
    : (registry.defaults?.default_image_reference_role ?? Object.keys(roles)[0]);
  const fidelityKey = fidelities[url.searchParams.get('fidelity')]
    ? url.searchParams.get('fidelity')
    : (registry.defaults?.default_reference_fidelity ?? Object.keys(fidelities)[0]);
  const note = String(url.searchParams.get('note') ?? '').trim().slice(0, 2000);

  const role = roles[roleKey] ?? {};
  const fidelity = fidelities[fidelityKey] ?? {};

  // The role's own label and rule, straight off the registry, so a reworded
  // role rewords this question without a code edit — the same property
  // server/imagerefs.mjs relies on for the lines it writes.
  const question = [
    `This picture is a ${(role.label ?? roleKey).toUpperCase()} reference.`,
    role.rule ? `What that role covers: ${role.rule}` : null,
    `How closely the user wants it followed: ${fidelity.label ?? fidelityKey}${fidelity.rule ? ` — ${fidelity.rule}` : ''}`,
    note ? `\nWhat they said to take from it, in their own words:\n"${note}"` : null,
    '\nRead it back to them.',
  ].filter(Boolean).join('\n');

  let readable;
  try {
    // Same conversion the other two arms make. A webp reaches a vision model
    // as bytes it cannot decode, and the failure looks like a model with
    // nothing to say — see the note on refineWithVision.
    readable = await visionBytes(buf, contentType);
  } catch (err) {
    return sendJSON(res, 422, {
      error: 'unreadable_image',
      message: `Could not convert that picture for the model (${err.message}).`,
    });
  }

  const sse = openSSE(req, res);
  const abort = new AbortController();
  // res, not req — the disconnect trap documented on the chat route. Without
  // it a cancelled read-back keeps the card busy and the queue blocked.
  res.on('close', () => abort.abort());

  const ticket = inferenceQueue.enqueue({ user: whoIs(req), model, kind: 'reference_readback' });
  ticket.onPosition((position) => {
    if (position > 0) sse.send('queued', { position });
  });

  try {
    if (!(await ticket.turn(abort.signal)) || sse.closed) return;

    sse.send('started', { model, role: roleKey, fidelity: fidelityKey, note });
    usageStats.record(model);
    metrics.incGenerations(model);

    for await (const ev of llm.stream({
      system: instructions,
      messages: [
        {
          role: 'user',
          content: [
            { type: 'text', text: question },
            {
              type: 'image_url',
              image_url: { url: `data:image/png;base64,${readable.toString('base64')}` },
            },
          ],
        },
      ],
      model,
      // A reading task, not a writing one — the same 0.2 the other two arms
      // use, and the creativity presets have no business here.
      temperature: 0.2,
      // Off, and not optional. Measured on the P40 8 Sep 2026 on the
      // non-streaming arm: left on, the whole token budget went to
      // reasoning_content and the reply came back empty in 74s.
      thinking: false,
      signal: abort.signal,
    })) {
      if (ev.type === 'token') sse.send('token', { text: ev.text });
      else if (ev.type === 'usage') sse.send('usage', ev.usage);
    }
    sse.send('done', {});
  } catch (err) {
    if (!abort.signal.aborted) {
      sse.send('error', {
        error: err instanceof LLMError ? err.code : 'failed',
        message: err.message,
      });
    }
  } finally {
    ticket.release();
    sse.end();
  }
}

/**
 * POST /api/analyze/describe — Image Analysis' "Describe it" (22 Sep 2026).
 *
 * The owner wanted tags AND natural language from one picture, either or
 * both. Tags come from the CPU taggers as before; this is the words, from the
 * vision model people already write prompts with - not ToriiGate, which was
 * tried in this tab on 21 Aug and named Frieren "Leafa". The tagger's tags are
 * passed in (?tags=a,b,c) so the model can also say what they missed or got
 * wrong. Same shape as handleReferenceReadback: raw image body, queued like a
 * generation, streamed as SSE. Instructions: prompts/analysis/describe.md.
 */
export async function handleAnalyzeDescribe(req, res, url) {
  const limits = taggers.info().limits;
  const contentType = String(req.headers['content-type'] ?? '').split(';')[0].trim().toLowerCase();
  if (!limits.allowed_image_types.includes(contentType)) {
    return sendJSON(res, 415, {
      error: 'unsupported_type',
      message: `${contentType || 'that file'} cannot be read. Accepted: ${limits.allowed_image_types.join(', ')}`,
    });
  }

  let instructions = null;
  try {
    instructions = readFileSync(path.join(ROOT, 'prompts', 'analysis', 'describe.md'), 'utf8').trim();
  } catch { /* reported below */ }
  if (!instructions) {
    return sendJSON(res, 503, {
      error: 'no_instructions',
      message: 'prompts/analysis/describe.md is missing, so Describe is switched off.',
    });
  }

  let buf;
  try {
    buf = await readRawBody(req, (limits.max_image_mb ?? 20) * 1024 * 1024);
  } catch (err) {
    return sendJSON(res, err.statusCode === 413 ? 413 : 400, {
      error: err.statusCode === 413 ? 'too_large' : 'unreadable',
      message: err.statusCode === 413 ? `Over the ${limits.max_image_mb} MB limit.` : 'Could not read the upload.',
    });
  }

  // The tab's own picker (26 Sep 2026), so models can be compared on one
  // picture without changing the model that writes prompts. Absent means
  // "whatever writes my prompts", which is how it worked before.
  let model;
  const wanted = url.searchParams.get('model');
  if (wanted) {
    const picked = await resolveChatModel(wanted);
    if (picked.error) return sendJSON(res, 400, picked.error);
    model = picked.model;
  } else {
    model = chooseModel(undefined, storage.getPrefs(whoIs(req))) ?? llm.model;
  }
  if (!model) {
    return sendJSON(res, 503, { error: 'no_model', message: 'No model is selected.' });
  }
  if ((await visionTags.canSee(model)) === false) {
    return sendJSON(res, 503, {
      error: 'no_vision',
      message: `${model} cannot see images. Pick one marked vision.`,
    });
  }
  // Sampling from the tab, clamped; absent keeps the old 0.2 and no penalty.
  const numberParam = (name, lo, hi, fallback) => {
    const v = Number(url.searchParams.get(name));
    return url.searchParams.has(name) && Number.isFinite(v) ? Math.min(hi, Math.max(lo, v)) : fallback;
  };
  const describeTemperature = numberParam('temperature', 0, 1.5, 0.2);
  const describePenalty = numberParam('presence_penalty', 0, 2, 0);

  // NOT called `tags`: that name is the tag database, and shadowing it made
  // the check at the end quietly pass every invented tag. Caught on the P40.
  const tagList = String(url.searchParams.get('tags') ?? '')
    .split(',')
    .map((t) => t.trim())
    .filter(Boolean)
    .slice(0, 200);
  // The cast of any series the tagger recognised a character from, so the
  // model can name the others by eye rather than from memory. Prototyped on
  // the P40 22 Sep 2026: without it the model described Aura and could not
  // name her; with it, it named her with the exact tag.
  const cast = charCast.castFor(tagList);
  const castBlock = cast.length
    ? cast.map((s) => [
        `Characters from ${s.series}, with how they usually look:`,
        ...s.cast.map((c) => `- ${c.tag}: ${c.look.join(', ')}`),
      ].join('\n')).join('\n\n') +
      '\n\nIf anyone in the picture is one of these characters, name them with that exact tag. ' +
      'Go by what you can see; do not pick one just because it is on the list.\n\n'
    : '';
  const question = tagList.length
    ? `The tagger found these tags:\n${tagList.join(', ')}\n\n${castBlock}Describe the picture.`
    : 'No tags were found for this picture. Describe it, and list the main tags it should have under Missed.';

  let readable;
  try {
    readable = await visionBytes(buf, contentType);
  } catch (err) {
    return sendJSON(res, 422, {
      error: 'unreadable_image',
      message: `Could not convert that picture for the model (${err.message}).`,
    });
  }

  const sse = openSSE(req, res);
  const abort = new AbortController();
  res.on('close', () => abort.abort());

  const ticket = inferenceQueue.enqueue({ user: whoIs(req), model, kind: 'describe' });
  ticket.onPosition((position) => {
    if (position > 0) sse.send('queued', { position });
  });

  try {
    if (!(await ticket.turn(abort.signal)) || sse.closed) return;
    sse.send('started', { model, cast: cast.map((s) => ({ series: s.series, characters: s.cast.length })) });
    let written = '';
    usageStats.record(model);
    metrics.incGenerations(model);

    for await (const ev of llm.stream({
      system: instructions,
      messages: [
        {
          role: 'user',
          content: [
            { type: 'text', text: question },
            { type: 'image_url', image_url: { url: `data:image/png;base64,${readable.toString('base64')}` } },
          ],
        },
      ],
      model,
      // A reading task: low temperature, thinking off (it spent the whole
      // budget reasoning on the read-back route, measured 8 Sep 2026).
      // Both adjustable from the tab since 26 Sep 2026: at 0.2 with no
      // penalty the 4B vision models repeat whole sentences, and Qwen's own
      // advice for Qwen3-VL is 0.7 with a presence penalty of 1.5.
      temperature: describeTemperature,
      ...(describePenalty ? { presence_penalty: describePenalty } : {}),
      thinking: false,
      signal: abort.signal,
    })) {
      if (ev.type === 'token') { written += ev.text; sse.send('token', { text: ev.text }); }
      else if (ev.type === 'usage') sse.send('usage', ev.usage);
    }
    // Every tag it suggested, checked against the tag database before anyone
    // copies it. The model invents plausible ones - `scale_tail`, `glossy_skin`
    // - and a tag danbooru does not have is a tag the image model was never
    // trained on. Checked here rather than given to the model as a tool: the
    // database is right here, and a tool round costs another whole pass.
    const missedBlock =
      /(?:^|\n)\s*-?\s*Missed:(.*(?:\n(?!\s*-?\s*(?:Doubtful|Description|Characters):).*)*)/i.exec(written)?.[1] ?? '';
    // Backticked tags when it marked them - its explanations in brackets
    // are prose, not tags - else the plain comma list.
    const candidates = /`/.test(missedBlock)
      ? [...missedBlock.matchAll(/`([^`]+)`/g)].map((m) => m[1])
      : missedBlock.split(/[,\n]/);
    const suggested = [...new Set(
      candidates
        .map((s) => s.trim().toLowerCase().replace(/^[-*\s]+/, '').replace(/[.\s]+$/, '').replace(/\s+/g, '_'))
        .filter((s) => /^[a-z0-9][a-z0-9_()'.-]{1,60}$/.test(s) && !/^(?:none|nothing)$/.test(s))
    )];
    const unknown = suggested.filter((t) => tags.loaded && tags.postCount(t) === 0);
    sse.send('done', { suggested, unknown });
  } catch (err) {
    if (!abort.signal.aborted) {
      sse.send('error', { error: err instanceof LLMError ? err.code : 'failed', message: err.message });
    }
  } finally {
    ticket.release();
    sse.end();
  }
}

/**
 * POST /api/caption — one LoRA training caption (17 Oct 2026).
 *
 * Same shape as Describe above: raw image body, options in the query string,
 * queued like a generation, streamed as SSE. The style (config/captions.yaml)
 * names the instruction file under prompts/captions/; the trigger word,
 * "Don't include" and tag spelling are applied in server/captions.mjs after
 * the model answers, so they hold whatever the model did. `done` carries the
 * finished caption; `token` events are the raw reply, for the progress view.
 */
// The MOSS Layout Studio's Rewrite: one section of the layout rewritten with
// the whole scene as context, answered as the studio's own engine answered —
// JSON { text }. The instruction is the studio's, in the file the registry
// names. See server/layout.mjs.
export async function handleMossAssist(req, res) {
  const model = registry.all().find((m) => m.layout_rewrite_prompt);
  if (!model) return sendJSON(res, 404, { error: 'not_found', message: 'No model has a Layout Studio.' });
  let body;
  try {
    body = await readBody(req, 2 * 1024 * 1024);
  } catch {
    return sendJSON(res, 400, { error: 'unreadable', message: 'Could not read the request.' });
  }
  let messages;
  try {
    messages = rewriteMessages(readFileSync(path.join(ROOT, model.layout_rewrite_prompt), 'utf8'), body);
  } catch (err) {
    return sendJSON(res, 400, { error: 'bad_request', message: err.message });
  }
  const llmModel = chooseModel(model, storage.getPrefs(whoIs(req))) ?? llm.model;
  if (!llmModel) return sendJSON(res, 503, { error: 'no_model', message: 'No model is selected.' });

  const abort = new AbortController();
  res.on('close', () => abort.abort());
  const ticket = inferenceQueue.enqueue({ user: whoIs(req), model: llmModel, kind: 'layout-rewrite' });
  try {
    if (!(await ticket.turn(abort.signal))) return;
    usageStats.record(llmModel);
    metrics.incGenerations(llmModel);
    let text = '';
    for await (const ev of llm.stream({
      system: messages.system,
      messages: [{ role: 'user', content: messages.user }],
      model: llmModel,
      // The studio's own settings.
      temperature: 0.25,
      maxTokens: 1200,
      thinking: false,
      signal: abort.signal,
    })) {
      if (ev.type === 'token') text += ev.text;
    }
    text = text.trim();
    if (!text) return sendJSON(res, 502, { error: 'empty', message: 'The model returned an empty prompt.' });
    return sendJSON(res, 200, { text });
  } catch (err) {
    if (abort.signal.aborted) return;
    return sendJSON(res, 502, { error: err instanceof LLMError ? err.code : 'failed', message: err.message });
  } finally {
    ticket.release();
  }
}

export async function handleCaption(req, res, url) {
  // First, before the upload is read: a refused request should not get to
  // send twenty megabytes.
  if (!mayCaption(req)) {
    return sendJSON(res, 403, {
      error: 'forbidden',
      message: 'That needs the "caption" permission, which the owner grants per account.',
    });
  }
  const limits = taggers.info().limits;
  const contentType = String(req.headers['content-type'] ?? '').split(';')[0].trim().toLowerCase();
  if (!limits.allowed_image_types.includes(contentType)) {
    return sendJSON(res, 415, {
      error: 'unsupported_type',
      message: `${contentType || 'that file'} cannot be read. Accepted: ${limits.allowed_image_types.join(', ')}`,
    });
  }

  let style;
  try {
    style = loadCaptionStyles(ROOT).find((s) => s.id === url.searchParams.get('style'));
  } catch (err) {
    return sendJSON(res, 500, { error: 'caption_styles', message: `config/captions.yaml could not be read: ${err.message}` });
  }
  if (!style) return sendJSON(res, 400, { error: 'unknown_style', message: 'Pick a caption style.' });

  // What the LoRA is for (18 Oct 2026): the trigger word carries what the type
  // names, and the type's own instruction file says what to leave out. An
  // unknown or missing type falls back to the first one in config.
  const loraTypes = loadLoraTypes(ROOT);
  const loraType = loraTypes.find((t) => t.id === url.searchParams.get('type')) ?? loraTypes[0] ?? null;
  const type = loraType?.id ?? 'character';

  const instructions = captionInstructions(ROOT, style, loraType?.id);
  if (!instructions) {
    return sendJSON(res, 503, {
      error: 'no_instructions',
      message: `prompts/${style.prompt} is missing, so ${style.label} captions are switched off.`,
    });
  }

  let buf;
  try {
    buf = await readRawBody(req, (limits.max_image_mb ?? 20) * 1024 * 1024);
  } catch (err) {
    return sendJSON(res, err.statusCode === 413 ? 413 : 400, {
      error: err.statusCode === 413 ? 'too_large' : 'unreadable',
      message: err.statusCode === 413 ? `Over the ${limits.max_image_mb} MB limit.` : 'Could not read the upload.',
    });
  }

  // The view's own "Written by"; absent means whatever writes my prompts.
  let model;
  const wanted = url.searchParams.get('model');
  if (wanted) {
    const picked = await resolveChatModel(wanted);
    if (picked.error) return sendJSON(res, 400, picked.error);
    model = picked.model;
  } else {
    model = chooseModel(undefined, storage.getPrefs(whoIs(req))) ?? llm.model;
  }
  if (!model) return sendJSON(res, 503, { error: 'no_model', message: 'No model is selected.' });
  if ((await visionTags.canSee(model)) === false) {
    return sendJSON(res, 503, { error: 'no_vision', message: `${model} cannot see images. Pick one marked vision.` });
  }

  const trigger = String(url.searchParams.get('trigger') ?? '').trim().slice(0, 100);
  const exclude = parseExclude(url.searchParams.get('exclude'));
  const tagList = String(url.searchParams.get('tags') ?? '')
    .split(',')
    .map((t) => t.trim())
    .filter(Boolean)
    .slice(0, 200);
  const length = url.searchParams.get('length') ?? undefined;

  let readable;
  try {
    readable = await visionBytes(buf, contentType);
  } catch (err) {
    return sendJSON(res, 422, { error: 'unreadable_image', message: `Could not convert that picture for the model (${err.message}).` });
  }

  const sse = openSSE(req, res);
  const abort = new AbortController();
  res.on('close', () => abort.abort());

  const ticket = inferenceQueue.enqueue({ user: whoIs(req), model, kind: 'caption' });
  ticket.onPosition((position) => {
    if (position > 0) sse.send('queued', { position });
  });

  try {
    if (!(await ticket.turn(abort.signal)) || sse.closed) return;
    sse.send('started', { model, style: style.id });
    let written = '';
    usageStats.record(model);
    metrics.incGenerations(model);
    for await (const ev of llm.stream({
      system: instructions,
      messages: [
        {
          role: 'user',
          content: [
            { type: 'text', text: captionRequest(style, { tags: tagList, exclude, trigger, typeLabel: loraType?.label }) },
            { type: 'image_url', image_url: { url: `data:image/png;base64,${readable.toString('base64')}` } },
          ],
        },
      ],
      model,
      // A reading task, like Describe: low temperature, thinking off. MOSS's
      // guide recommends thinking ON for its recaptioner; not done here yet,
      // because it multiplies the time per picture and that is the owner's call.
      temperature: 0.3,
      presence_penalty: 0.5,
      thinking: false,
      signal: abort.signal,
    })) {
      if (ev.type === 'token') { written += ev.text; sse.send('token', { text: ev.text }); }
      else if (ev.type === 'usage') sse.send('usage', ev.usage);
    }
    let finished;
    try {
      finished = finishCaption(style, written, {
        trigger, exclude, length, type,
        resolve: tags.loaded ? (t) => closestTag(t, { postCount: tags.postCount, aliasTarget: tags.aliasTarget }) : null,
      });
    } catch (err) {
      sse.send('error', { error: err.code ?? 'unparseable', message: err.message, raw: written });
      return;
    }
    // Tags danbooru has never seen, reported rather than removed: a rare
    // real tag and an invented one look the same from here.
    const meta = new Set((style.meta_tags ?? []).map((t) => t.toLowerCase()));
    const unknown = (finished.tags ?? []).filter((t) =>
      !t.startsWith('@') && !meta.has(t) && tags.loaded && tags.postCount(t.replace(/ /g, '_')) === 0);
    sse.send('done', { ...finished, unknown, model });
  } catch (err) {
    if (!abort.signal.aborted) {
      sse.send('error', { error: err instanceof LLMError ? err.code : 'failed', message: err.message });
    }
  } finally {
    ticket.release();
    sse.end();
  }
}

export async function handleReferenceAnalysis(req, res, url) {
  const limits = taggers.info().limits;
  const contentType = String(req.headers['content-type'] ?? '').split(';')[0].trim().toLowerCase();

  const lane = limits.allowed_image_types.includes(contentType)
    ? 'image'
    : limits.allowed_video_types.includes(contentType)
      ? 'video'
      : limits.allowed_audio_types.includes(contentType)
        ? 'audio'
        : null;

  if (!lane) {
    const every = [
      ...limits.allowed_image_types,
      ...limits.allowed_video_types,
      ...limits.allowed_audio_types,
    ];
    return sendJSON(res, 415, {
      error: 'unsupported_type',
      message: `${contentType || 'That file'} is not accepted. Allowed: ${every.join(', ')}.`,
    });
  }

  const maxMb =
    lane === 'image' ? limits.max_image_mb : lane === 'video' ? limits.max_video_mb : limits.max_audio_mb;

  let buf;
  try {
    buf = await readRawBody(req, (maxMb + 1) * 1024 * 1024);
  } catch {
    return sendJSON(res, 413, {
      error: 'file_too_large',
      message: `That ${lane} exceeds the ${maxMb} MB limit.`,
    });
  }
  if (buf.length > maxMb * 1024 * 1024) {
    return sendJSON(res, 413, {
      error: 'file_too_large',
      message: `That ${lane} is ${(buf.length / 1048576).toFixed(1)} MB. The limit is ${maxMb} MB.`,
    });
  }
  if (!buf.length) {
    return sendJSON(res, 400, { error: 'empty_file', message: 'No data was received.' });
  }

  // `type` is passed only on the still path. Sampled video frames arrive here
  // as JPEG regardless of the container they came out of, so handing them the
  // request's `video/mp4` would tell the ffmpeg fallback in decode() to write
  // `.mp4` on a JPEG — harmless today, since jimp reads JPEG and the fallback
  // never runs, but wrong in a way that would be maddening to find later.
  // analyzeForReference, not analyze: a reference image is read by every
  // tagger in config's `reference_taggers` and merged, at that file's lower
  // floor. The argument for both is there — the role filter throws away every
  // class the role cannot use before the model sees any of it, so recall is
  // nearly free here in a way it is not on Tab 3.
  //
  // An explicit ?tagger= still wins, so the picker keeps working and a
  // single-tagger answer stays one query string away.
  const picked = url.searchParams.get('tagger');
  const tag = async (bytes, type) =>
    picked
      ? taggers.analyze(bytes, { tagger: picked, ...(type ? { contentType: type } : {}) })
      : taggers.analyzeForReference(bytes, { ...(type ? { contentType: type } : {}) });

  try {
    if (lane === 'image') {
      // Who reads this picture — the CPU taggers, or the model this person
      // writes prompts with. One or the other, never both: they produce the
      // same shape of list from the same image, and merging them is the
      // cross-check, which is a different feature with its own switch.
      //
      // The choice is the person's because it is a judgement about the
      // picture in front of them. The taggers know a fixed vocabulary very
      // well and cannot see — animetimm is the only thing on this box that
      // identified Frieren — while a model that can see finds the layer no
      // tagger scores: light direction, framing, surface state. Measured 7
      // Sep 2026 on a Hinata photograph, the tagger pair returned two pose
      // tags and zero lighting tags, so three of the six roles had nothing
      // to work with; dropping the floor 7.6x did not fix it, because the
      // tags are not under the line — the tagger does not see that layer.
      //
      // What the LLM costs is the reason it is not the default: 19-56s warm
      // and 137s cold of GPU time on the P40, competing with prompt
      // generation for the card, against about four seconds of a CPU that is
      // otherwise idle.
      //
      // An explicit ?tagger= still wins over both, so the probe scripts and
      // the picker keep working.
      const wanted =
        url.searchParams.get('read_by') ??
        storage.getPrefs(whoIs(req))?.reference_analysis ??
        'taggers';

      let fallback = null;
      if (!picked && wanted === 'llm') {
        const read = await readReferenceWithLLM(req, buf, contentType);
        if (read.ok) {
          return sendJSON(res, 200, { kind: 'image', described: true, read_by: 'llm', ...read.result });
        }
        // Falls back rather than failing — a reference card with tags on it
        // beats an error — but the card SAYS the taggers read it and why.
        // Silently serving tagger output under a preference that says LLM is
        // the failure this whole route has been bitten by twice.
        fallback = read.reason;
        console.warn(`[reference] LLM read fell back to the taggers: ${read.reason}`);
      }

      const result = await tag(buf, contentType);
      return sendJSON(res, 200, {
        kind: 'image',
        described: true,
        read_by: 'taggers',
        ...(fallback ? { fell_back_from: 'llm', fallback_reason: fallback } : {}),
        ...result,
      });
    }

    const suffix = EXT_FOR_TYPE[contentType] ?? '';
    const probe = await probeMedia(buf, { suffix });

    if (lane === 'audio') {
      return sendJSON(res, 200, {
        kind: 'audio',
        described: false,
        // Not a failure. There is no audio model on this box and the official
        // guide's audio roles — timbre, delivery, beat, ambience — are
        // judgements a tagger would not make anyway.
        reason: probe.ok
          ? 'Audio is not described automatically. Say what it is being referenced for.'
          : probe.message,
        duration_seconds: probe.ok ? probe.duration_seconds : null,
      });
    }

    // video
    if (!probe.ok) {
      return sendJSON(res, 200, { kind: 'video', described: false, reason: probe.message });
    }
    if (!probe.has_video) {
      // An .mp4 carrying only an audio stream is a real thing people upload.
      // Treat it as what it is rather than failing to find frames in it.
      return sendJSON(res, 200, {
        kind: 'video',
        described: false,
        reason: 'That file has no video stream — it is audio in a video container.',
        duration_seconds: probe.duration_seconds,
        has_audio: probe.has_audio,
        has_video: false,
      });
    }

    const sampled = await sampleFrames(buf, {
      count: REFERENCE_FRAME_SAMPLES,
      duration: probe.duration_seconds,
      suffix,
      maxSide: REFERENCE_FRAME_MAX_SIDE,
    });
    if (!sampled.ok) {
      return sendJSON(res, 200, {
        kind: 'video',
        described: false,
        reason: sampled.message,
        duration_seconds: probe.duration_seconds,
        has_audio: probe.has_audio,
        has_video: true,
      });
    }

    // The frames themselves, back to the browser (11 Nov 2026). Until then
    // they were tagged and thrown away, so the prompt writer only ever got a
    // <Video N> line and some tags: it never saw the clip. The tile keeps
    // these and sends them with Generate, where the picture reader looks at
    // them and says what the clip shows (readClips).
    const frames = sampled.frames.map((f) => ({ at_seconds: f.at_seconds, image: `data:image/jpeg;base64,${f.bytes.toString('base64')}` }));

    // Tag every frame and merge, keeping each tag's best confidence. A tag
    // that appears in one frame of three is still in the clip — this is a
    // reference, not a classification, and the person edits the list anyway.
    // Merging on max rather than mean is what makes a brief action visible.
    const best = new Map();
    let taggerName = null;
    let taggerDown = null;
    for (const frame of sampled.frames) {
      let result;
      try {
        result = await tag(frame.bytes);
      } catch (err) {
        // The frames still go back: the model can look at them without tags.
        if (err.code === 'tagger_unavailable') { taggerDown = err.message; break; }
        // One unreadable frame must not lose the other two.
        continue;
      }
      taggerName = result.model ?? taggerName;
      for (const group of ['character', 'general']) {
        for (const t of result[group] ?? []) {
          const prev = best.get(t.tag);
          if (!prev || t.confidence > prev.confidence) best.set(t.tag, { ...t, group });
        }
      }
    }

    const merged = [...best.values()].sort((a, b) => b.confidence - a.confidence);
    return sendJSON(res, 200, {
      kind: 'video',
      described: Boolean(merged.length),
      reason: merged.length ? null
        : taggerDown ? `The tagger is not available (${taggerDown}). The model will still look at the clip's frames.`
        : 'Nothing was detected in the sampled frames.',
      model: taggerName,
      character: merged.filter((t) => t.group === 'character'),
      general: merged.filter((t) => t.group === 'general'),
      duration_seconds: probe.duration_seconds,
      has_audio: probe.has_audio,
      has_video: true,
      sampled_at: sampled.frames.map((f) => f.at_seconds),
      frames,
    });
  } catch (err) {
    if (err.code === 'tagger_unavailable') {
      return sendJSON(res, 503, { error: 'tagger_unavailable', message: err.message });
    }
    return sendJSON(res, 422, {
      error: 'analysis_failed',
      message: `Could not read that ${lane}: ${err.message}`,
    });
  }
}

// How many frames to pull out of a video reference. Three is enough to catch
// a change of shot in a short clip without spending three times the CPU on a
// tagger that already takes a second or two per image, on a box that is also
// holding an LLM.
const REFERENCE_FRAME_SAMPLES = 3;
// The longer side of those frames, for the model that looks at them. The
// tagger resizes to 448 anyway, so it loses nothing.
const REFERENCE_FRAME_MAX_SIDE = 768;

// ffprobe and ffmpeg both sniff content, but a container extension makes them
// far more reliable about it — a headerless .webm written as `input` with no
// suffix is a common way to get "invalid data found".
const EXT_FOR_TYPE = {
  'video/mp4': '.mp4',
  'video/webm': '.webm',
  'video/quicktime': '.mov',
  'audio/mpeg': '.mp3',
  'audio/wav': '.wav',
  'audio/ogg': '.ogg',
  'audio/mp4': '.m4a',
  'audio/flac': '.flac',
};
