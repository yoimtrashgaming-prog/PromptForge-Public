// What the header shows.
import { existsSync } from 'node:fs';
import {
  auth, comfy, config, idleOffload, inferenceQueue, llm, prompts, registry, runtime, taggers, tags,
  training, userRender, version, visionTags,
} from './context.mjs';
import { KEEP_ALIVE_PRESETS, keepAliveLabel } from '../keepalive.mjs';
import { mediaTools } from '../media.mjs';
// Preferences moved out on 26 Aug 2026, when `language` was added and the
// count made the split obvious: storage.mjs defined seven and this file
// accepted four, with the other three storing nothing at all. The list of
// keys nothing accepts is explicit and tested now — see server/preferences.mjs.
import {
  CHAT_TEMPERATURE_RANGE, CUSTOM_INSTRUCTION_MAX, FONTS, LANGUAGES, REFERENCE_ANALYSIS, TEXT_SIZES,
  THEMES,
} from '../preferences.mjs';
import {
  CLIP_SECONDS, LANE_LIMITS, MODE_LIMITS, ROLE_LABEL, STREAM_MODES, TOTAL_SECONDS,
} from '../references.mjs';
import { isOwner } from './access.mjs';
import { edit } from './edit.mjs';
import { DIRECTOR_DOC, sendJSON } from './http.mjs';

