// What the model is told: the user message, canon, length, sliders.
import { config, registry, ROOT, tags, traits } from './context.mjs';
import {
  characterBlock, customCharacterBlock, findCustomCharacters, resolveCharacters,
} from '../character.mjs';
import { loadConfig } from '../config.mjs';
import { directorKeyframes, directorLines } from '../director.mjs';
// Reference images on the image models. A separate formatter from the one
// above on purpose — that one answers to the MiniMax Director, this one to the
// image prompt files. See the note at the top of server/imagerefs.mjs.
import { formatImageReferences } from '../imagerefs.mjs';
import { keyframeLines } from '../keyframes.mjs';
import { layoutLines } from '../layout.mjs';
import { givenCast, usesLabels } from '../picture-labels.mjs';
import { BLUEPRINT_RULE } from '../refblueprint.mjs';
import { pictureHintLines } from '../reference-hints.mjs';
import { formatReferences, labelsFor } from '../references.mjs';
import { detailShare, shotsLine } from '../shots.mjs';
import { pastedStyle, styleInstruction } from '../style.mjs';
import { cameraPicks } from '../verbatim.mjs';
// Lives under web/ because the reference card's chips grey themselves with the
// same list this strips with, and the browser can only fetch what is served.
// See its header for where the line between a trait and furniture sits.
import { isGarment, isProp, splitAppearance, withoutCostumeBody } from '../../web/appearance.js';

// ───────────────────────── generation request shaping ─────────────────────

const CONTROL_LABELS = {
  quality_preset: 'Preset',
  source_tag: 'Source',
  style: 'Style',
  aspect_ratio: 'Aspect',
  creativity: 'Creativity',
  // "Mode" everywhere: the h3 template labels this control Mode, and its
  // SKILL.md tells the model to read "the user's Mode control". h3 is the
  // only model that sends it. Calling it Workflow here made the injected
  // line disagree with both.
  mode: 'Mode',
  duration: 'Duration',
  shots: 'Shots',
  quality_mode: 'Quality',
  model_size: 'Model size',
  frame_count: 'Frames',
  audio: 'Audio',
};

function titleCase(v) {
  return String(v).replace(/_/g, ' ').replace(/\b\w/g, (c) => c.toUpperCase());
}


/**
 * Build the user message. The prompt files' worked examples show a brief in
 * quotes followed by a middot-joined control line, so that is the shape they
 * were written against.
 */
/**
 * A control the person set that cannot be honoured as typed.
 *
 * Distinct from the registry and LLM errors because the cause is neither the
 * config nor the backend — it is one field in this request, and the message
 * names the field and the limit so the fix is obvious without a log.
 */
export class ControlError extends Error {
  constructor(message) {
    super(message);
    this.name = 'ControlError';
  }
}

/**
 * Canon for the characters a brief names, as a block for the user turn.
 *
 * The failure this exists to stop is measured and specific: the LLM states a
 * character's hair colour from memory and is confidently wrong. server/
 * traits.mjs has derived the real answer from danbooru since 21 Aug, and until
 * now only `GET /api/traits` could reach it — so it helped people who clicked
 * trait chips and nobody who just typed a brief.
 *
 * Every step degrades to an empty string, which reproduces the old behaviour
 * exactly: no tag database, no character found, danbooru unreachable, or the
 * feature switched off all mean "generate as before".
 */
