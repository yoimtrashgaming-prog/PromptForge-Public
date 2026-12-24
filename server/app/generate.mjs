// Writing a prompt.
import { createHash, randomUUID } from 'node:crypto';
import { readFileSync } from 'node:fs';
import path from 'node:path';
import {
  candidates, config, guidance, inferenceQueue, lexicon, lexiconFor, llm, llmErrorMessage, metrics,
  prompts, registry, ROOT, storage, tags, thirdPass, toolbox, usageStats, visionTags,
} from './context.mjs';
import { stripAspect } from '../aspect.mjs';
import {
  directorBlocks, directorKeyframes, expectedSegments, fixDirectorSeams, segmentsOutsideMode,
} from '../director.mjs';
import { tidyLayout } from '../layout.mjs';
import { chooseModel, ERR, LLMError } from '../llm.mjs';
import { musicOnlyWhenAsked } from '../music.mjs';
import { capExtras, cleanNegative, ensureDefaults } from '../negative.mjs';
import { escapeLiteralParens } from '../parens.mjs';
import {
  applyPictureLabels, characterCards, framedBrief, framedCastLines, givenCast, labelledCast,
  promptMode, usesLabels,
} from '../picture-labels.mjs';
import { readingLines, readingUnits } from '../picture-readings.mjs';
import { cleanPositive, detailLabelTags } from '../positive.mjs';
import { referenceAnalysisIdentity, referenceLabelLeaks } from '../refblueprint.mjs';
import {
  PICTURE_CONTEXT_READER, pictureHintLines, pictureHintUnits, pictureObservationMessage,
} from '../reference-hints.mjs';
import { groupWarnings, referenceGroundingWarnings, resolveAutoControls } from '../references.mjs';
import { omitFor, SegmentParseError, segmentPlan, SegmentStream } from '../segments.mjs';
import { foldShotBriefs, repairCutTimes, shotCountWarning } from '../shots.mjs';
import { pasteStyle } from '../style.mjs';
import { spaceUnderscores } from '../tagspacing.mjs';
import { keepAsWritten } from '../verbatim.mjs';
import { whoIs } from './access.mjs';
import { GENERATE_BODY_LIMIT, openSSE, readBody, sendJSON } from './http.mjs';
import {
  MODEL_LOADING_MAX_WAIT_MS, MODEL_LOADING_RETRY_MS, samplingFor, sleep, toolArgsForBackend,
  toolsFor, writerNotInstalled,
} from './llm-helpers.mjs';
import { pictureModel } from './people.mjs';
import {
  labelledImageParts, readClips, readKeyframes, readPictures, referenceImageParts,
  runReferenceBlueprint, videoReferenceParts,
} from './pictures.mjs';
import { buildUserMessage, characterCanon, ControlError, lengthFor, tokenBudget } from './prompt-builder.mjs';
import { simpleField } from './revise.mjs';

/**
 * Whether this generation is written in passes - `passes` in the registry
 * (MOSS at Detail 10, 4 Nov 2026) - and the prompt files it needs, or null for
 * the ordinary single call. Passes write prose for one segment, so anything
 * else this request wants - another segment, a tag line, a hand-set length,
 * a tool round - keeps the single call that knows how to do it.
 */
function passesFor(model, controls, required, maxLength, tools) {
  const p = model.passes;
  if (!p?.stops?.length || tools || maxLength) return null;
  if (!(p.detail ?? []).includes(Number(controls?.detail))) return null;
  if (p.modes?.length && !p.modes.includes(controls?.mode ?? model.default_mode)) return null;
  if (required.length !== 1 || required[0] !== p.segment) return null;
  const read = (rel) => {
    try { return readFileSync(path.join(ROOT, rel), 'utf8'); } catch { return null; }
  };
  const plan = read(p.plan_prompt);
  const part = read(p.part_prompt);
  if (!plan || !part) {
    console.warn(`[passes] ${model.key}: prompt file missing (${p.plan_prompt}, ${p.part_prompt}) - one pass instead`);
    return null;
  }
  return { ...p, plan, part };
}

const fillTemplate = (tpl, vars) => tpl.replace(/\{(\w+)\}/g, (m, k) => (k in vars ? vars[k] : m));

/**
 * Write one segment in passes: one call plans what is visible at each stop,
 * then one call per stop writes its paragraph. Every call carries the same
 * system prompt and user turn as the single call would - brief, canon,
 * pictures, controls, the detail rule - with the pass's own instruction
 * appended, so passes change how the prompt is written, never what it is
 * written from. Resolves the prose, or null when the plan came back unusable
 * (the caller then makes the single call).
 */
