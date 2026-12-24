// Refine and the second pass.
import {
  candidates, config, inferenceQueue, lexicon, lexiconFor, llm, metrics, prompts, registry, storage, thirdPass,
  usageStats, visionTags,
} from './context.mjs';
import { simplePrompt } from '../h3-simple.mjs';
import { chooseModel } from '../llm.mjs';
import { applyPictureLabels } from '../picture-labels.mjs';
import { referenceAnalysisIdentity, reusableReferenceAnalysis } from '../refblueprint.mjs';
import { groupWarnings, referenceGroundingWarnings, resolveAutoControls } from '../references.mjs';
import { omitFor, parseSegments } from '../segments.mjs';
import { foldShotBriefs, repairCutTimes } from '../shots.mjs';
import { cutBackReferences, cutStrayFields, liftFields, readStory, storyBrief } from '../story.mjs';
import { pastedStyle, pasteStyle, stripStyle } from '../style.mjs';
import { keepAsWritten } from '../verbatim.mjs';
import { splitTags } from '../negative.mjs';
import { whoIs } from './access.mjs';
import { activeBlockFor, finishSegments, withKnownMode } from './generate.mjs';
import { GENERATE_BODY_LIMIT, openSSE, readBody, sendJSON } from './http.mjs';
import { samplingFor, writerNotInstalled } from './llm-helpers.mjs';
import { labelledImageParts, referenceImageParts, videoReferenceParts } from './pictures.mjs';
import { buildUserMessage, characterCanon } from './prompt-builder.mjs';

/**
 * The second pass, run on a result the person is already looking at.
 *
 * Asked for 31 Aug 2026 and designed as something that fires automatically on
 * a failed check. Built 4 Sep as a BUTTON instead, which is the owner's shape
 * and a better one: "you look at the first one, if it's good enough or gets
 * your mind in the state to edit it yourself then great, and if you don't like
 * it you can just hit it with a second pass." A pre-flight toggle asks for a
 * decision at the one moment nobody can make it.
 *
 * **Not Refine.** Refine appends an instruction to the brief and regenerates
 * from scratch; the model never sees what it wrote. This hands the draft back
 * to the model with the brief beside it and asks for an edit. Refine is for
 * "make it colder"; this is for "that is not your best work".
 *
 * Takes the segments from the client rather than re-reading a stored result,
 * because what is on screen is what the person is judging - they may have
 * loaded it out of session history, or undone back to it.
 */
/**
 * `{ simple_prompt }` for a `done` event, or nothing. Spread into the payload,
 * so a model without `simple_prompt` sends exactly what it sent before.
 */
/**
 * The system tail for Refine. Held in code rather than prompts/: it is the
 * mechanics of an edit, not a model's dialect, and the dialect rules are
 * still the system prompt in front of it.
 */
const REFINE_INSTRUCTION =
  'The person has read the prompt you wrote and wants one change. Make that change and only that change. ' +
  'Every segment, shot and line the request does not touch comes back exactly as it is, word for word. ' +
  'Where the change has to reach into something else - a later cut that moves, a timing that shifts - change only what it must. ' +
  'Return the whole prompt in the same segment format.';

const wordsOf = (v) => String(v).toLowerCase().match(/[\p{L}\p{N}]{3,}/gu) ?? [];

export function simpleField(model, controls, segments) {
  const text = simplePrompt(model, controls ?? {}, segments);
  return text ? { simple_prompt: text } : {};
}