export async function characterCanon(model, brief, controls = {}) {
  if (config.characters?.enabled === false) return '';
  // A song about a character needs no description of how she looks.
  if (model.type === 'audio') return '';
  // The person picked traits by hand; theirs win and a second opinion in the
  // same prompt would only argue with them.
  if (Array.isArray(controls.tags) && controls.tags.length) return '';
  if (!tags.loaded) return '';

  let found;
  try {
    found = resolveCharacters(brief, tags, {
      minPostCount: config.characters?.min_post_count ?? 50,
      minSoloPostCount: config.characters?.min_solo_post_count ?? 500,
      maxCharacters: config.characters?.max_characters ?? 3,
    });
  } catch (err) {
    console.warn(`[characters] resolve failed: ${err.message}`);
    return '';
  }

  // The group's own list, for characters danbooru does not know (Powder the
  // VTuber has no tag at all). Read on every generation, so an edit to the
  // file takes effect without a restart. A name danbooru resolved is never
  // matched here.
  let custom = [];
  try {
    const { config: list, error } = loadConfig(ROOT, 'custom-characters');
    if (error && !/not found$/.test(error)) console.warn(`[characters] custom-characters.yaml: ${error}`);
    custom = findCustomCharacters(brief, list?.characters ?? [], tags, found.resolved.map((r) => r.name));
    // Nor is it also reported as an unconfirmed danbooru name.
    const mine = new Set(custom.map((c) => c.matched.toLowerCase()));
    found.ambiguous = found.ambiguous.filter((a) => !mine.has(String(a.name).toLowerCase()));
    for (const c of custom) console.log(`[characters] ${model.key}: ${c.name} from the custom list — ${c.traits.length} traits`);
  } catch (err) {
    console.warn(`[characters] custom list failed: ${err.message}`);
  }
  const customText = customCharacterBlock(custom, model.tag_style === 'underscore');

  if (!found.resolved.length && !found.ambiguous.length) return customText;

  const entries = [];
  for (const hit of found.resolved) {
    try {
      const out = await traits.lookup(hit.tag, tags, {});
      // Only what describes her. danbooru's ranking is a tally over posts, so
      // it happily promotes what the character was DOING in them: Frieren's
      // top traits include `holding`, `holding_staff` and `closed_mouth`, and
      // those were reaching the model as canon under a brief that said
      // "drinking coffee". Reported 27 Aug 2026 with the output attached.
      //
      // Filtered here rather than in traits.mjs on purpose. Ranking is what
      // that file does and it does it well; and `GET /api/traits` feeds a
      // panel of clickable chips, where a person may legitimately want the
      // staff. So the ranking keeps everything and the PROMPT takes the
      // appearance half — which is also why no cached row needs rewriting.
      const { kept: about, dropped } = splitAppearance(out.traits ?? [], (t) => t.tag);
      // Her clothes are not sent as canon. Ever.
      //
      // Reported 8 Sep 2026 with the output attached: a brief asking for Seia
      // in "une robe simple seulement et rien d'autre" came back wearing her
      // canonical detached sleeves. That morning's fix had been a house rule
      // telling the model a stated outfit replaces the canonical one, and it
      // could not have worked — this block hands the garment over labelled
      // "facts, not suggestions", so the model was being asked to disobey us
      // in order to obey the user. The owner's rule and the right one: user
      // input overrides the lookup.
      //
      // NOT conditional on the brief mentioning clothes, because that test
      // cannot be written honestly. Detecting "the brief names an outfit"
      // needs a garment vocabulary in the language the brief is written in,
      // and a user writes his in French — the one person who reported this
      // would never have triggered it. So the lookup stops having an opinion
      // about clothing, in every language at once.
      //
      // What it costs: a brief that says nothing about clothes no longer gets
      // her canonical outfit as tags. On a booru model the character tag
      // renders it anyway — that is what `seia_(blue_archive)` is FOR — and
      // the traits panel still offers every garment as a chip, which makes
      // pinning the canonical outfit a deliberate act rather than a default.
      //
      // isGarment keeps what it cannot place, so Seia keeps her halo and her
      // fox ears and Frieren keeps `elf`, `pointy_ears` and her earrings.
      // Props go the same way, and for the same reason — reported the same
      // night: a brief came back holding a dagger nobody asked for. What a
      // character usually carries is per-scene, not a fact about how she
      // looks. `holding_staff` has been caught since August by the action
      // rule; `staff` on its own was not, and danbooru tags both.
      //
      // Costume ears go with the costume: Asuna's `rabbit_ears` are her bunny
      // suit's. Judged over the whole list — see withoutCostumeBody.
      const { kept: body, worn: costume } = withoutCostumeBody(about, (t) => t.tag);
      const worn = [...body.filter((t) => isGarment(t.tag) || isProp(t.tag)), ...costume];
      const kept = body.filter((t) => !isGarment(t.tag) && !isProp(t.tag));
      if (kept.length) {
        entries.push({ tag: hit.tag, traits: kept.map((t) => t.tag) });
        console.log(
          `[characters] ${model.key}: ${hit.tag} via ${hit.via} — ${kept.length} traits` +
            (worn.length ? `, ${worn.length} withheld as clothing or props (${worn.map((t) => t.tag).join(', ')})` : '') +
            (dropped.length ? `, ${dropped.length} not about her (${dropped.map((t) => t.tag).join(', ')})` : '') +
            (out.cached ? ' (cached)' : '')
        );
      } else {
        // Resolved to a real tag but nothing usable came back — either
        // danbooru gave us nothing, or everything it gave us was about the
        // pose and the room. Both are an unconfirmed character rather than a
        // confirmed featureless one, so it joins the "do not invent" list
        // rather than vanishing. Sending the furniture instead would be worse
        // than sending nothing: it reads as a description of her.
        found.ambiguous.push({ name: hit.name, candidates: [hit.tag] });
        const why = dropped.length
          ? `${dropped.length} found, none of them about her`
          : (out.reason ?? 'unknown');
        console.warn(`[characters] ${hit.tag}: no traits — ${why}`);
      }
    } catch (err) {
      found.ambiguous.push({ name: hit.name, candidates: [hit.tag] });
      console.warn(`[characters] ${hit.tag}: lookup failed — ${err.message}`);
    }
  }

  return [characterBlock(entries, found.ambiguous, model.tag_style === 'underscore'), customText]
    .filter(Boolean).join('\n\n');
}