async function writeInPasses(mp, { system, content, run, sse, signal, model }) {
  let phase = { state: 'planning' };
  const ask = async (instruction) => {
    const userContent = Array.isArray(content)
      ? [...content, { type: 'text', text: instruction }]
      : `${content}\n\n---\n\n${instruction}`;
    let out = '';
    for await (const ev of llm.stream({ ...run, system, messages: [{ role: 'user', content: userContent }], signal })) {
      if (ev.type === 'token') out += ev.text;
      else if (ev.type === 'loading') sse.send('status', { state: 'model_loading' });
      else if (ev.type === 'loaded') sse.send('status', phase);
    }
    return out;
  };
  // What a paragraph call answers with, minus what the format around it adds:
  // a segment marker, a code fence, a heading line naming the stop.
  const clean = (text) =>
    text
      .replace(/===SEGMENT:[^=]*===/g, '')
      .replace(/^```\w*|```$/gm, '')
      .replace(/^\s*(#+\s.*|\*\*[^*]+\*\*:?)\s*\n/, '')
      .trim();

  sse.send('status', phase);
  const route = mp.stops.map((s) => `- ${s.key}: ${s.about}`).join('\n');
  const raw = await ask(fillTemplate(mp.plan, { route }));
  let items;
  try {
    items = JSON.parse(raw.slice(raw.indexOf('{'), raw.lastIndexOf('}') + 1));
  } catch {
    console.warn(`[passes] ${model.key}: the plan was not JSON - one pass instead`);
    return null;
  }
  const stops = mp.stops.filter((s) => Array.isArray(items?.[s.key]) && items[s.key].length);
  if (!stops.length) return null;
  const plan = JSON.stringify(Object.fromEntries(stops.map((s) => [s.key, items[s.key]])), null, 1);

  const parts = [];
  for (const [i, s] of stops.entries()) {
    phase = { state: 'writing_part', done: i, total: stops.length };
    sse.send('status', phase);
    const text = clean(await ask(fillTemplate(mp.part, {
      plan,
      so_far: parts.join('\n\n') || '(nothing yet)',
      stop: s.key,
      about: s.about,
      items: items[s.key].join(', '),
      length: s.length ?? 'About 150-300 words of continuous present-tense prose: shape, material, colour, wear, placement, and how the light falls on each thing.',
    })));
    if (text) parts.push(text);
  }
  console.log(`[passes] ${model.key}: ${stops.length} stops, ${parts.join(' ').split(/\s+/).length} words`);
  return parts.join('\n\n');
}

/**
 * A format this model no longer offers becomes its default one. A tab left
 * open or a prompt loaded from history can still name it, and an unknown mode
 * otherwise falls back to every segment and every format's file at once.
 */
export const withKnownMode = (model, controls) =>
  controls?.mode && model.modes?.length && !model.modes.includes(controls.mode)
    ? { ...controls, mode: model.default_mode ?? model.modes[0] }
    : controls;

/**
 * Everything code does to a finished answer before the person sees it: the
 * comma tidy, leaked settings, tag spelling, invented and repeated tags, the
 * negative's floor and cap, literal brackets, the pasted style and the
 * person's own boxes. In one place since 24 Dec 2026: Refine, Second pass and
 * Continue ran almost none of it, so a refined prompt could lose the custom
 * negative or a trigger word that the boxes promise to keep.
 *
 * Edits `result.segments` in place.
 *
 * `draft`: the texts being revised, or null on a first draft. What was already
 * in them was asked for once and stays, and a negative is not topped up or cut:
 * the person may have asked for exactly that change.
 */
export function finishSegments(model, body, result, sse, { draft = null } = {}) {
  // Two mechanical defects, cleaned before the panel ever sees them: a tag
  // repeated in the negative, and a tag the user asked FOR appearing in the
  // negative. Both are rules the prompt files already state — see
  // server/negative.mjs for the real output that prompted this. Nothing
  // about length or tag choice is touched; that is judgement, and judgement
  // lives in prompts/.
  // The aspect ratio, when it leaked out of the controls and into the
  // prompt. Measured: "2:3 Portrait" arriving as a `2:3_portrait` tag. The
  // control line now says these are settings rather than content, which
  // helps and does not suffice - same split as the negative cleanup, where
  // rules the prompt files already state get enforced mechanically.
  // Repeated commas are noise, not emphasis. From circlestone-labs'
  // community guide for Anima (civitai article 30800): "In DiT models, the
  // TE tokenizer turns these constructions into garbage tokens ... You are
  // literally forcing the text encoder to go blind right in the middle of
  // your prompt. Strictly use ONE comma and ONE space."
  //
  // In code rather than in a prompt file, because it is a character
  // substitution with a decidable rule — the same argument server/parens.mjs
  // settled, where teaching it in prose scored 1 of 3. Safe on prose
  // dialects too: nobody wants ",,," in a Krea2 paragraph either.
  for (const seg of result.segments) {
    const tidied = seg.body
      .replace(/[ 	]*,(?:[ 	]*,)+/g, ',')
      // Not before a closing quote or a digit: `"Wait," she says` and
      // `1,000` are already right, and a space there split LTX dialogue
      // into `"You're late, " his voice` (20 Oct 2026).
      .replace(/,(?=[^\s"'”’\d])/g, ', ')
      .replace(/[ 	]{2,}/g, ' ')
      .replace(/\s+,/g, ',');
    if (tidied !== seg.body) seg.body = tidied;
  }

  // The seams between LTX Director's pieces, which only exist because the
  // node joins them and the model cannot see the joined result. Same
  // argument as the comma tidy above: a character-level rule with one
  // decidable answer, against a join whose exact shape is quoted in
  // server/director.mjs. It changes the first and last characters of a
  // fragment and reads none of the prose.
  //
  // After the comma tidy, so a fragment that arrives as ", , crouched" has
  // already been reduced to one comma before this strips it.
  {
    const fixed = fixDirectorSeams(model, body.controls ?? {}, result.segments);
    if (fixed.length) {
      console.log(`[director] ${model.key}: fixed the join punctuation on ${fixed.join(', ')}`);
    }
  }

  // A score only when the brief asked for music. See server/music.mjs.
  if (musicOnlyWhenAsked(model, body.brief, result.segments)) {
    console.log(`[music] ${model.key}: the brief asked for no music, so Music is N/A`);
  }

  // Cuts that cannot play are moved, then the number of shots picked is
  // checked: the model can still miss it. See server/shots.mjs.
  {
    const moved = repairCutTimes(body.controls ?? {}, result.segments);
    if (moved.length) console.log(`[shots] ${model.key}: moved cut ${moved.map(([a, b]) => `${a} -> ${b}`).join(', ')}`);
    const message = shotCountWarning(body.controls ?? {}, result.segments);
    if (message) sse.send('warning', { message });
  }

  // Layout JSON: fixed fields, boxes inside the canvas. See server/layout.mjs.
  {
    const message = tidyLayout(model, body.controls, result.segments);
    if (message) sse.send('warning', { message });
  }

  // "N/A" is not a ratio, so there is nothing that could have leaked and
  // nothing to strip. Running the stripper on it would build match patterns
  // out of the letters N and A, which is exactly the kind of thing
  // server/aspect.mjs warns against — it must never edit what the person
  // wrote.
  if (body.controls?.aspect_ratio && body.controls.aspect_ratio !== 'N/A') {
    for (const seg of result.segments) {
      if (!/^(Positive prompt|Enhanced prompt|Enhanced paragraph)$/.test(seg.label)) continue;
      const { body: cleaned, removed } = stripAspect(seg.body, body.controls.aspect_ratio, {
        // Never touch what the person typed themselves.
        protectedText: [
          body.controls.positive ?? '',
          ...(Array.isArray(body.controls.tags) ? body.controls.tags : []),
          body.brief ?? '',
        ],
      });
      if (removed.length) {
        seg.body = cleaned;
        console.log(`[aspect] removed leaked ratio from ${model.key}: ${removed.join(', ')}`);
      }
    }
  }

  // Spaces, not underscores, on a model whose tag_style says so: the model
  // writes `best_quality` from habit whatever it is told. First, so every
  // later pass reads the tags as they will be shown. See server/tagspacing.mjs.
  if (model.tag_style === 'space') {
    for (const seg of result.segments) {
      if (seg.label !== 'Positive prompt' && seg.label !== 'Negative prompt') continue;
      const { text: spaced, changed } = spaceUnderscores(seg.body, [
        body.controls?.positive ?? '',
        body.controls?.negative ?? '',
        ...(Array.isArray(body.controls?.tags) ? body.controls.tags : []),
        // A LoRA trigger typed in the brief (`mychar_v2`): written with an
        // underscore and no danbooru tag, so the underscore is part of it.
        ...(draft ?? []),
        ...(tags.loaded ? (String(body.brief ?? '').match(/[\w-]*_[\w-]+/g) ?? []).filter((t) => !tags.postCount(t)) : []),
      ]);
      if (changed) {
        seg.body = spaced;
        console.log(`[spacing] ${model.key}: ${changed} tag(s) respelled with spaces in ${seg.label}`);
      }
    }
  }

  // The third pass: every tag checked against the database and a user's
  // lexicon, and a labelled Anima v5 prompt joined into its one line. Before
  // cleanPositive, which does not know the labels. The brief is context for
  // the lexicon but NOT spared: a fake tag is as dead in Anima when the
  // person's own sentence suggested it.
  for (const seg of result.segments) {
    if (seg.label !== 'Positive prompt') continue;
    seg.body = thirdPass(model, seg.body, {
      brief: body.brief ?? '',
      spared: [
        body.controls?.positive ?? '',
        ...(Array.isArray(body.controls?.tags) ? body.controls.tags : []),
        ...(draft ?? []),
      ],
    });
  }

  // Before the negative pass, because cleanNegative compares against the
  // positive and should be reading the tidied one.
  for (const seg of result.segments) {
    if (seg.label !== 'Positive prompt') continue;
    const cleaned = cleanPositive(seg.body, {
      // Same gate as the negative: booru models only, and skipped entirely
      // when the tag database is not loaded, which is normal on a fresh
      // checkout. Without it the invented-tag check is simply not run and
      // deduplication still happens.
      known: model.tag_style && tags.loaded ? (t) => tags.postCount(t) > 0 : null,
      protected: [
        body.controls?.positive ?? '',
        ...(Array.isArray(body.controls?.tags) ? body.controls.tags : []),
        body.brief ?? '',
        ...(draft ?? []),
      ],
      // The detail level's own name written back as a tag ("standard
      // detail", 12 Nov 2026). Only exact items; a sentence is never touched.
      leaked: detailLabelTags(model.detail_levels),
    });
    const { duplicates, invented, leaked } = cleaned.removed;
    if (duplicates.length || invented.length || leaked.length) {
      seg.body = cleaned.cleaned;
      // Logged rather than silent, for the same reason the negative is: a
      // model doing this constantly is a prompt-file signal and should be
      // visible without anyone diffing output by hand.
      const parts = [];
      if (duplicates.length) parts.push(`${duplicates.length} duplicate(s)`);
      if (invented.length) parts.push(`invented ${invented.join(', ')}`);
      if (leaked.length) parts.push(`setting names ${leaked.join(', ')}`);
      console.log(`[positive] ${model.key}: removed ${parts.join(', ')}`);
    }
  }

  for (const seg of result.segments) {
    if (seg.label !== 'Negative prompt') continue;
    const positives = [
      result.segments.find((s2) => s2.label === 'Positive prompt')?.body ?? '',
      ...(Array.isArray(body.controls?.tags) ? body.controls.tags : []),
    ];
    const cleaned = cleanNegative(seg.body, positives, {
      // Only booru models: their negative is a tag lookup, so a tag the
      // database has never heard of cannot steer them. Prose negatives are
      // not tag lists and must not be filtered against danbooru. Skipped
      // entirely when the tag database is not loaded, which is a normal
      // state on a fresh checkout.
      known: model.tag_style && tags.loaded ? (t) => tags.postCount(t) > 0 : null,
      // Config and user input are never second-guessed.
      protected: [model.negative_defaults ?? '', body.controls?.negative ?? ''],
    });
    const { duplicates, contradictions } = cleaned.removed;
    const { unknown } = cleaned.noted;
    if (duplicates.length || contradictions.length) {
      // Logged rather than silent: if a model starts doing this constantly
      // that is a prompt-file signal, and it should be visible without
      // anyone diffing output by hand.
      const parts = [];
      if (duplicates.length) parts.push(`${duplicates.length} duplicate(s)`);
      if (contradictions.length) {
        parts.push(`${contradictions.length} contradicting the positive (${contradictions.join(', ')})`);
      }
      console.warn(`[negative] ${model.key}: dropped ${parts.join('; ')}`);
    }
    // Separate line and a different verb, because these were KEPT. Reported
    // because a model inventing a lot of vocabulary at once is worth seeing;
    // not removed, because danbooru's label set is not the vocabulary of what
    // a community checkpoint understands. See server/negative.mjs.
    if (unknown.length) {
      console.log(
        `[negative] ${model.key}: kept ${unknown.length} not in danbooru (${unknown.join(', ')})`
      );
    }

    seg.body = cleaned.text;
    if (draft) continue;

    // And put back the registry defaults the model left out. cleanNegative
    // removes; this adds, and the asymmetry is deliberate — see
    // server/negative.mjs. Measured on the 9B: pony dropped score_6/5/4
    // entirely on 6 of 6 runs, and rewriting pony.md's wording only moved
    // that to 2 of 6. It is a constant sitting in config; asking a small
    // model to transcribe it is a job it can only lose at.
    // The person's own negative counts as floor too, here and in the cap
    // below - until 22 Oct 2026 it was cut as one of the model's extras.
    const floor = [model.negative_defaults, body.controls?.negative].filter(Boolean).join(', ');
    const restored = ensureDefaults(cleaned.text, floor, positives);
    if (restored.added.length) {
      console.warn(
        `[negative] ${model.key}: restored ${restored.added.length} registry default(s) (${restored.added.join(', ')})`
      );
    }
    seg.body = restored.text;

    // Then cut the model's own additions back to the configured allowance.
    // The registry defaults always survive; this only bounds what was
    // invented on top of them. See capExtras in server/negative.mjs for the
    // 1,652-character negative that produced this setting.
    const allowance = model.negative_extra_max ?? config.negative?.extra_max ?? 0;
    const capped = capExtras(seg.body, floor, allowance);
    if (capped.dropped.length) {
      console.warn(
        `[negative] ${model.key}: dropped ${capped.dropped.length} tag(s) past the allowance of ${allowance}`
      );
    }
    seg.body = capped.text;
  }

  // Literal parentheses, escaped so the generator does not read a series
  // name as a weight. `makima (chainsaw man)` parses as an emphasis
  // expression that lost its number, and the series steers nothing.
  //
  // Gated on `weight_range`, which is present on exactly the four models
  // where parentheses mean weighting and absent on the six where they do
  // not — so this is registry-driven, names no model, and cannot drift out
  // of step with the thing it depends on. A model that gains weighting
  // gains this with it.
  //
  // **Last, and that ordering is load-bearing.** cleanNegative filters the
  // negative against the danbooru tag database, and `makima \(chainsaw
  // man\)` is in no database — escaping first would have made every
  // disambiguated tag look unknown and deleted it. Everything upstream
  // reasons about tags; this is the step that turns them into generator
  // syntax, so nothing may reason about them afterwards.
  //
  // Both prompts, because a character tag is as likely to be negated as
  // asked for. See server/parens.mjs for why this is not left to the
  // prompt file.
  if (model.weight_range) {
    for (const seg of result.segments) {
      if (!/^(Positive prompt|Negative prompt)$/.test(seg.label)) continue;
      const { text, escaped } = escapeLiteralParens(seg.body);
      if (escaped.length) {
        seg.body = text;
        console.log(
          `[parens] ${model.key}: escaped ${escaped.length} literal ` +
            `${escaped.length === 1 ? 'pair' : 'pairs'} (${escaped.join(', ')})`
        );
      }
    }
  }

  // The chosen style, word for word, last - after every pass that edits
  // text, so none of them touches it. See server/style.mjs.
  if (!result.refused && pasteStyle(model, body.controls ?? {}, result.segments)) {
    console.log(`[style] ${model.key}: pasted "${body.controls?.style}" onto the prompt`);
  }
  // Custom positive, Custom negative and Camera tags, as typed. After the
  // style, last of all. See server/verbatim.mjs.
  if (!result.refused) {
    const kept = keepAsWritten(model, body.controls ?? {}, result.segments);
    if (kept.length) console.log(`[verbatim] ${model.key}: put back ${kept.join(' | ')}`);
  }
}

/**
 * The person's own system prompt block for this model, the group's default
 * one, or null for the shipped prompt. A block its author has since archived
 * or taken this model off counts as gone.
 */
export function activeBlockFor(req, model) {
  const id = storage.getPrefs(whoIs(req)).system_prompts?.[model.key];
  if (id === 'base') return null;
  const picked = id ? storage.getSystemPrompt(id) : null;
  if (picked && !picked.archived && picked.models.includes(model.key)) return picked;
  return storage.defaultSystemPrompt(model.key);
}

export async function handleGenerate(req, res) {
  let body;
  try {
    body = await readBody(req, GENERATE_BODY_LIMIT);
  } catch (err) {
    return sendJSON(res, err.statusCode ?? 400, { error: 'bad_request', message: err.message });
  }

  const model = registry.get(body.model);
  if (!model) {
    return sendJSON(res, 400, {
      error: 'unknown_model',
      message: `Unknown model "${body.model}". Known: ${registry.keys().join(', ')}`,
    });
  }
  body.controls = withKnownMode(model, body.controls);
  body.brief = foldShotBriefs(body.brief, body.controls ?? {});
  if (!body.brief) {
    return sendJSON(res, 400, { error: 'empty_brief', message: 'A brief is required.' });
  }

  // h3's "Auto detect" is settled here, not by the model.
  //
  // It is the default mode, and it was the only entry in
  // `reference_files_by_mode` that had to carry BOTH official guides — so the
  // gating that landed 3 Sep saved nothing on the path almost every
  // generation takes. The rule SKILL.md states is entirely mechanical and
  // reads only the request, so server/references.mjs computes it and the run
  // proceeds as though the person had picked the mode themselves: one guide,
  // and a Mode line that names a real mode instead of asking for one.
  //
  // Both consumers move together on purpose. `prompts.get` picks which guide
  // loads and buildUserMessage writes the `Mode:` setting, and a prompt
  // carrying the T2VA guide under a heading that says "Auto detect" is worse
  // than either half alone.
  // Picture labels become the roles and groups everything below
  // already reads, before Auto detect looks at them (First/Last frame decide
  // the mode). Normal mode passes through unchanged.
  if (body.controls) body.controls = applyPictureLabels(body.controls);
  if (body.controls?.mode) {
    const resolved = resolveAutoControls(body.controls);
    if (resolved.mode !== body.controls.mode) {
      console.log(`[mode] ${model.key}: Auto detect resolved to ${resolved.mode}`);
      body.controls = resolved;
    }
  }

  // The system prompt, or the one this person wrote instead of it.
  //
  // A self-written block REPLACES the shipped file — owner's call, 28 Aug
  // 2026 — so this is not a merge. house-rules.md still goes in front of it,
  // because that is the output contract the parser is built on; everything
  // else about the model's dialect is now whatever they wrote.
  //
  // Every step degrades to the shipped prompt: no preference, an id that no
  // longer resolves, a block deleted by its author, or the feature never
  // touched all mean the same thing as before this existed. The active block
  // is named in the log line, because when output stops parsing the first
  // question is which instructions produced it.
  //
  // Since 26 Sep 2026 a model can have a group default block. No preference
  // means that default; the preference "base" means the shipped prompt on
  // purpose; a block since archived falls back to the default like a deleted
  // one does.
  const activeBlock = activeBlockFor(req, model);
  // The mode reaches the prompt store because h3's reference guides are gated
  // on it: a T2VA generation has no use for the Full-reference guide and paid
  // ~5,500 tokens for it on every run until 3 Sep 2026. A user's own system
  // prompt block replaces the model's file and its references wholesale, so
  // that path takes no mode — same as it takes no reference files.
  // What this account actually wants written, resolved before the prompt is
  // composed because the prompt now depends on it.
  //
  // **From expectedSegments, not from model.segments.** For every model but
  // one those are the same list. LTX Director is the exception: its contract
  // is per-request — `Global prompt`, one `Segment N` per timeline block, then
  // the meta segments — and reading the registry here is what broke Director
  // mode from 23 Aug 2026 until 9 Sep. The parser has always read the expanded
  // list; the system prompt was built from the static one, so the model was
  // told to emit `Enhanced paragraph`, did exactly that, and every run died on
  // `unknown_segment` naming a contract nothing had ever shown it. One list per
  // request, and both halves read it.
  // Labelled REF2VA has its own contract and prompt block, looked up under
  // promptMode(); every other check still reads the real mode, REF2VA.
  const contractControls = { ...(body.controls ?? {}), mode: promptMode(body.controls ?? {}) };
  const expected = expectedSegments(model, contractControls);
  const omitted = omitFor(model, storage.getPrefs(whoIs(req)), registry.defaults);
  const wanted = expected.filter((l) => !omitted.includes(l));

  // The segment half is APPENDED rather than composed in, which is the whole
  // reason this is affordable: the base prompt stays byte-identical for every
  // person, so the prefix cache still covers it and only this tail differs.
  //
  // A user's own block is left alone. It replaces the model's file and its
  // references wholesale — it declares its own segments in its own words, and
  // bolting a generated contract onto the end of somebody's hand-written
  // prompt would be the same override this change exists to remove.
  const system = activeBlock
    ? prompts.compose(activeBlock.body)
    : [prompts.get(model.key, contractControls.mode), prompts.segmentTail(model, wanted)]
        .filter(Boolean)
        .join(String.fromCharCode(10, 10) + '---' + String.fromCharCode(10, 10));
  if (activeBlock) {
    console.log(
      `[prompts] ${model.key}: using "${activeBlock.title}" by ${activeBlock.author} ` +
        `instead of the shipped prompt`
    );
  }
  if (!system) {
    return sendJSON(res, 500, {
      error: 'prompt_unavailable',
      message: `System prompt for ${model.key} is not loaded.`,
    });
  }

  // Before the SSE stream opens, so a bad length is a plain 400 naming the
  // limit rather than an error event inside a stream the client has already
  // started rendering into.
  let maxLength;
  try {
    maxLength = lengthFor(body.controls);
  } catch (err) {
    if (!(err instanceof ControlError)) throw err;
    return sendJSON(res, 400, { error: 'bad_control', message: err.message });
  }

  // Director mode with nothing on the timeline. directorBlocks answers [] for
  // exactly this, the case its own comment calls a user error, and nothing
  // refused it: the model was told to write "all 0 segments", wrote a Segment 1
  // anyway, and the run died on unknown_segment every time (11 Oct 2026).
  if (directorBlocks(model, body.controls)?.length === 0) {
    return sendJSON(res, 400, {
      error: 'bad_control',
      message: 'Director mode needs at least one segment on the timeline. Add one, or switch to Paragraph.',
    });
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

  // Who and what, so the active users panel can say "Friendo is generating an
  // h3 prompt" rather than "1 running". Descriptive only.
  const ticket = inferenceQueue.enqueue({ user: whoIs(req), model: model.key });
  ticket.onPosition((position) => {
    if (position > 0) sse.send('queued', { position });
  });

  const id = `gen_${randomUUID().replace(/-/g, '').slice(0, 20)}`;
  const collected = [];
  let usage = null;

  try {
    if (!(await ticket.turn(abort.signal)) || sse.closed) return;

    // Canonical appearance for whoever the brief names, before generation
    // starts. Awaited rather than raced: the whole point is that the model
    // does not answer from memory, and a lookup that lands after the first
    // token has already lost. A cache hit is a sqlite read; a miss is one
    // danbooru request and then cached for 30 days.
    //
    // Announced first, because this sits between "queued" and the first token
    // and the progress bar would otherwise hold the previous phase with
    // nothing explaining the pause — a second on a cache hit, and up to the
    // 15s traits timeout on a cold miss.
    sse.send('status', { state: 'character_lookup' });
    const characterText = await characterCanon(model, body.brief, body.controls);

    // Free next to a generation — a map read against an index built once — so
    // it is not announced as a phase the way the character lookup is.
    const candidateText = [
      config.candidates?.enabled === true && model.tag_style
        ? candidates.block(body.brief, { variant: model.tag_style })
        : '',
      lexiconFor(model) ? lexicon.block(body.brief, { variant: model.tag_style }) : '',
    ]
      .filter(Boolean)
      .join('\n\n');

    sse.send('status', { state: 'generating', model: model.key });

    // What the person switched off. Filtered against optionalSegments, so a
    // request to drop the Positive prompt is ignored rather than obeyed.
    // Discarded labels stay ALLOWED — the model's own prompt file lists them
    // under "Segments to emit" and it will often write one anyway, and failing
    // a run because the model was too obedient would be worse than no switch.
    // `expected` and `omitted` are the ones the system prompt was composed
    // from, deliberately reused rather than recomputed. Deriving the same two
    // lists twice from the same inputs is how they came to disagree in the
    // first place — see the note above `const expected`.
    const plan = segmentPlan(model, omitted, expected);
    if (plan.discard.length) {
      console.log(`[segments] ${model.key}: not asking for ${plan.discard.join(', ')}`);
    }
    // Segments this mode has no field for — h3's three REF2VA-only sections in
    // a base mode. Never asked for, so never required; tolerated and dropped if
    // the model writes one anyway, exactly like a switched-off segment.
    const outsideMode = segmentsOutsideMode(model, contractControls);
    // The real list goes to the browser before the first token, so the
    // progress bar counts against what this request returns rather than
    // against every segment the model could ever have.
    // `labels`, not `segments`: several readers treat any payload carrying a
    // `segments` array as the finished segment objects, and this is a list of
    // names.
    sse.send('contract', { labels: plan.required });
    const stream = new SegmentStream(plan.required, {
      discard: [...new Set([...plan.discard, ...outsideMode])],
      onSegment: (seg) => sse.send('segment', seg),
      // Lets a missing-segment error distinguish content the model never wrote
      // from content it wrote into the wrong segment. Explanation only —
      // nothing is recovered from it.
      fields: model.segment_fields ?? {},
    });

    const { temperature, top_p } = samplingFor(model, body.controls);

    // Registry override first, then the person's own choice, then the
    // configured default — see chooseModel. The registry wins because a
    // target that declares its own LLM does so on measured grounds.
    // A generation chat started runs on chat's own model (req.chatLlm, set
    // only by runPromptTool, never from a request body). It used the prompt
    // tab's choice until 11 Nov 2026, so a chat on Q6 with the tab on r4
    // unloaded Q6, loaded r4 for the prompt, then loaded Q6 again.
    const llmModel = req.chatLlm || chooseModel(model, storage.getPrefs(whoIs(req)));
    // Counted here rather than on the done event: this is the point the model
    // is committed to, and a generation that failed or was cancelled still
    // spun the weights up and still says somebody reaches for this model.
    // `?? llm.model` because chooseModel answers undefined for "let the
    // backend decide", and a row named undefined would tell nobody anything.
    usageStats.record(llmModel ?? llm.model);
    metrics.incGenerations(llmModel ?? llm.model);
    // Wall time of this generation for the monitoring dashboard's latency
    // panel, which read a number nothing ever recorded until 22 Sep 2026.
    const generationStarted = Date.now();

    // Null on every model that cannot or should not have them, which is the
    // arm of the comparison that runs on the prompt file alone. See toolsFor.
    const tools = await toolsFor(model, llmModel);

    // How to use the search, present only on the requests that actually got
    // it. Appended rather than composed into the cached prompt because whether
    // a generation has tools is decided per request — it turns on the person's
    // chosen LLM, and telling a model with no tool support to go and search
    // would be an instruction it cannot follow.
    //
    // Last, after the model's own file, which is the same rule the rest of
    // composition follows: the more specific instruction gets the final word.
    // Only the guides for tools actually offered. A model shown how to open
    // a document it was never given the tool for is being taught a dead end,
    // which is the same mistake as describing a tag search to a model that
    // cannot call one.
    const offeredNames = new Set((tools ?? []).map((t) => t.function?.name));
    const toolGuide = [
      offeredNames.has('search_tags') ? prompts.tagSearch() : null,
      offeredNames.has('read_guidance') ? prompts.guidance() : null,
    ]
      .filter(Boolean)
      .join('\n\n---\n\n') || null;
    const systemForRun = toolGuide ? `${system}

---

${toolGuide}` : system;

    // The conversation, which is one turn long until a tool is called. Tool
    // results ride in it as `tool` messages rather than being spliced into the
    // brief: what the person typed is what gets stored and shown, and a wall
    // of tag rows inside it would be indistinguishable from something they
    // asked for.
    //
    // The reference pictures, if this model can look at them. Resolved before
    // the message is built because it changes the WORDING as well as the
    // payload — see the carriesImage branch in buildUserMessage. Telling a
    // model it cannot see a picture that is attached to the same message is
    // the failure that branch exists to prevent.
    //
    // `canSee` only stops on an explicit false, for the reason written on
    // refineWithVision: null is a backend that did not answer, and a model
    // that genuinely cannot see costs one failed call rather than a feature
    // that silently never runs.
    //
    // Which lane the pictures come off depends on the model. The image models
    // carry roles and fidelities that get grouped and annotated; the video
    // models carry wan's frame pair or the Director's rows, which are a
    // different contract and a different formatter. Same gate, same warnings,
    // same payload shape — see videoReferenceParts for why they are not one
    // list.
    const refImages =
      model.type === 'video'
        ? videoReferenceParts(body.controls ?? {}, registry.defaults ?? {})
        : referenceImageParts(body.controls?.image_references ?? [], registry.defaults ?? {});
    const lookModel = llmModel ?? llm.model;
    const canLook = refImages.parts.length > 0 && (await visionTags.canSee(lookModel)) !== false;
    // The reads below go to the picture reader, which may not be the writer.
    const pictureLlm = pictureModel(model, storage.getPrefs(whoIs(req)));
    const canRead = refImages.parts.length > 0 && (pictureLlm === lookModel ? canLook : (await visionTags.canSee(pictureLlm)) !== false);
    if (refImages.dropped) {
      sse.send('warning', {
        message: `${refImages.dropped} reference picture${refImages.dropped === 1 ? '' : 's'} could not be sent to the model. Its notes still travel.`,
      });
    }
    // User picture choices supply context; they do not assign output subjects.
    const labelledRun = usesLabels(body.controls) && body.controls?.mode === 'REF2VA';
    if (refImages.parts.length && !canLook && !labelledRun) {
      // Said out loud rather than degrading quietly. The person attached a
      // picture expecting it to be looked at, and a prompt written from the
      // notes alone is a different and worse thing that looks identical.
      sse.send('warning', {
        message: `${lookModel} cannot see images, so it is working from your notes${model.type === 'video' ? '' : ' and picked tags'} only.`,
      });
    }

    // ── Look first, write second ──────────────────────────────────────────
    //
    // A user's workflow, generalised to every image model on 8 Sep 2026. One
    // call reads the pictures under their roles and writes a factual
    // blueprint; the pictures then come OFF the wire and this generation is
    // compiled from that text.
    //
    // Image models only. The video models have their own reference machinery
    // — the Director's label classes, server/references.mjs — which is a
    // contract with the DaSiWa node, not a thing to quietly re-route.
    //
    // Announced before it starts, because it is a whole extra generation on a
    // box that decodes at 9-18 tok/s and an unexplained minute of silence
    // before the first token reads as a hang.
    let blueprint = '';
    if (canLook && model.type === 'image' && prompts.referenceBlueprint()) {
      sse.send('status', { state: 'reading_references' });
      const read = await runReferenceBlueprint({
        model,
        llmModel,
        refImages,
        brief: body.brief,
        signal: abort.signal,
      });
      blueprint = read.text;
      if (!blueprint && read.reason !== 'mock backend') {
        // Not an error: the pictures go up with the compile call instead,
        // which is the path this app used before the pass existed. Said out
        // loud anyway — the two paths produce different prompts, and which
        // one ran is not otherwise visible from the output.
        sse.send('warning', {
          message: `The reference read did not happen (${read.reason}), so the pictures are going straight to the prompt writer instead.`,
        });
      }
    }
    // ── h3 REF2VA: each picture read on its own ──────────────────────────
    //
    // See server/picture-readings.mjs. Only with two or more pictures: one
    // picture has nothing to be confused with. In "text" mode the pictures
    // then stay off the writer call; in "both" they go too, labelled.
    let pictureUnits = [];
    let pictureReadings = new Map();
    if (canRead && !labelledRun && model.type === 'video' && body.controls?.mode === 'REF2VA' && prompts.referencePicture()) {
      const units = readingUnits(body.controls.references ?? [], 'REF2VA');
      if (units.reduce((n, u) => n + u.refs.length, 0) >= 2) {
        pictureUnits = units;
        pictureReadings = await readPictures({
          model,
          llmModel: pictureLlm,
          units,
          system: prompts.referencePicture(),
          signal: abort.signal,
          sse,
        });
        if (pictureReadings.size) {
          // What the prompt was written from, to the person (show-me-the-output).
          sse.send('picture_readings', {
            readings: [...pictureReadings].map(([labels, text]) => ({ labels, text })),
          });
        }
      }
    }
    const readAll = pictureUnits.length > 0 && pictureReadings.size === pictureUnits.length;
    const textOnly = readAll && (config.prompts?.reference_picture_mode ?? 'text') !== 'both';
    const cast = labelledRun ? labelledCast(body.controls.references ?? []) : null;

    // A vision writer sees the original images. A separate reader supplies
    // per-picture observations only when the writer cannot see them itself.
    const labelDescriptions = new Map();
    // The Cast list's cards are used as written, whether or not anything here
    // can see: until 14 Oct 2026 they were applied only inside the check
    // below, so a writer that cannot see lost every card.
    const given = givenCast(body.controls);
    if (cast && !canLook && canRead) {
      // The instruction's own hash rides in the role, which is in the cache key:
      // an edited instruction must not be answered from descriptions written
      // under the old one.
      // The message too: a reworded message must not be answered from the
      // cache of the old one (a fix to "describe only the one in front" did
      // nothing until the old reading was gone, 6 Oct 2026).
      // The brief rides in the message, so a changed brief is a fresh read.
      const describe = (u) => pictureObservationMessage(u, body.brief);
      const asked = (u) => createHash('sha256').update(PICTURE_CONTEXT_READER).update('\0').update(describe(u)).digest('hex').slice(0, 8);
      const units = pictureHintUnits(body.controls.references ?? [])
        .filter((u) => u.refs[0]?.image)
        .map((u) => ({ ...u, role: `${u.role}:${asked(u)}` }));
      if (units.length) {
        const read = await readPictures({
          model,
          llmModel: pictureLlm,
          units,
          system: PICTURE_CONTEXT_READER,
          signal: abort.signal,
          sse,
          message: describe,
          maxTokens: 512,
          // A Scan reading is a paragraph about the whole picture, not these two sentences.
          useGiven: false,
          // Keep observations tied to source images, not invented subjects.
          keyOf: (u) => u.tag,
        });
        for (const u of units) {
          const text = read.get(u.tag);
          if (text) labelDescriptions.set(u.tag, text);
        }
        if (labelDescriptions.size) {
          sse.send('picture_readings', {
            readings: units.filter((u) => labelDescriptions.has(u.tag)).map((u) => ({ labels: `${u.tag} (${u.labels.join(', ')})`, text: labelDescriptions.get(u.tag) })),
          });
        }
      }
    }

    // ── h3 video references: what each clip shows ─────────────────────────
    //
    // 11 Nov 2026. A video reference reached the writer as a <Video N> line
    // and the tags of three frames; nothing ever looked at it, while the same
    // clip's frames pasted into chat were seen and described. The frames
    // sampled when the clip was added come up with Generate, the picture
    // reader looks at them together, and its words go on that clip's line.
    // A reading the browser sent is dropped: only this step writes one.
    if (model.type === 'video' && Array.isArray(body.controls?.references)) {
      body.controls.references = body.controls.references.map(({ clip_reading, ...r }) => r);
      const clipReadings = await readClips({
        model,
        llmModel: pictureLlm,
        references: body.controls.references,
        signal: abort.signal,
        sse,
      });
      if (clipReadings.size) {
        body.controls.references = body.controls.references.map((r, i) => (clipReadings.has(i) ? { ...r, clip_reading: clipReadings.get(i) } : r));
      }
    }

    // The pictures travel only when nothing read them. Sending both would put
    // the model back in the position the split exists to get it out of —
    // reading the image again, against a text reading of the same image, with
    // no way to say which wins. (h3's per-picture readings are the exception
    // in "both" mode, where the readings exist to anchor the labels.)
    // Picture labels went without the pictures from 1 Oct to 16 Nov 2026: the
    // writer worked from text readings alone and could not say how anything
    // looked. The labels stay (who is in which picture); the pictures ride
    // too, each behind its <Picture N>, whenever the writer can see.
    const carriesImage = canLook && !blueprint && !textOnly;
    if (carriesImage && labelledRun) console.log(`[pictures] ${model.key}: ${refImages.parts.length} picture(s) go to the writer with their labels`);

    // ── The Director's keyframes ──────────────────────────────────────────
    //
    // Its own lane, and not the video-reference one above. wan's frame pair
    // and h3's Director rows are pictures attached to the compile call; these
    // are read one at a time and cached, because a timeline holds eight of
    // them and one picture already costs wan 95 seconds of prefill. The
    // argument in full is in the header of server/keyframes.mjs.
    //
    // Gated on the same canSee check as every other picture, asked of the
    // model that will actually be handed them.
    let keyframeReadings = new Map();
    {
      const framed = directorKeyframes(model, body.controls ?? {});
      const keyframeSystem = prompts.directorKeyframe();
      if (framed.length && !keyframeSystem) {
        // Config says the reader is off, but the browser sent pictures
        // anyway — a stale tab, since the upload is hidden when it is off.
        sse.send('warning', {
          message: 'Keyframe reading is switched off on this server, so the pictures on your timeline were not looked at.',
        });
      } else if (framed.length && (await visionTags.canSee(lookModel)) === false) {
        sse.send('warning', {
          message: `${lookModel} cannot see images, so the ${framed.length === 1 ? 'keyframe' : 'keyframes'} on your timeline could not be read. The prompt is coming from your own lines.`,
        });
      } else if (framed.length) {
        keyframeReadings = await readKeyframes({
          model,
          llmModel,
          blocks: framed,
          brief: body.brief,
          system: keyframeSystem,
          signal: abort.signal,
          sse,
        });
        // The readings, to the person, in full — the input half of
        // [[show-me-the-output]], same as the blueprint pass. This is what the
        // prompt was actually written from, and a segment that came out wrong
        // is either a bad reading or a bad compile, which nobody can tell
        // apart without seeing this.
        //
        // Its own event rather than folded into `done`, so it is on screen
        // while the prompt is still streaming.
        if (keyframeReadings.size) {
          sse.send('keyframe_readings', {
            readings: [...keyframeReadings].map(([index, text]) => ({ index, text })),
          });
        }
      }
    }

    const userText = buildUserMessage(
      model,
      !cast && usesLabels(body.controls) && ['I2VA', 'FL2VA', 'L2VA'].includes(body.controls?.mode)
          ? framedBrief(body.brief, labelledCast(body.controls.references ?? []))
          : body.brief,
      body.controls,
      characterText,
      storage.getPrefs(whoIs(req)).custom_instruction ?? '',
      candidateText,
      omitFor(model, storage.getPrefs(whoIs(req)), registry.defaults),
      {
        carriesImage,
        referenceAnalysis: blueprint,
        attachedLabels: refImages.labels ?? [],
        keyframeReadings,
        // A frame mode has no Subject definitions: the Cast list's cards reach the writer here.
        pictureLines: [
          ...readingLines(pictureUnits, pictureReadings),
          ...(usesLabels(body.controls) && ['I2VA', 'FL2VA', 'L2VA'].includes(body.controls?.mode)
            ? framedCastLines(labelledCast(body.controls.references ?? []), characterCards(givenCast(body.controls))) : []),
        ],
        labelledLines: cast ? pictureHintLines(body.controls.references, { readings: labelDescriptions, cards: given }) : null,
      }
    );
    const convo = [
      {
        role: 'user',
        content: carriesImage ? [{ type: 'text', text: userText }, ...labelledImageParts(refImages)] : userText,
      },
    ];

    // The reading, to the person, in full. It is the input half of
    // [[show-me-the-output]]: this is what the prompt was actually written
    // from, and a pose that came out wrong is either a bad read or a bad
    // compile, which nobody can tell apart without seeing this.
    //
    // Sent as its own event rather than folded into `done`, so it is on
    // screen while the prompt is still streaming.
    if (blueprint) sse.send('reference_analysis', { text: blueprint });

    // What was actually sent, when someone asks. Off unless
    // PROMPTFORGE_DEBUG_PROMPT is set, and it prints to the server log rather
    // than travelling to the client — this is thousands of words and it is for
    // whoever is tuning the prompt files, not for the person generating.
    //
    // It exists because the owner asked "what was the prompt you gave it" on
    // 30 Aug 2026 and there was no way to answer without reconstructing
    // buildUserMessage by hand, which is exactly the kind of answer that is
    // subtly wrong. See [[show-me-the-output]] — the same rule applies to the
    // input.
    if (process.env.PROMPTFORGE_DEBUG_PROMPT) {
      const rule = '─'.repeat(70);
      console.log(`\n${rule}\nSYSTEM PROMPT (${systemForRun.length} chars)\n${rule}\n${systemForRun}`);
      // content is an array when the pictures ride along, and printing that
      // raw would dump megabytes of base64 into the log. The text is what
      // anyone tuning a prompt file came for; the pictures are counted, not
      // shown.
      const sentText = Array.isArray(convo[0].content)
        ? `${convo[0].content.find((p) => p.type === 'text')?.text ?? ''}\n\n[+ ${
            convo[0].content.filter((p) => p.type === 'image_url').length
          } reference picture(s) attached to this turn]`
        : convo[0].content;
      console.log(`\n${rule}\nUSER TURN\n${rule}\n${sentText}\n${rule}\n`);
    }

    // Bounded, because each round is a whole generation on a 27B and an
    // unbounded loop is a model that searches the tag database until the
    // request times out. Hitting either ceiling is not an error — the tools
    // simply stop being offered and the model writes with what it has.
    const maxRounds = config.tools?.max_rounds ?? 6;
    const maxCalls = config.tools?.max_calls ?? 24;
    const toolLog = [];
    let rounds = 0;
    // What is offered THIS round, which is `tools` until the budget runs out
    // and null after. Separate from `tools` because `tools` still has to say
    // whether this generation was ever a tool run at all — the parser branch
    // and the done event both turn on that, and both must stay true after the
    // last search has been spent.
    let offered = tools;

    // The failure table requires that a still-loading model queues rather
    // than fails. Loading a 27B off disk takes tens of seconds, and treating
    // that as an error puts a red box in front of the user for something
    // that resolves itself. Retry until the model answers or the budget runs
    // out — only ever before the first token, because a mid-stream failure
    // is a real failure and restarting it would duplicate output.
    let waitedMs = 0;
    // Detail 10 on MOSS: written in passes instead of the single call below,
    // which still runs if the passes do not apply or their plan was unusable.
    const mp = passesFor(model, body.controls, plan.required, maxLength, tools);
    const passText = mp
      ? await writeInPasses(mp, {
          system: systemForRun,
          content: convo[0].content,
          run: {
            temperature, top_p,
            thinking: body.controls?.thinking ?? model.thinking,
            model: llmModel,
            timeoutMs: model.timeout_ms,
            contextLength: model.context_length,
          },
          sse, signal: abort.signal, model,
        })
      : null;
    if (passText) {
      const text = `===SEGMENT: ${mp.segment}===\n${passText}`;
      collected.push(text);
      stream.push(text);
    }
    for (; !passText;) {
      // Accumulated by index, because the OpenAI-compatible path streams a
      // call's name and arguments across several frames while Ollama's native
      // path sends each one whole. Keying on index is correct for both.
      const pending = new Map();
      const roundText = [];
      try {
        for await (const ev of llm.stream({
          system: systemForRun,
          messages: convo,
          ...(offered ? { tools: offered } : {}),
          temperature,
          top_p,
          thinking: body.controls?.thinking ?? model.thinking,
          model: llmModel,
          timeoutMs: model.timeout_ms,
          contextLength: model.context_length,
          maxTokens: tokenBudget(maxLength),
          signal: abort.signal,
          mock: { model, brief: body.brief, refuse: body.__mock_refuse === true },
        })) {
          if (ev.type === 'token') {
            // Streamed live even in a round that turns out to be a tool call,
            // because holding every token back until the round ends would
            // leave a 27B generation blank for a minute. In practice a tool
            // round emits no content at all — the model answers with calls and
            // nothing else — so this is a live stream of the real answer. The
            // buffer below is what decides whether the text is *parsed*.
            //
            // With no tools in play there is no round that could be discarded,
            // so the parser is fed per token exactly as it always was and the
            // segment panels fill in as they arrive. Nine of ten models and
            // every model on a backend without tool support take this branch.
            sse.send('token', { text: ev.text });
            if (tools) {
              roundText.push(ev.text);
            } else {
              collected.push(ev.text);
              stream.push(ev.text);
            }
          } else if (ev.type === 'tool_call') {
            const cur = pending.get(ev.index) ?? { id: null, name: '', arguments: '' };
            pending.set(ev.index, {
              id: ev.id ?? cur.id,
              name: cur.name + (ev.name ?? ''),
              arguments: cur.arguments + (ev.arguments ?? ''),
            });
          } else if (ev.type === 'usage') {
            usage = ev.usage;
          } else if (ev.type === 'loading') {
            // llama-swap is loading the model; the wait has its own clock.
            sse.send('status', { state: 'model_loading' });
          } else if (ev.type === 'loaded') {
            sse.send('status', { state: 'generating', model: model.key });
          }
        }

        const calls = [...pending.values()].filter((c) => c.name);
        if (offered && calls.length) {
          rounds += 1;
          // The model's own turn has to go back in before its results, or the
          // backend has tool output answering nothing.
          convo.push({
            role: 'assistant',
            content: roundText.join(''),
            tool_calls: calls.map((c) => ({
              ...(c.id ? { id: c.id } : {}),
              type: 'function',
              function: { name: c.name, arguments: toolArgsForBackend(c.arguments) },
            })),
          });
          for (const call of calls) {
            // Routed by name. An unknown name reaches the tag search, which
            // answers rather than throwing — the same degradation everything
            // in this loop relies on.
            const out =
              call.name === 'read_guidance'
                ? guidance.run(model, call.arguments)
                : toolbox.run(call.name, call.arguments, {
                    variant: model.tag_style ?? 'underscore',
                    paraphrases: lexiconFor(model),
                  });
            toolLog.push({ name: call.name, arguments: call.arguments, ok: out.ok });
            // Logged as well as streamed. The SSE `tool` event tells the person
            // watching; this tells anyone reading the journal afterwards, which
            // is the only way to answer "is the model actually opening that
            // document" once the tab is closed. Asked on 4 Sep 2026 about
            // `visual-direction` and unanswerable — a thin modifier run looks
            // identical whether the model read the vocabulary and ignored it or
            // never opened it at all, and those need opposite fixes.
            // The failure reason travels too. "read_guidance (failed)" three
            // times told us a tool was broken and nothing about why, and the
            // cause turned out to be in the first eight words of the content
            // it was already returning.
            console.log(
              `[tools] ${model.key}: ${call.name}` +
                (out.document ? ` → ${out.document}` : '') +
                (out.queries?.length ? ` → ${out.queries.join(', ')}` : '') +
                (out.ok ? '' : ` (failed: ${String(out.content ?? '').slice(0, 120)})`)
            );
            sse.send('tool', {
              name: call.name,
              queries: out.queries ?? [],
              // Which document was opened, so the panel can say "read
              // visual-direction" rather than just "used a tool".
              ...(out.document ? { document: out.document } : {}),
              ok: out.ok,
            });
            convo.push({
              role: 'tool',
              content: out.content,
              tool_name: call.name,
              ...(call.id ? { tool_call_id: call.id } : {}),
            });
          }
          // The budget is checked AFTER the results go back, never before.
          // Refusing to answer a search the model already made leaves it
          // waiting on a tool result that never comes, and what it does then
          // is emit nothing at all — measured 30 Aug 2026, a run that made
          // twelve good searches and returned no segments because the twelfth
          // was silently dropped.
          //
          // Running out means the tools stop being offered and the model is
          // told so in as many words. A model that has lost a capability
          // mid-conversation and is not told keeps trying to use it.
          if (rounds >= maxRounds || toolLog.length >= maxCalls) {
            offered = null;
            convo.push({
              role: 'user',
              content:
                'You have used all the tag searches available for this prompt. ' +
                'Do not call search_tags again. Write the finished prompt now, ' +
                'in the exact segment format your instructions specify, using ' +
                'the tags you have already confirmed.',
            });
          }
          sse.send('status', { state: 'generating', model: model.key });
          continue;
        }

        // Not a tool round: this is the answer. On the tool path it is parsed
        // in one push rather than per token — the segment events land together
        // instead of filling in, which is the cost of never handing the parser
        // a tool round's stray text.
        if (tools) {
          const text = roundText.join('');
          collected.push(text);
          stream.push(text);
        }
        break;
      } catch (err) {
        const retryable =
          err instanceof LLMError &&
          err.code === ERR.MODEL_LOADING &&
          collected.length === 0 &&
          // On the tool path `collected` stays empty until the last round, so
          // it cannot on its own say whether anything was generated. Without
          // this a mid-round failure would look retryable and the retry would
          // duplicate the text already sent.
          roundText.length === 0 &&
          rounds === 0 &&
          !sse.closed &&
          !abort.signal.aborted &&
          waitedMs < MODEL_LOADING_MAX_WAIT_MS;
        if (!retryable) throw err;

        sse.send('status', { state: 'model_loading', waited_ms: waitedMs });
        await sleep(MODEL_LOADING_RETRY_MS, abort.signal);
        waitedMs += MODEL_LOADING_RETRY_MS;
      }
    }

    const result = stream.end();

    finishSegments(model, body, result, sse);

    // What the model looked up, on the done event as well as the live `tool`
    // events — a harness reading only the final frame still has to be able to
    // say whether an arm actually used its tools, and "the tool was offered"
    // and "the model called it" are very different results.
    const toolsUsed = tools ? { offered: true, rounds, calls: toolLog } : { offered: false };

    // Pointers back at a picture the image generator will never see. The one
    // defect of this pipeline that is obvious to a person and invisible to
    // the model that wrote it — "same pose as the reference" is a note about
    // a prompt, not a prompt.
    //
    // Warned, never rewritten. Editing generated prose with a regex is making
    // a judgement about a sentence it cannot read, and the fix when this
    // fires is in prompts/, not here.
    if (blueprint) {
      const leaks = referenceLabelLeaks(
        result.segments.filter((s) => !new Set(model.meta_segments ?? []).has(s.label)).map((s) => s.body).join('\n')
      );
      if (leaks.length) {
        console.warn(`[blueprint] ${model.key}: prompt points back at the picture — ${leaks.join(', ')}`);
        sse.send('warning', {
          message: `The prompt refers back to your reference (${leaks.join(', ')}). Your image generator cannot see it — edit those out or run a second pass.`,
        });
      }
    }

    // An official field name the writer put at the head of a section
    // ("non_diegetic_music: N/A"). The Director adds the names itself, so a
    // copied one reached ComfyUI twice. The official guides' examples teach it.
    if (model.segment_fields && !result.refused) {
      const FIELD = /^\s*(?:subject_definitions|summary|retention_analysis|detailed_description|integrated_multimodal_description|overall_soundscape|non_diegetic_music)\s*:\s*/i;
      for (const seg of result.segments) seg.body = seg.body.replace(FIELD, '');
      // The base guide's own examples write all three fields in one block, and
      // the 27B copied that into Detailed description in T2VA (17 Nov 2026):
      // a soundscape and a score inside the description, then again in their
      // own segments. Cut there; a Soundscape left empty takes what was cut.
      // Music is not moved: a score the brief did not ask for stays out.
      const description = result.segments.find((s) => s.label === 'Detailed description');
      const at = description ? description.body.search(/\n\s*(?:overall_soundscape|non_diegetic_music)\s*:/i) : -1;
      if (at > 0) {
        const tail = description.body.slice(at);
        description.body = description.body.slice(0, at).trim();
        const sound = /overall_soundscape\s*:\s*([\s\S]*?)(?=\n\s*non_diegetic_music\s*:|$)/i.exec(tail)?.[1]?.trim();
        const own = result.segments.find((s) => s.label === 'Soundscape');
        if (sound && own && /^(n\/a)?$/i.test(own.body.trim())) own.body = sound;
      }
    }

    // Reference choices add context only. The writer's descriptions and
    // reference definitions are not rewritten from the picture categories.

    // A subject or style picture the definitions never cite. Checked after the
    // labelled definitions are composed, so it judges what is on screen.
    if (body.controls?.mode === 'REF2VA' && !result.refused) {
      const definitions = result.segments.find((s) => s.label === 'Subject definitions')?.body;
      for (const message of referenceGroundingWarnings(definitions, body.controls.references, body.controls.mode)) {
        sse.send('warning', { message });
      }
    }
    if (body.controls?.mode === 'REF2VA' && !cast) {
      const definitions = result.segments.find((s) => s.label === 'Subject definitions')?.body;
      for (const message of groupWarnings(definitions, body.controls.references)) {
        sse.send('warning', { message });
      }
    }

    metrics.recordLatency(Date.now() - generationStarted);

    if (result.refused) {
      sse.send('done', { id, refused: true, segments: result.segments, usage, tools: toolsUsed });
    } else {
      const joined = result.segments.map((s) => s.body).join('');
      const overLimit =
        model.max_output_chars && joined.length > model.max_output_chars
          ? { limit: model.max_output_chars, actual: joined.length }
          : null;
      sse.send('done', {
        id,
        model: model.key,
        segments: result.segments,
        usage,
        over_limit: overLimit,
        tools: toolsUsed,
        // Repeated from the live event above so the client can keep it with
        // the result rather than with the stream. The second pass needs it:
        // it is the only way that pass can judge the draft against the
        // reference without either looking at the pictures again or running
        // the read a second time.
        // With the identity of the pictures it was read from, so a revision
        // can tell whether it still describes the current selection.
        ...(blueprint ? {
          reference_analysis: blueprint,
          reference_analysis_identity: referenceAnalysisIdentity(model, body.brief, body.controls?.image_references ?? [], registry.defaults ?? {}),
        } : {}),
        // The whole prompt as the Director's Simple mode needs it, for models
        // that declare `simple_prompt`. Built from the CLEANED segments, after
        // every step above, so it can never disagree with what the panel shows.
        ...simpleField(model, body.controls, result.segments),
      });
    }
  } catch (err) {
    // Partial output is kept — the panel keeps what streamed and offers retry.
    const partial = collected.join('');

    if (err instanceof SegmentParseError) {
      // A token ceiling is a guillotine: it stops generation mid-token, so
      // the segments after the cut simply never arrive and the parser reports
      // them missing. Left unexplained that reads as "the model ignored its
      // format", which sends the next person to the prompt file for a problem
      // that lives in a number box. `usage.truncated` is the backend saying
      // done_reason was "length", so this is reported rather than guessed.
      const cutOff = usage?.truncated && maxLength?.unit === 'tokens';
      sse.send('error', {
        code: err.code,
        message: cutOff
          ? `Your ${maxLength.value}-token limit cut the output off before the model finished. ${err.message} Raise the limit or switch it to words.`
          : err.message,
        expected: err.expected,
        found: err.found,
        // Non-empty when the content arrived inside another segment rather
        // than not at all — a format slip the next attempt usually gets right.
        misplaced: err.misplaced,
        truncated_by_limit: cutOff ? maxLength.value : null,
        partial,
      });
    } else if (err instanceof LLMError) {
      sse.send('error', {
        code: err.code,
        message: await llmErrorMessage(err),
        // GPU OOM reaches the user unmodified — the backend's own text names
        // the knob to turn.
        verbatim: err.verbatim,
        partial,
      });
    } else {
      sse.send('error', { code: 'internal', message: err.message, partial });
    }
  } finally {
    ticket.release();
    sse.end();
  }
}