export async function handleStatus(res, req) {
  // Both are cheap and neither throws. `resident` is what is actually in VRAM
  // right now, which is a different question from health()'s "is the
  // configured model installed" — and on a box five people share, with h3
  // overriding to a 27B that cannot sit alongside the 8B, it is the question
  // people actually have.
  const [health, resident, catalog, media] = await Promise.all([
    llm.health(),
    llm.resident(),
    // Sizes for the chat model selector. Cached inside llm.mjs for a minute,
    // so five people polling every 10s do not become 30 requests a minute at
    // Ollama for a list that changes when somebody runs a pull.
    llm.catalog(),
    // Cached after the first call, so this is free on the 10s poll.
    mediaTools(),
  ]);
  // Hide models the owner does not want offered in the pickers — other tools'
  // models sharing this Ollama (an embedding model, a Discord bot's model).
  // config.llm.hidden_models is a list of name prefixes; a model is hidden if
  // its name starts with any of them, so "eleanor" catches "eleanor:latest".
  // Cosmetic and per-machine: it shapes the Chat and "Written by" selectors,
  // which both read this payload. The configured model is never hidden.
  const hidden = config.llm?.hidden_models ?? [];
  const isHidden = (name) =>
    name !== llm.model && hidden.some((h) => String(name).startsWith(h));
  const shownHealth = {
    ...health,
    installed: (health.installed ?? []).filter((n) => !isHidden(n)),
  };
  // llama-swap reports no time left, so on that backend the countdown is
  // PromptForge's own idle clock, the one that will actually do the unload.
  // Null when nothing is scheduled ("Never unload"), which the topbar shows as
  // held or hides.
  const idleLeft = llm.backend === 'llamacpp' ? idleOffload.secondsLeft() : null;
  const shownResident = (resident ?? [])
    .filter((r) => !isHidden(r.model))
    .map((r) => (idleLeft == null ? r : { ...r, expires_in_seconds: Math.round(idleLeft) }));
  const shownCatalog = catalog ? catalog.filter((c) => !isHidden(c.model)) : catalog;

  sendJSON(res, 200, {
    ok: health.ok,
    llm: { ...shownHealth, resident: shownResident, catalog: shownCatalog },
    queue: inferenceQueue.stats(),
    prompts: prompts.info(),
    tags: tags.info(),
    taggers: taggers.info(),
    models: registry.keys().length,
    auth: auth.info(),
    // Folded into status rather than given its own route: the frontend already
    // polls this every 10s, and that same poll is what keeps a person counted
    // as present. A second endpoint would be a second timer for no gain.
    presence: auth.enabled
      ? { online: auth.onlineUsers(), you: req?.user?.username ?? null }
      : { online: [], you: null },
    // What ComfyUI is making right now, for the On the GPU panel — a render
    // from here or anything started in ComfyUI directly. Null with rendering
    // off. A PromptForge render's model key becomes its label here.
    // Workflows waiting for the owner's approval, counted for the owner only,
    // so the Render section can say so instead of the uploads sitting unseen
    // in Render models.
    render_pending: comfy.enabled && isOwner(req) ? userRender.pending().length : 0,
    comfyui: await (async () => {
      const a = await comfy.activity().catch(() => null);
      if (!a?.busy || a.busy.source !== 'promptforge') return a;
      const label = a.busy.model === 'edit' && edit ? `${edit.label} edit` : registry.get(a.busy.model)?.label;
      return { ...a, busy: { ...a.busy, model: label ?? a.busy.model } };
    })(),
    training: { backend: config.training?.backend ?? 'stub', enabled: training.enabled },
    search: { enabled: Boolean(config.search?.enabled) },
    // Who may read a reference image on this box. `options` is the same
    // constant the validator enforces, so the control cannot offer a value
    // that silently will not save — the reasoning the temperature band below
    // spells out. `llm_available` is separate and is about this server rather
    // than about the setting: the instruction file has to be on disk and
    // reference_vision.describe.enabled has to be on, and when it is not the
    // panel says so instead of offering a choice that does nothing.
    reference_analysis: {
      options: REFERENCE_ANALYSIS,
      llm_available: visionTags.describeEnabled,
    },
    // Whether the LTX Director may take keyframes. Served for the same reason
    // reference_analysis.llm_available is: the reader's instruction file has
    // to be on disk, and when it is not the upload is hidden rather than
    // offered as a control that silently does nothing.
    director_keyframes: { enabled: Boolean(prompts.directorKeyframe()) },
    // Served so the slider's bounds come from the same constant the validator
    // enforces. A frontend that picked its own range would offer values the
    // server drops, and the setting would appear not to save.
    chat: { temperature_range: CHAT_TEMPERATURE_RANGE },
    // Served for the same reason the range above is: the textarea and the
    // validator must not disagree about the number.
    custom_instruction_max: CUSTOM_INSTRUCTION_MAX,
    // The languages the interface can be drawn in, from the same constant the
    // validator enforces — same reasoning as the temperature band above. A
    // frontend offering a language the server rejects would look like the
    // setting not saving.
    languages: LANGUAGES,
    // How the app may look, per person. Served from the same constants the
    // validator enforces, so a selector cannot offer a theme that silently
    // will not save — the same reasoning as the chat temperature band.
    appearance: { themes: THEMES, fonts: FONTS, text_sizes: TEXT_SIZES },
    // Whether this process is older than the code on disk. Cheap - two small
    // file reads - and it is the difference between "restart it" as a guess
    // and as a fact.
    version: version.info(),
    // How long a model stays in VRAM after a request, and the options the
    // control offers. Served rather than written into the frontend so the
    // labels and the validator cannot drift apart, which is the same reasoning
    // as the chat temperature band.
    keep_alive: {
      value: llm.getKeepAlive(),
      label: keepAliveLabel(llm.getKeepAlive()),
      overridden: runtime.isOverridden(),
      presets: KEEP_ALIVE_PRESETS,
    },
    // H3 video references are described by sampling frames with ffmpeg. When
    // it is missing the upload still works and the traits are typed by hand,
    // so the panel needs to say which of those two it is doing.
    media,
    // The stream control's options, so the labels the person reads and the
    // keys formatReferences honours cannot drift apart. Same reasoning as the
    // chat temperature band above.
    references: {
      // The loosest set, kept under its old name for the panel's default copy
      // before a model is chosen. mode_limits is what the h3 panel reads once
      // there is a mode: the Director's caps differ per mode and applying
      // REF2VA's to all of them told people a video was fine in T2VA.
      lane_limits: LANE_LIMITS,
      mode_limits: MODE_LIMITS,
      clip_seconds: CLIP_SECONDS,
      total_seconds: TOTAL_SECONDS,
      // `emits` rides along now: the Director panel's identity badges have to
      // know that a video set to V+A produces BOTH a <Video N> and an <Audio N>,
      // and that is the fact labelsFor() reads. Sent rather than assumed, for
      // the same reason the labels themselves are.
      stream_modes: Object.entries(STREAM_MODES).map(([key, m]) => ({
        key,
        label: m.label,
        emits: m.emits,
      })),
      // role -> label class, so a tile's badge says what the prompt will say.
      role_labels: ROLE_LABEL,
      // Where the Director documentation is, or null when it has not been
      // fetched. Checked per poll rather than at boot so installing it does
      // not need a restart - same reasoning as the ffmpeg report above.
      director_doc: existsSync(DIRECTOR_DOC) ? '/api/docs/h3-director' : null,
    },
    // Whether the second-pass toggle can do anything. Gated on the
    // instruction file being loaded rather than on a registry flag: the
    // feature is one prompt file and applies to every model the same way, and
    // a switch that silently does nothing is worse than no switch.
    second_pass: Boolean(prompts.secondPass()),
    uptime_seconds: Math.round(process.uptime()),
  });
}