export function buildUserMessage(model, brief, controls = {}, characterText = '', standing = '', candidateText = '', omit = [], { carriesImage = false, referenceAnalysis = '', attachedLabels = [], keyframeReadings = new Map(), pictureLines = [], labelledLines = null } = {}) {
  const lines = [`Brief: "${String(brief).trim()}"`];

  const parts = [];
  // A style pasted in code goes out as its own line below, not as a setting.
  // See server/style.mjs.
  const styleBlock = pastedStyle(model, controls);
  for (const [key, label] of Object.entries(CONTROL_LABELS)) {
    // Shots has a default with no control behind it: FL2VA is one shot on
    // Auto, and a request that left the control out entirely is Auto.
    const value = key === 'shots' && controls[key] == null && model.shot_counts ? 'Auto' : controls[key];
    // false is a choice, not an absent control - see the quality preset below.
    if (value == null || value === '' || value === false) continue;
    // A style literally named "None" means "impose no style", so it is
    // suppressed rather than sent as `Style: None` - which the model would
    // read as a style called None. Same intent as the None quality preset.
    if (key === 'style' && value === 'None') continue;
    if (key === 'style' && styleBlock) continue;
    // A quality preset of "none" is handled below as an explicit instruction,
    // not as a setting. Passing it through here as well would put "Preset:
    // None" in front of the model, which reads as "no constraint" rather than
    // "no quality tags" — and a model given no constraint adds its own ladder.
    if (key === 'quality_preset' && String(value).toLowerCase() === 'none') continue;
    // "N/A" on the aspect selector means no ratio has been decided, so no
    // Aspect line goes out at all. Passing it through would put the literal
    // string "N/A" in front of the model as though it were a value, which is
    // the same mistake as sending a style called None. Added 27 Aug 2026.
    if (key === 'aspect_ratio' && value === 'N/A') continue;
    // No aspect line at all, on any model (16 Nov 2026, the owner: "across all
    // image and video models the llm doesnt need to see that"). The ratio is a
    // render setting; in the prompt it only leaked into the text (an h3
    // Detailed description opening on 16:9). MOSS Layout JSON still gets its
    // canvas size, through layoutLines, not this line.
    if (key === 'aspect_ratio') continue;
    // A preset is a LIST OF TAGS, and until 27 Aug 2026 only its name was
    // sent — so "Preset: Masterpiece" reached the model and the model wrote
    // whatever ladder it remembered. Every prompt file in prompts/image says
    // some version of "the user's preset supplies the exact ladder, the
    // registry copy is authoritative", and nothing made that true: the
    // registry copy went to the frontend and stopped there.
    //
    // Reported as a score-tag question — the owner's answer was "the score
    // should come from the quality preset" — and this is the whole of it.
    // Anima's Masterpiece carries `score_9, score_8, score_7` because the
    // owner put them there on 22 Aug; if he takes them out, they stop
    // appearing, which is what a registry being authoritative means. It also
    // ends the guessing on every other model at the same time.
    //
    // Only the four tag models declare presets, so this never fires on a
    // prose model, and no model is named here to decide it.
    if (key === 'quality_preset') {
      const ladder = model.quality_presets?.[value];
      parts.push(
        Array.isArray(ladder) && ladder.length
          ? `${label}: ${titleCase(value)} — use exactly these quality tags and no others, at the front of the prompt: ${ladder.join(', ')}`
          : `${label}: ${titleCase(value)}`
      );
      continue;
    }
    // A style is a LIST OF TAGS on the models that declare it as a map, and a
    // bare label on the ones that still declare it as a list.
    //
    // This is the quality-preset bug above, one control over, and it survived
    // that fix by four days short of a fortnight: only the style's NAME
    // travelled, so "Style: Painterly" reached the model and the model wrote
    // whatever it remembered painterly meaning. Reported by a user as the style
    // prompts not working. The control was firing the whole time — it just
    // carried nothing.
    //
    // Worded differently from the quality ladder on purpose. Quality tags are
    // a fixed block that goes at the front and admits nothing else; style tags
    // are direction that belongs in the tag section among everything else, so
    // this says "include" rather than "use exactly these and no others".
    //
    // `styles` as a plain array falls through to the bare label, titleCased,
    // which is byte-for-byte what every model did before this.
    //
    // **The instruction is worded per dialect, and that is the whole reason
    // this is not one string.** A style payload on a tag model is tags and
    // belongs in the tag list; the same payload on a prose model is a look to
    // write about, and telling Krea2 to "include these tags" would put comma
    // separated fragments into a natural-language prompt — the one failure
    // this project's non-negotiables name outright. Gated on `tag_style`,
    // which is present on exactly the two booru models and absent on the four
    // prose ones, so this is registry-driven and names no model.
    if (key === 'style') {
      const terms = Array.isArray(model.styles) ? null : model.styles?.[value];
      parts.push(
        Array.isArray(terms) && terms.length
          ? model.tag_style
            ? `${label}: ${value} — include these tags: ${terms.join(', ')}`
            : `${label}: ${value} — carry this look through the description: ${terms.join(', ')}`
          : `${label}: ${titleCase(value)}`
      );
      continue;
    }
    // A number picked on h3's Shots control. See server/shots.mjs.
    if (key === 'shots') {
      const line = shotsLine(controls);
      if (line) parts.push(line);
      continue;
    }
    if (key === 'duration') parts.push(`${label}: ${value} sec`);
    // In ltx.md's own words, "Generate audio" and "Silent" (it was "on" /
    // "off"). The instruction that makes Silent stick is its own line below.
    else if (key === 'audio') parts.push(`${label}: ${value ? 'Generate audio' : 'Silent'}`);
    else parts.push(`${label}: ${titleCase(value)}`);
  }
  // Labelled as settings, and told plainly not to write them into the prompt.
  //
  // Reported 22 Aug: changing the aspect ratio sometimes put the ratio into
  // the output - "2:3 portrait" arriving as a tag. These lines read as content
  // to a model because they sit in the user turn looking like everything else
  // in it. Aspect and creativity are instructions to the person's image
  // generator and to the writing, not things a prompt should contain, so the
  // line now says so once rather than hoping the model infers it.
  if (parts.length) {
    lines.push(`Settings (context for how to write, never text to include): ${parts.join(' · ')}`);
  }
  if (styleBlock) lines.push(styleInstruction(controls.style ?? model.default_style, styleBlock));
  // The canvas a layout's boxes are measured on, and any boxes the person
  // drew. See server/layout.mjs.
  lines.push(...layoutLines(model, controls));

  // Detail. The rule text is config, not code - see defaults.detail_levels in
  // config/models.yaml, which also explains why only the two notches at each
  // end are allowed to say they override the model's own format rules.
  //
  // Sent as its own line rather than folded into the Settings list above,
  // because it is an instruction about how to write and that list is
  // explicitly labelled as context that must never reach the output. Putting
  // a sentence like "specify every visually useful aspect" in there and then
  // telling the model to ignore it is a contradiction the 8B loses.
  // How far past the brief the model may go. Sits with the detail rule
  // because the two are the pair of axes the controls are built around:
  // creativity is how much may be invented, detail is how much gets written
  // down. Before this, creativity reached the model as a bare word.
  const creativity = creativityFor(model, controls);
  if (creativity?.rule) {
    lines.push(`Creativity - ${creativity.label}. ${creativity.rule}`);
    // A video model with a picture is animating THAT picture. Owner, 18 Sep
    // 2026: "when it comes to the video models it HAS TO use the input image
    // as a reference". Measured the same day, h3 at Wild invented the alley,
    // the steam, a mannequin in a red dress and the hair - fine with no
    // picture, a redesign of the frame with one. So the picture is pinned in
    // code at every notch rather than hoped for from ten rule texts.
    if (videoHasPicture(model, controls)) {
      lines.push(
        'A reference picture is attached. What it supplies, in the role it was given, stays exactly as the picture shows it at every Creativity setting. Creativity decides only what happens - the action, the camera, the cuts and the sound - never what is already in the picture.'
      );
    }
  }

  const detail = detailFor(model, controls);
  if (detail) {
    // With a shot count picked, each shot's share too. See server/shots.mjs.
    lines.push(`Detail level ${detail.level} of ${detail.of} - ${detail.label}. ${detail.rule}${detailShare(detail.rule, controls)}`);
  }

  // Audio off, as an instruction of its own. In the Settings list alone it was
  // context, and the model wrote sound into 12 of 12 LTX prompts with audio
  // off (2 Oct 2026) - the same trap detail and lighting were moved out of.
  if (controls.audio === false) {
    lines.push('Audio is off: this clip is silent. Write no sound at all - no noises, voices, music or ambience, and do not describe silence or quiet either. This overrides any rule about weaving in sound, including the detail level\'s.');
  }

  // Lighting, and only when somebody asked for it — see lightingFor.
  //
  // The standing rule goes out with the level rather than living in
  // house-rules, so it costs nothing on the prompts that do not use this and
  // never states a rule about a control that was not touched. Same call that
  // moved the Reasoning instructions out of house-rules on 5 Sep, and the
  // owner's again here.
  //
  // Its own line for the same reason detail has one: it is an instruction
  // about the picture, and the Settings list above is explicitly labelled as
  // context that must never reach the output. `lighting` is deliberately
  // absent from CONTROL_LABELS so it cannot appear in both.
  const lighting = lightingFor(model, controls);
  if (lighting) {
    const rule = model.lighting_rule ?? registry.defaults?.lighting_rule ?? '';
    lines.push(
      `Lighting level ${lighting.level} of ${lighting.of} - ${lighting.label}. ${lighting.rule}` +
        (rule ? ` ${rule}` : '')
    );
  }

  // Nothing is said here about segments that were switched off.
  //
  // There used to be a "Do NOT write ..." line, and it was the only
  // instruction in this file that contradicted the model's own prompt file.
  // The owner's call on 5 Sep 2026 replaced it: the system prompt is composed
  // from one block per segment, so a segment that is off is simply never
  // described and its example never shown. Nothing to override, because
  // nothing unwanted is said. See prompts.segmentTail.

  // An explicit length, when the person set one. Off by default, and when it
  // is off nothing is sent — every dialect measurement in this project was
  // taken with no length line at all, and a default here would silently
  // invalidate all of them.
  //
  // Placed AFTER the detail line and told to win, because the two can
  // contradict: the top detail notch says it "overrides any maximum length
  // this model's format normally expects", and a person who then typed 40
  // words meant the 40. Typing a number is the more deliberate act, so it
  // takes precedence.
  //
  // For tokens the model is given the rough word equivalent as well. It
  // cannot count its own tokens, and asking it to try is the h3 trap — SKILL
  // .md said "count it" about a character budget and the model spent 12,450
  // tokens of thinking counting, with nothing left for the answer. The real
  // enforcement is num_predict; this line only aims it.
  // The person's own standing instruction, from their account. Off unless
  // they wrote one; see custom_instruction in server/preferences.mjs for why
  // it lives in the user turn rather than in the system prompt.
  //
  // Placed here, with the other "how to write" lines, and told explicitly
  // that it cannot change the segment contract. Everything downstream — the
  // parser, the failure table, every dialect assertion — is built on the
  // segments this model declares, and a person typing "answer in one
  // paragraph" into a box in their settings must not be able to break that
  // for themselves in a way that reads as the app being broken.
  if (standing) {
    lines.push(
      `Standing instruction from this user, which applies to every prompt they ` +
        `ask for: "${standing}". Follow it where it does not conflict with this ` +
        `model's format. It never changes which segments you emit, their ` +
        `labels, or their order.`
    );
  }

  const length = lengthFor(controls);
  if (length) {
    lines.push(
      length.unit === 'words'
        ? `Length: approximately ${length.value} words. This takes precedence over the detail level above and over any length or tag count this model's format normally expects.`
        : `Length: your output will be cut off at ${length.value} tokens, roughly ${Math.round(length.value * 0.75)} words. Finish inside that. This takes precedence over the detail level above and over any length or tag count this model's format normally expects.`
    );
  }

  // The absence of a quality preset, chosen deliberately. Without this a model
  // given no guidance adds its own quality ladder - which is correct default
  // behaviour and exactly what "None" is asking it not to do.
  //
  // TWO spellings reach here and both mean the same thing. The UI injects a
  // "None" option with an empty value, which collectControls sends as `false`.
  // But a model whose REGISTRY declares a preset called `none` suppresses that
  // injected option — the registry's own wins where it exists — and then the
  // string "none" arrives instead. sdxl has declared one since it was written,
  // so its None has never emitted this instruction; illustrious, pony and
  // anima gained one on 27 Aug 2026 and inherited the same gap, which is how
  // it was spotted: Anima with the preset on None returned "masterpiece, best
  // quality, score_9, score_8, absurdres, newest".
  const noQuality =
    controls.quality_preset === false ||
    String(controls.quality_preset ?? '').toLowerCase() === 'none';
  if (noQuality) {
    lines.push('Quality preset: none. Add no quality, score or aesthetic tags of your own.');
  }

  // Tags the user picked from the database. They are already in this model's
  // syntax and carry their weights, so they must survive into the output —
  // house-rules is explicit that the user's intent wins.
  if (Array.isArray(controls.tags) && controls.tags.length) {
    lines.push(`Required tags (keep all of these, exactly as written): ${controls.tags.join(', ')}`);
  }

  // Text the person wants in the positive prompt exactly as typed - a LoRA
  // trigger word, an artist tag, a phrase that is known to work. Same contract
  // as the picked tags and stated the same way, because the failure mode is
  // the same one: a model that "improves" a trigger word has destroyed it.
  if (controls.positive) {
    lines.push(`Must appear in the positive prompt, exactly as written: ${controls.positive}`);
  }

  // Code puts both back if the model leaves them out: server/verbatim.mjs.
  // Not sent with Negative prompt switched off - the model is writing none,
  // and code makes the custom negative the whole negative instead.
  if (controls.negative && !omit.some((l) => /negative/i.test(l))) lines.push(`Must appear in the negative prompt, exactly as written: ${controls.negative}`);

  // The Camera section: tags on a tag model, a phrase on a prose one. See
  // defaults.camera_angles in config/models.yaml.
  const camera = cameraPicks(model, controls);
  if (camera.length) {
    lines.push(model.tag_style
      ? `Camera: include these tags: ${camera.join(', ')}`
      : `Camera: frame the picture as ${camera.join(', and ')}.`);
  }

  // Image-to-video. Stated as a fact, not as an instruction: wan.md already
  // says what to do about a first frame — don't re-describe it, spend the
  // words on motion and camera — and repeating that here would put the same
  // rule in two places that can drift apart. The description is short by
  // design; it exists so the subject layer can name what carries forward.
  //
  // `carriesImage` means the pictures for THIS model's reference lane are
  // attached to the same message. The three lanes are mutually exclusive by
  // template — an image model has image_references, wan has the frame pair,
  // h3 has the Director rows — so one flag covers all three, and the block
  // that is present is the one whose wording it changes.
  if (controls.i2v_reference) {
    if (carriesImage) {
      // The tagger's list is deliberately NOT repeated here. It is an
      // auto-injected guess at a picture the model is now looking at, and
      // a model handed both reads the list instead of the frame — which is
      // the whole reason the pictures started travelling. It comes back
      // below, when nothing can see it.
      lines.push(
        'First frame: the user supplied a reference image, and it is attached to this message. Look at it. What is in it is what the video opens on — describe the subject from the picture, not from the brief.'
      );
    } else {
      lines.push('First frame: the user supplied a reference image.');
      if (controls.i2v_reference.description) {
        lines.push(`You cannot see it. A tagger read it as: ${controls.i2v_reference.description}`);
      }
    }
  }

  // Wan also takes a first/last pair. Saying outright that the second image is
  // an END STATE is the load-bearing part: described as just another
  // reference, two images read as two subjects and both land in the subject
  // layer, which is the opposite of the one continuous action wan.md asks for.
  if (controls.i2v_last_reference) {
    lines.push(
      carriesImage
        // Which picture is which is load-bearing and cannot be left to
        // position alone: two attached photographs with no stated order are
        // two subjects, and reversing them describes the clip backwards.
        ? 'Last frame: the user supplied the ending image, attached second — the first frame is the first picture, this is the second. Look at both and describe the motion that carries the first into the last.'
        : 'Last frame: the user supplied the ending image. Describe the motion that carries the first frame into it.'
    );
    if (!carriesImage && controls.i2v_last_reference.description) {
      lines.push(`You cannot see it. A tagger read it as: ${controls.i2v_last_reference.description}`);
    }
  }

  // LTX Director: the timeline. The node concatenates global + every segment
  // into one string before the encoder sees it, which is why no timecode is
  // asked for in the output — see server/director.mjs for the quoted source.
  lines.push(...directorLines(model, controls));

  // The keyframe readings, numbered by the segment each belongs to. After the
  // timeline lines rather than inside them: the timeline is the person's
  // skeleton and these are what somebody saw in their pictures, and a reading
  // interleaved with the beats reads as more of the brief.
  lines.push(...keyframeLines(directorKeyframes(model, controls), keyframeReadings));

  // Label class per reference, not `<Picture N>` for everything — see
  // server/references.mjs, which follows the Director node's own rules.
  if (Array.isArray(controls.references) && controls.references.length) {
    // The mode picks which limits apply. It has already been resolved by
    // handleGenerate, so "Auto detect" never reaches here and the warnings
    // name a mode the person can actually act on.
    const { lines: refLines, warnings } = formatReferences(controls.references, controls.mode);
    const referenceHints = labelledLines ?? (usesLabels(controls) && controls.mode === 'REF2VA'
      ? pictureHintLines(controls.references, { cards: givenCast(controls) }) : null);
    if (referenceHints) {
      // User hints replace the legacy role instructions for pictures.
      // Video and audio retain their separate reference path.
      const others = refLines.filter((l) => !l.startsWith('- <Picture'));
      if (others.length) {
        lines.push('');
        lines.push('References:');
        lines.push(...others);
      }
      lines.push(...referenceHints);
    } else {
      lines.push('');
      lines.push('References:');
      lines.push(...refLines);
      // h3's per-picture readings, when they ran: what each labelled picture shows.
      lines.push(...pictureLines);
    }

    // The pictures, named by the label they were just given. These lines say
    // what each file's JOB is — frame anchor, style only, structure only —
    // which is the Director's contract and is not a description of anything.
    // A model that has only read them knows a <Subject 1> exists and has no
    // idea whose coat it is.
    //
    // The labels come from the caller rather than from `images` here, because
    // the caller is the side that knows which pictures actually went: one
    // over the ceiling, or one that arrived malformed, is a line here naming
    // a photograph that is not attached.
    if (carriesImage && attachedLabels.length) {
      lines.push('');
      lines.push(
        referenceHints
          ? `Attached images: ${attachedLabels.join(', ')}. Each image follows its source label.`
          : attachedLabels.length === 1
          ? `The picture for ${attachedLabels[0]} is attached to this message. Look at it — the line above says what it is FOR, the picture says what is in it.`
          : `The pictures for ${attachedLabels.join(', ')} are attached to this message, each one right after its label. Look at them — the lines above say what each one is FOR, the pictures say what is in them.`
      );
    }
    for (const w of warnings) console.warn(`[references] ${w}`);
  }

  // Reference images on the image models. A different formatter and a
  // different control key, deliberately: `references` above is the Director's
  // contract and answers to that node's label classes, while these answer to
  // nothing but the image prompt files. Merging them would mean one of the
  // two citing a convention with no reader — see server/imagerefs.mjs.
  // Image models only. The pictures were always gated by type (see
  // referenceImageParts vs videoReferenceParts), but these lines were not, so
  // a browser that switched anima -> h3 with cards still in memory put anima's
  // reference notes into h3's prompt. Fixed on the client 11 Sep 2026; gated
  // here as well so a stale tab cannot do it either.
  if (model.type !== 'video' &&
      Array.isArray(controls.image_references) && controls.image_references.length) {
    const analysed = Boolean(String(referenceAnalysis ?? '').trim());
    const { lines: refLines, warnings } = formatImageReferences(
      controls.image_references,
      registry.defaults ?? {},
      model,
      // A read picture is a carried picture as far as this formatter is
      // concerned: its one use of the flag is the "nothing reached the model"
      // warning, and something did.
      { carriesImage: carriesImage || analysed }
    );
    if (refLines.length) {
      lines.push('');
      lines.push(
        analysed
          // Neither of the two below. The pictures are not attached and the
          // model is not working blind — somebody already looked, and the
          // reading is further down this message. Saying "look at them" to a
          // model with nothing to look at is the same failure as telling a
          // model that can see that it cannot, one call later.
          ? 'Reference pictures the user attached. You are not being shown them — they have already been read for you, and that reading is below. These notes say what each picture is FOR and how closely to follow it:'
          : carriesImage
          // The pictures are attached to this message, in the order these
          // lines are numbered. Saying so is load-bearing twice over: it tells
          // the model the numbering is a correspondence rather than a label,
          // and it tells it that the notes ANNOTATE the picture rather than
          // replacing it — a model told only "reference 1: character" will
          // describe the note instead of looking.
          ? 'Reference images the user attached, in the order they are numbered below. Look at them. These notes say what each picture is FOR and how closely to follow it, which is the part you cannot see by looking — a photograph does not say it was attached for the lighting:'
          : 'Reference images the user attached. You cannot see the pictures — only these notes reached you, so do not describe them beyond what is written here:'
      );
      lines.push(...refLines);
    }
    for (const w of warnings) console.warn(`[image-references] ${w}`);

    // The reading itself, immediately under the notes it annotates rather
    // than at the end of the message. The notes say what each picture is FOR
    // and the reading says what is IN it, and they are numbered against each
    // other — putting the character canon or the candidate tags between them
    // would break a correspondence the model has to hold in its head.
    //
    // The rule goes first. It is the part that stops the model asking for the
    // picture, and a rule after the evidence is a rule the model has already
    // had a chance to disobey.
    if (analysed) {
      lines.push('');
      lines.push(BLUEPRINT_RULE);
      lines.push('');
      lines.push(String(referenceAnalysis).trim());
    }
  }

  // Canonical character appearance, looked up on this machine — see
  // server/character.mjs for why it resolves at all and what it refuses to
  // resolve. Built by the caller because it needs a danbooru round trip on a
  // cache miss and this function is synchronous.
  //
  // Placed after the reference images, but the precedence between the two is
  // stated in the text rather than implied by the order. Both answer the same
  // question — what does this person look like — and where they disagree the
  // person's own attached picture must win, because they chose it. Which
  // position a model weights more heavily is not something measured here, and
  // a rule that matters should not rest on an assumption about that.
  if (characterText) {
    lines.push('');
    lines.push(characterText);
  }

  // Real tags for what the brief describes: the candidates finder and the
  // paraphrase lexicon. Passed in since 30 Aug 2026 and never pushed until
  // 12 Sep, so neither list had ever reached a model - found wiring the
  // lexicon in.
  if (candidateText) {
    lines.push('');
    lines.push(candidateText);
  }

  return lines.join('\n');
}