export async function handleRevise(req, res) {
  let body;
  try {
    body = await readBody(req, GENERATE_BODY_LIMIT);
  } catch (err) {
    return sendJSON(res, err.statusCode ?? 400, { error: 'bad_request', message: err.message });
  }

  const model = registry.get(body.model);
  if (!model) {
    return sendJSON(res, 400, { error: 'unknown_model', message: `Unknown model "${body.model}".` });
  }
  body.controls = withKnownMode(model, body.controls);
  body.brief = foldShotBriefs(body.brief, body.controls ?? {});
  // Refine: the person names one change. Same call as the second pass, with
  // their request in place of second-pass.md - the model sees its draft and
  // edits it. Refine used to append the request to the brief and regenerate,
  // which is how "change shot 4" came back as a whole new prompt.
  const refineWith = typeof body.instruction === 'string' ? body.instruction.trim() : '';
  // Continue story: the NEXT part, written as a fresh draft whose brief is the
  // part already made plus what happens next (`instruction`, when given).
  // Not an edit of the draft: handed back as the model's own answer, the
  // h3-tuned 4B returned it word for word every time (12 Oct 2026), the same
  // thing Forge's continuity hit. As a brief it is something to build on.
  const continuing = body.continue === true;
  const instruction = continuing ? '' : refineWith ? REFINE_INSTRUCTION : prompts.secondPass();
  if (!continuing && !instruction) {
    return sendJSON(res, 503, {
      error: 'second_pass_unavailable',
      message: 'The second-pass instruction file is not loaded on this server.',
    });
  }
  const given = Array.isArray(body.segments) ? body.segments : [];
  if (!given.length) {
    return sendJSON(res, 400, { error: 'no_segments', message: 'Nothing to revise.' });
  }

  // Meta segments are the model's own commentary about its work - Reasoning,
  // What changed. Revising those would be asking it to re-justify rather than
  // re-write. `segments` minus `meta_segments` from the registry, never the
  // literal label "Positive prompt": only six of the ten models emit that, and
  // Krea2, Flux and LTX all call it something else.
  const metaLabels = new Set(model.meta_segments ?? []);
  const revisable = given.filter((seg) => seg?.label && !metaLabels.has(seg.label));
  if (!revisable.length) {
    return sendJSON(res, 400, {
      error: 'nothing_revisable',
      message: 'Every segment in that result is commentary rather than prompt.',
    });
  }

  const controls = resolveAutoControls(applyPictureLabels({ ...body.controls }));
  // A draft with a red dress and no "blue dress" had it changed by an earlier
  // Refine: the Custom box still says blue, and telling the model so, or
  // putting it back after, would undo that. MiniMax H3 keeps its own rules.
  if (body.instruction && !model.segment_fields) {
    const had = given.map((seg) => String(seg?.body ?? '')).join('\n').toLowerCase();
    const hadWords = new Set(wordsOf(had));
    const still = (box) => splitTags(box)
      .filter((t) => had.includes(t.toLowerCase()) || !hadWords.has(wordsOf(t).at(-1))).join(', ');
    for (const box of ['positive', 'negative']) if (controls[box]) controls[box] = still(controls[box]);
  }
  const prefs = storage.getPrefs(whoIs(req));
  const omitted = omitFor(model, prefs, registry.defaults);
  // What must come back. For an edit, never the commentary: the draft is
  // shown without it, so an answer in the draft's own shape failed with
  // "omitted required segment: Reasoning" every time that was switched on.
  // Allowed either way, and the old commentary is kept.
  const wanted = given.map((seg) => seg?.label)
    .filter((l) => l && !omitted.includes(l) && (continuing || !metaLabels.has(l)));
  // The same instructions the draft was written under: the person's own block
  // when they use one, else the shipped prompt with its list of segments.
  // h3 keeps the prompt its Refine and Continue were measured with.
  const activeBlock = model.segment_fields ? null : activeBlockFor(req, model);
  const system = activeBlock
    ? prompts.compose(activeBlock.body)
    : [prompts.get(model.key, controls.mode), model.segment_fields ? '' : prompts.segmentTail(model, wanted)]
        .filter(Boolean)
        .join('\n\n---\n\n');
  if (!system) {
    return sendJSON(res, 500, { error: 'prompt_unavailable', message: `No system prompt for ${model.key}.` });
  }
  const goneWriter = await writerNotInstalled(model, req);
  if (goneWriter) return sendJSON(res, 400, goneWriter);

  const sse = openSSE(req, res);
  const abort = new AbortController();
  // **res, not req.** Measured 5 Sep 2026 on the P40: when the client goes
  // away mid-generation, `res` emits 'close' and `req` does not — the request
  // stream has already ended, because its body was read in full before the
  // handler ever started. So this listener never fired, abort() was never
  // called, the upstream generation ran to completion on the GPU, and the
  // handler never reached the finally that releases the queue ticket.
  //
  // Reported as cancelling doing nothing: the person pressed Stop, then queued
  // behind their own abandoned job and waited out the rest of it.
  //
  // Firing on a NORMAL finish too is harmless — abort() after the work is done
  // is a no-op, and the ticket has already been released by then.
  res.on('close', () => abort.abort());

  // In the line like every other LLM job. Without a place in it a Refine ran on
  // top of whatever held the card, and nothing freed ComfyUI's memory first.
  const ticket = inferenceQueue.enqueue({ user: whoIs(req), model: model.key });
  ticket.onPosition((position) => {
    if (position > 0) sse.send('queued', { position });
  });

  try {
    if (!(await ticket.turn(abort.signal)) || sse.closed) return;
    sse.send('status', { state: 'revising' });

    // A pasted style comes off the draft and goes back on after, so the
    // revision neither rewrites it nor doubles it. See server/style.mjs.
    const styleBlock = pastedStyle(model, controls);
    const draft = revisable
      .map((seg) => `===SEGMENT: ${seg.label}===\n${stripStyle(String(seg.body ?? ''), styleBlock).trim()}`)
      .join('\n\n');

    // Everything the FIRST pass was given, or the revision is judging the
    // draft against a brief that never justified half of it.
    //
    // The bug this fixes, found before it bit: buildUserMessage takes six
    // arguments and this was passing three. So the second pass saw the brief
    // and the controls, but not the character canon, the standing instruction
    // or the candidate tags - and roughly half the tags in a character prompt
    // come from canon the server injected. second-pass.md tells the model to
    // cut "a detail that arrived with the vocabulary rather than from the
    // person", which is a precise description of canonical tags when you
    // cannot see the canon. It was set up to strip exactly the tags that make
    // a character prompt good, and to be confident about it.
    //
    // The lookup is a second call, and a cheap one: a hit is a sqlite read
    // against a 30-day cache, and the first pass warmed it seconds ago.
    const characterText = await characterCanon(model, body.brief ?? '', controls);
    const candidateText = [
      config.candidates?.enabled === true && model.tag_style
        ? candidates.block(body.brief ?? '', { variant: model.tag_style })
        : '',
      lexiconFor(model) ? lexicon.block(body.brief ?? '', { variant: model.tag_style }) : '',
    ]
      .filter(Boolean)
      .join('\n\n');

    const llmModel = chooseModel(model, prefs);
    usageStats.record(llmModel ?? llm.model);
    metrics.incGenerations(llmModel ?? llm.model);

    // The pictures again, on the same terms as the first pass. Not an
    // optimisation to skip: the second pass is told to cut "a detail that
    // arrived with the vocabulary rather than from the person", and a
    // revision that cannot see the reference cannot tell a detail that came
    // off the picture from one the model invented. That is the same shape of
    // bug as the missing arguments this call site already carries a note
    // about — the reviser judging the draft on less than the draft was
    // written from.
    //
    // Same lane split as the first pass. A revision of a video prompt that
    // cannot see the frame is the exact failure this paragraph is about, one
    // model type over.
    const refImages =
      model.type === 'video'
        ? videoReferenceParts(controls ?? {}, registry.defaults ?? {})
        : referenceImageParts(controls?.image_references ?? [], registry.defaults ?? {});
    const canLook =
      refImages.parts.length > 0 && (await visionTags.canSee(llmModel ?? llm.model)) !== false;

    // The reading the draft was written from, handed back by the client with
    // the segments it is asking about. Same argument as `segments` itself —
    // what is on screen is what the person is judging, and the reading that
    // produced it is part of that, not something to re-derive.
    //
    // This is also a user's rule about not stacking model passes on a visual
    // request. His case was a text-only pass that never saw the picture and
    // replaced a described pose with "the pose in the reference"; a pass
    // holding the reading cannot make that mistake, and re-reading the
    // pictures here would be a third call to arrive at what we already have.
    //
    // Absent — an older result, or a generation where the read did not
    // happen — falls back to the pictures, which is what this did before.
    //
    // And only with proof it still matches the current pictures (PR 7): a
    // reading's length is not that proof. Removing a Character card and
    // keeping a Pose card handed back the removed subject's reading, and the
    // reading being present kept the remaining picture off the call.
    const analysis = reusableReferenceAnalysis(model, body.brief, controls, registry.defaults ?? {});
    const carriesImage = canLook && !analysis;

    // The part so far is its longest prompt segment: the shots in h3, the one
    // paragraph in Wan and LTX. Definitions and summaries come back from the
    // pictures and the dialect rules on their own.
    const storyLabel = revisable.reduce((a, b) => (String(b.body ?? '').length > String(a.body ?? '').length ? b : a)).label;
    const storySoFar = String(revisable.find((seg) => seg.label === storyLabel)?.body ?? '').trim();
    // Only how the last part OPENED (who, where, the look) and how it ENDED,
    // as prose without shot markers or cut times. Handed the whole part, the
    // 4B and both 27Bs copied its shots back - with markers it read as a
    // template, and without them still as a story to retell (12 Oct 2026).
    const hadShots = /\[Shot \d+\]/.test(storySoFar);
    const blocks = (hadShots ? storySoFar.split(/\[Shot \d+\]/) : storySoFar.split(/\n\s*\n/))
      .map((b) => b.replace(/\bAt \d{1,2}:\d{2}(?:\.\d+)?,\s*/g, '').trim())
      .filter(Boolean);
    const storyContext = blocks.length > 1
      ? `It opened like this:\n${blocks[0]}\n\nAnd it ended like this:\n${blocks[blocks.length - 1]}`
      : `It went like this:\n${blocks[0] ?? ''}`;
    // A planned story: this part is told the idea and every part's line, how
    // part 1 introduced everyone, and how the last part ended.
    const planned = continuing ? readStory(body.story) : null;
    const firstBody = String(planned?.first.find((seg) => seg?.label === storyLabel)?.body ?? '').trim();
    const cleanBlocks = (value) => (/\[Shot \d+\]/.test(value) ? value.split(/\[Shot \d+\]/) : value.split(/\n\s*\n/))
      .map((b) => b.replace(/\bAt \d{1,2}:\d{2}(?:\.\d+)?,\s*/g, '').trim())
      .filter(Boolean);
    const userText = buildUserMessage(
      model,
      planned
        ? storyBrief({ ...planned, opened: cleanBlocks(firstBody)[0] ?? '', ended: blocks[blocks.length - 1] ?? '', hadShots })
        : continuing
        ? `The next part of a video. The part before it is already made. ${storyContext}\n\n` +
          'Write the part that comes after it. It starts where that one ended, with the same people, the same place and the same look, and shows: ' +
          (refineWith || 'what happens next - new action that moves the story on.') +
          (hadShots ? '\n\nThis part is its own clip: its shots number from 1 and its time starts at 00:00.' : '')
        : body.brief ?? '',
      controls,
      characterText,
      prefs.custom_instruction ?? '',
      candidateText,
      omitFor(model, prefs, registry.defaults),
      { carriesImage, referenceAnalysis: analysis, attachedLabels: refImages.labels ?? [] }
    );

    let text = '';
    for await (const ev of llm.stream({
      // The model's own dialect rules again, with the revision instruction
      // last - the ordering rule composition already follows, where the more
      // specific instruction gets the final word.
      system: continuing ? system : `${system}\n\n---\n\n${instruction}`,
      messages: [
        {
          role: 'user',
          content: carriesImage ? [{ type: 'text', text: userText }, ...labelledImageParts(refImages)] : userText,
        },
        ...(continuing ? [] : [
          { role: 'assistant', content: draft },
          { role: 'user', content: refineWith ? `Change this: ${refineWith}` : 'Revise it.' },
        ]),
      ],
      // Lower than a draft's. This is an edit, and the sampling that makes a
      // first attempt interesting makes a revision drift off the brief. A
      // continuation is not an edit: it is new writing, sampled like a draft.
      ...(continuing
        ? (({ temperature, top_p }) => ({ temperature, top_p }))(samplingFor(model, controls))
        : { temperature: 0.3 }),
      thinking: false,
      model: llmModel,
      timeoutMs: model.timeout_ms,
      contextLength: model.context_length,
      signal: abort.signal,
      mock: { model, brief: body.brief ?? '' },
    })) {
      if (ev.type === 'token') {
        text += ev.text ?? '';
        sse.send('token', { text: ev.text ?? '' });
      }
    }

    // Expect the model's WHOLE contract. Its system prompt tells it to emit
    // every segment and it does; asking for a subset made a correct answer
    // look like a violation on the first run of this.
    let parsed;
    try {
      // The draft it was given already excludes anything this account switched
      // off, so those labels are not in `given` — but the model's own prompt
      // file still lists them, and a second pass that helpfully adds the
      // Reasoning back would otherwise fail the whole revision as an unknown
      // segment. Allowed and dropped, exactly as in the first pass.
      parsed = parseSegments(continuing ? liftFields(text, model.segment_fields) : text, wanted, {
        discard: [...omitted, ...metaLabels],
        aliases: Object.fromEntries(Object.entries(model.segment_fields ?? {}).map(([label, field]) => [field, label])),
      });
    } catch (err) {
      // What came back instead, briefly: without it a failure here cannot be
      // told apart from a refusal, a prose answer or a truncated one.
      console.warn(`[${continuing ? 'continue' : refineWith ? 'refine' : 'second-pass'}] ${model.key}: unparseable (${err.message}), began: ${JSON.stringify(text.slice(0, 300))}`);
      sse.send('error', {
        code: 'unparseable',
        message: `The model's answer did not follow the segment format (${err.message}). Your prompt is unchanged - try again.`,
      });
      return sse.end();
    }

    if (parsed.refused) {
      sse.send('error', { code: 'refused', message: 'The model declined to write this. Your prompt is unchanged.' });
      return sse.end();
    }

    // Only swap in a segment that came back with content, and never a meta
    // one. A revision returning half the segments must not blank the other
    // half - the draft is a real answer and a partial rewrite is not.
    const out = cutStrayFields(given.map((seg) => {
      // A continuation's commentary is about the new part; the old part's
      // Reasoning would describe something else.
      if (continuing && metaLabels.has(seg.label)) {
        const next = parsed.segments.find((r) => r.label === seg.label)?.body;
        return { ...seg, body: typeof next === 'string' ? next.trim() : '' };
      }
      if (metaLabels.has(seg.label)) return seg;
      // Switched off: only ever the person's own box, whatever the model wrote.
      if (!model.segment_fields && omitted.includes(seg.label)) return seg;
      const next = parsed.segments.find((r) => r.label === seg.label)?.body;
      // "N/A" is how a first draft asks for the standard negative. Here one is
      // already standing, so it means: leave it.
      if (seg.label === 'Negative prompt' && /^n\/?a\.?$/i.test(String(next ?? '').trim())) return seg;
      return typeof next === 'string' && next.trim() ? { ...seg, body: next.trim() } : seg;
    }), model.segment_fields);
    if (planned) for (const seg of out) if (!metaLabels.has(seg.label)) seg.body = cutBackReferences(seg.body);
    if (model.segment_fields) {
      // The third pass, as on a first generation: a revision can write a fake
      // tag as easily as a draft can. Only on what was actually rewritten.
      for (const [i, seg] of out.entries()) {
        if (seg.label !== 'Positive prompt' || seg.body === given[i].body) continue;
        seg.body = thirdPass(model, seg.body, {
          brief: body.brief ?? '',
          spared: [controls.positive ?? '', ...(Array.isArray(controls.tags) ? controls.tags : [])],
        });
      }

      pasteStyle(model, controls, out);
    } else {
      // Asked for a change, the change wins: "make the dress red" must not get
      // the blue dress from the Custom box put back, nor "from below" the
      // picked "from above". Anything the request does not mention still is.
      const asked = new Set(wordsOf(refineWith));
      const unasked = (box) => splitTags(box).filter((t) => !wordsOf(t).some((w) => asked.has(w))).join(', ');
      const boxes = refineWith ? {
        ...controls,
        camera_angle: undefined, camera_shot: undefined, camera_light: undefined,
        positive: unasked(controls.positive), negative: unasked(controls.negative),
      } : controls;
      // The same clean-up as a first draft, on what was really rewritten. A
      // segment the model handed back as it was stays word for word.
      const untouched = (seg, i) =>
        seg.body === given[i].body || seg.body === stripStyle(String(given[i].body ?? ''), styleBlock).trim();
      const kept = out.map(untouched);
      const work = out.map((seg) => ({ ...seg }));
      // A negative that is switched off is only ever the person's own box.
      const finishing = work.filter((seg) => !omitted.includes(seg.label));
      finishSegments(
        model,
        { brief: [body.brief, refineWith].filter(Boolean).join(', '), controls: boxes },
        { segments: finishing, refused: false },
        sse,
        { draft: given.map((seg) => String(seg.body ?? '')) }
      );
      for (const [i, seg] of out.entries()) seg.body = kept[i] ? given[i].body : work[i].body;
      // Again, for a prompt that came back unchanged: a style just picked is
      // still missing from it. Never pasted twice.
      pasteStyle(model, controls, out);
      // Theirs, whatever the model did with it, in the segments that exist.
      keepAsWritten(model, boxes, [...out]);
    }

    // A rewrite can put a cut past the end too. See server/shots.mjs.
    {
      const moved = repairCutTimes(controls, out);
      if (moved.length) console.log(`[shots] ${model.key}: moved cut ${moved.map(([a, b]) => `${a} -> ${b}`).join(', ')}`);
    }

    const changed = out.filter((seg, i) => seg.body !== given[i].body).length;
    // The failure a continuation can have that an edit cannot: handing the
    // old part back. Advisory only, and measured on the story segment alone:
    // definitions and sound are meant to carry over, and counting them hid a
    // part whose shots were a straight copy.
    if (continuing) {
      const words = (text) => new Set(String(text ?? '').toLowerCase().match(/[a-z']+/g) ?? []);
      const a = words(storySoFar), b = words(out.find((seg) => seg.label === storyLabel)?.body);
      const shared = [...b].filter((w) => a.has(w)).length;
      if (shared / Math.max(1, new Set([...a, ...b]).size) > 0.75) {
        sse.send('warning', { message: 'This part reads almost the same as the last one. Say what happens next in the box and continue again.' });
      }
      // "The next part of a video" reads to the model as MiniMax's video
      // continuation task, which means editing a source <Video N>. With no
      // video attached it is a new clip, so the task type says so.
      const summary = out.find((seg) => seg.label === 'Summary');
      const hasVideo = (controls.references ?? []).some((ref) => ref?.kind === 'video');
      if (summary && !hasVideo) {
        summary.body = summary.body
          .replace(/\[video continuation \+ /g, '[')
          .replace(/ \+ video continuation\]/g, ']')
          .replace(/\[video continuation\]/g, '[reference generation]');
      }
    }
    console.log(`[${continuing ? 'continue' : refineWith ? 'refine' : 'second-pass'}] ${model.key}: ${changed} of ${revisable.length} segment(s) rewritten`);

    if (controls.mode === 'REF2VA') {
      const definitions = out.find((seg) => seg.label === 'Subject definitions')?.body;
      for (const message of groupWarnings(definitions, controls.references)) sse.send('warning', { message });
      for (const message of referenceGroundingWarnings(definitions, controls.references, controls.mode)) sse.send('warning', { message });
    }
    // Reassembled from the revision, never carried over: the Simple prompt is
    // the segments wrapped, so the old one would be the old draft. The mode was
    // resolved from "Auto detect" at the top of this handler.
    //
    // The reading goes back explicitly, empty when it was refused, so the page
    // cannot carry a rejected one forward into the next revision.
    sse.send('done', {
      segments: out,
      changed,
      reference_analysis: analysis,
      reference_analysis_identity: analysis
        ? referenceAnalysisIdentity(model, body.brief, controls.image_references ?? [], registry.defaults ?? {})
        : '',
      ...simpleField(model, controls, out),
    });
    sse.end();
  } catch (err) {
    // The draft stands, always. A failed second pass loses an improvement,
    // never the result the person already had.
    console.warn(`[second-pass] ${model.key}: failed — ${err.message}`);
    sse.send('error', { code: 'revise_failed', message: `${err.message}. Your prompt is unchanged.` });
    sse.end();
  } finally {
    ticket.release();
    sse.end();
  }
}