/**
 * Resolve the detail slider to the level's label and rule text.
 *
 * Out-of-range or absent values fall back to the model's default rather than
 * failing: the control is new, and a saved library entry or a client that has
 * not reloaded will not carry it.
 */
/**
 * The creativity preset's rule text, or null when it has none.
 *
 * Presets without a `rule` are not an error — a model may override
 * `creativity_presets` in config/models.yaml with sampler values only, and
 * did for the whole life of this control before 30 Aug 2026. No rule means the
 * line is simply not sent, which is exactly how it behaved then.
 */
function creativityFor(model, controls) {
  const preset = controls?.creativity ?? model.default_creativity ?? 'balanced';
  const entry = (model.creativity_presets ?? {})[preset];
  if (!entry?.rule) return null;
  return { preset, label: titleCase(preset), rule: entry.rule };
}

/**
 * Whether a video generation carries a picture it has to stay true to: wan's
 * first or last frame, an image in h3's Director references (a motion or
 * voice file supplies no picture), or an LTX Director keyframe.
 */
function videoHasPicture(model, controls = {}) {
  if (model?.type !== 'video') return false;
  if (controls.i2v_reference || controls.i2v_last_reference) return true;
  const refs = Array.isArray(controls.references) ? controls.references : [];
  if (refs.some((r) => r && labelsFor(r)[0] === 'Picture')) return true;
  return directorKeyframes(model, controls).length > 0;
}

function detailFor(model, controls) {
  const table = model.detail_levels ?? {};
  const fallback = model.default_detail ?? 5;
  const raw = Number(controls?.detail);
  const level = Number.isFinite(raw) && table[raw] ? raw : fallback;
  const entry = table[level];
  if (!entry?.rule) return null;
  // `of` is counted, not written down. The ladder was five notches until
  // 4 Sep 2026 and is ten now; a model told "level 5 of 5" when 5 is the
  // middle notch would treat the middle as the ceiling.
  const of = Object.keys(table).filter((k) => Number.isFinite(Number(k))).length;
  return { level, of, label: entry.label ?? String(level), rule: entry.rule };
}

/**
 * The lighting level, or null when it is off or the model does not offer one.
 *
 * A user's scale, added 8 Sep 2026. Deliberately unlike detailFor above in
 * one way: **there is no fallback to a default with a rule**. Level 0 carries
 * no `rule`, level 0 is the default, and `!entry?.rule` returns null — so a
 * person who never touches the slider sends nothing and gets exactly the
 * prompt this app produced before the control existed. A ladder that started
 * at its neutral middle would have changed every prompt for everyone on the
 * day it shipped.
 *
 * The same line also handles the three video models, which declare
 * `lighting_levels: {}` to opt out: an empty table resolves no entry, so
 * nothing is injected and no code here names a model.
 */
function lightingFor(model, controls) {
  const table = model.lighting_levels ?? {};
  const fallback = model.default_lighting ?? 0;
  const raw = Number(controls?.lighting);
  const level = Number.isFinite(raw) && table[raw] ? raw : fallback;
  const entry = table[level];
  if (!entry?.rule) return null;
  // Counted the same way detail's is, and for the same reason — except the
  // ladder starts at 0, so the top notch is one less than the key count.
  const of = Object.keys(table).filter((k) => Number.isFinite(Number(k))).length - 1;
  return { level, of, label: entry.label ?? String(level), rule: entry.rule };
}

/**
 * The manual length control, or null when the person did not set one.
 *
 * Replaced the word counter that used to sit under the brief, which scored
 * the person's INPUT against `model.word_target` — the target for the model's
 * OUTPUT — and painted a normal-length brief red against a rule that did not
 * exist. `word_target` still feeds the tips line and `npm run dialect`; what
 * went is the counter, on the owner's call, 26 Aug 2026.
 *
 * Deliberately strict rather than forgiving. Everything else in this file
 * falls back to a default on a bad control, because those controls have
 * defaults; this one's default is OFF, so a value that cannot be read must be
 * refused loudly rather than quietly becoming no limit at all. A person who
 * typed 500 and got no limit would have no way to tell.
 *
 * Returns { unit, value } or null. Throws ControlError on a value that was
 * clearly meant as a limit and cannot be honoured.
 */
const LENGTH_MIN = 10;
const LENGTH_MAX = 4000;

// Tokens per word, the same ratio buildUserMessage quotes back to the model.
const TOKENS_PER_WORD = 1 / 0.75;

// How far above a word request the hard ceiling sits.
//
// Not padding for its own sake: the word count describes ONE segment, while
// num_predict caps the WHOLE response — which also carries a negative prompt
// and a reasoning segment, together about as long again as the prompt itself
// in every output measured. 3x leaves room for all of them and then some.
//
// **A guess, chosen to be generous.** The failure it prevents is a hang; the
// failure it could cause is a clipped reasoning segment on an answer that was
// already three times longer than asked for.
const WORD_LIMIT_HEADROOM = 3;

/**
 * The hard token ceiling for one generation, or undefined for none.
 *
 * A TOKEN limit is exact. The person asked to be cut off at N tokens and the
 * user turn says so in as many words.
 *
 * A WORD limit is not, and that stays true: buildUserMessage asks for
 * "approximately N words" and leaves the model to finish its segments, because
 * truncating mid-sentence would break the segment contract to enforce
 * something that was only ever approximate.
 *
 * **But "not a cut-off" was implemented as "no ceiling at all", and that is
 * what hangs the server.** Measured 30 Aug 2026: illustrious asked for 250
 * words returned no usable prompt at all — a runaway tag list that ran until
 * the 120s timeout, from `wet_boots, rainboots, rubber_boots` through
 * `skincare_routine, cosmetics, vanity`, carrying five hair colours and two
 * eye colours at once. The model had stopped describing the brief and started
 * reciting its vocabulary. On the words path nothing could stop it, because
 * num_predict was only ever sent for the tokens path.
 *
 * So the ceiling sits far above the request: a real answer never reaches it,
 * and a runaway hits it in seconds instead of hanging for two minutes.
 */
export function tokenBudget(maxLength) {
  if (!maxLength) return undefined;
  if (maxLength.unit === 'tokens') return maxLength.value;
  return Math.round(maxLength.value * TOKENS_PER_WORD * WORD_LIMIT_HEADROOM);
}

export function lengthFor(controls) {
  const raw = controls?.max_length;
  if (raw == null || raw === '' || raw === false) return null;

  if (typeof raw !== 'object' || Array.isArray(raw)) {
    throw new ControlError('max_length must be {unit, value}.');
  }
  const unit = String(raw.unit ?? '').toLowerCase();
  if (unit !== 'words' && unit !== 'tokens') {
    throw new ControlError('max_length unit must be "words" or "tokens".');
  }
  const value = Number(raw.value);
  if (!Number.isInteger(value)) {
    throw new ControlError(`max_length value must be a whole number of ${unit}.`);
  }
  if (value < LENGTH_MIN || value > LENGTH_MAX) {
    throw new ControlError(
      `max_length must be between ${LENGTH_MIN} and ${LENGTH_MAX} ${unit}; got ${value}.`
    );
  }
  return { unit, value };
}
