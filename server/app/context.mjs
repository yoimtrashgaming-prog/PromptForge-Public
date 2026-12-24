// Everything the server sets up once, in order: config, the registry, prompts, the LLM, the queue, storage, accounts. Loaded first; the rest imports from it.
import { copyFileSync, existsSync, mkdirSync, readFileSync } from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { createAuth } from '../auth.mjs';
import { createBenchmarks } from '../benchmarks.mjs';
import { createBenchRunner } from '../benchrun.mjs';
import { createCandidateFinder } from '../candidates.mjs';
import { createCharCast } from '../charcast.mjs';
import { createComfy } from '../comfyui.mjs';
import { loadConfig } from '../config.mjs';
import { createFeatureSetup } from '../featuresetup.mjs';
import { describeHolder, explainLoadFailure, freeOtherComfyUIs } from '../gpu-holders.mjs';
import { createGuidance } from '../guidance.mjs';
import { createH3Guides } from '../h3guides.mjs';
import { createIdleOffload, createRuntimeSettings } from '../keepalive.mjs';
import { createKeyframeCache } from '../keyframes.mjs';
import { createLexicon } from '../lexicon.mjs';
import { createLLM, speedOf } from '../llm.mjs';
import { createMetrics } from '../metrics.mjs';
import { rebaseDataPaths } from '../paths.mjs';
import { createPromptStore } from '../prompts.mjs';
import { createQueue } from '../queue.mjs';
import { createRandomizer } from '../randomizer.mjs';
import { loadRegistry } from '../registry.mjs';
import { createRenderModels } from '../rendermodels.mjs';
import { createRequestStore } from '../requests.mjs';
import { createSearch } from '../search.mjs';
import { createSharedImages } from '../sharedimages.mjs';
import { createStorage } from '../storage.mjs';
import { createSysmon } from '../sysmon.mjs';
import { createTaggerStore } from '../taggers.mjs';
import { createTaggerSetup } from '../taggersetup.mjs';
import { loadModifierVocabulary, tagPass } from '../tagpass.mjs';
import { createTagStore } from '../tags.mjs';
import { createToolbox } from '../tools.mjs';
import { createTraining } from '../training.mjs';
import { createTraitStore } from '../traits.mjs';
import { createUsageStore } from '../usage.mjs';
import { createUserRender } from '../userrender.mjs';
import { createVersionWatch } from '../version.mjs';
import { createVisionTags } from '../visiontags.mjs';
import { createWeightLinks } from '../weightlinks.mjs';

export const ROOT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..', '..');

// Per-model system_prompt swaps from PROMPTFORGE_PROMPTS, filled while the
// server config is read and consumed by loadRegistry below. Empty in every
// normal run — this exists so "how much of this prompt file is load-bearing"
// can be measured without editing the tracked registry on a live box.
const promptOverrides = new Map();

// ─────────────────────────────── boot ───────────────────────────────

// True when server.local.yaml names this machine's LLM server. Together with
// a saved data/backend.json it is what "already set up" means: the first-run
// setup opens for the owner only when neither exists, so a box configured the
// old way (the P40) never sees it.
export let localLlmConfigured = false;
// Same idea for who can connect: server.local.yaml naming server.bind (the
// P40 does) outranks the "Let other devices connect" switch.
let localBindConfigured = false;
// Every key server.local.yaml set, so the ComfyUI and LoRA training choices
// from the setup wizard can stand aside for a block set there by hand.
let localServerKeys = [];

function loadServerConfig() {
  const { config, applied, error } = loadConfig(ROOT, 'server');
  if (error || !config) {
    console.error(`FATAL: ${error ?? 'config/server.yaml could not be read'}`);
    process.exit(1);
  }
  // Named, not counted. "3 overrides applied" on a box behaving oddly is the
  // start of an investigation; the list is the end of one.
  if (applied.length) {
    console.log(`[config] server.local.yaml applied: ${applied.join(', ')}`);
  }
  localLlmConfigured = applied.some((k) => k === 'llm.backend' || k === 'llm.base_url');
  localBindConfigured = applied.includes('server.bind');
  localServerKeys = applied;
  return config;
}

/**
 * config/taggers.yaml is optional. Unlike server.yaml, its absence is not
 * fatal — it only powers Tab 3, and a box without the ONNX weights should
 * still run everything else.
 */
// Which tagger keys taggers.local.yaml set, so the Setup panel can say "set
// in taggers.local.yaml" rather than offer to change them.
export let localTaggerKeys = [];

function loadTaggerConfig() {
  const { config, applied, error } = loadConfig(ROOT, 'taggers');
  if (error) {
    // Not fatal, unlike server.yaml: this only powers Tab 3, and a box without
    // the ONNX weights should still run everything else.
    console.warn(`[taggers] ${error} — image analysis disabled`);
    return config ?? {};
  }
  if (applied.length) {
    console.log(`[config] taggers.local.yaml applied: ${applied.join(', ')}`);
  }
  localTaggerKeys = applied;
  // Paths the owner found or downloaded from the Setup panel, below
  // taggers.local.yaml and above the shared defaults.
  return taggerSetup.apply(config ?? {}, applied);
}

/**
 * Env overrides for the llm block, so a throwaway run can point at a
 * different backend or model without editing config/server.yaml. The cross
 * platform rules call for process.env with defaults; this is that. The file
 * stays the source of truth for the real deployment.
 *
 *   PROMPTFORGE_LLM_BACKEND=ollama PROMPTFORGE_LLM_MODEL=qwen3:1.7b npm start
 */
function applyEnvOverrides(config) {
  const llm = (config.llm ??= {});
  const map = {
    PROMPTFORGE_LLM_BACKEND: 'backend',
    PROMPTFORGE_LLM_MODEL: 'model',
    PROMPTFORGE_LLM_BASE_URL: 'base_url',
  };
  const applied = [];
  for (const [env, key] of Object.entries(map)) {
    if (process.env[env]) {
      llm[key] = process.env[env];
      applied.push(`${key}=${llm[key]}`);
    }
  }
  if (process.env.PROMPTFORGE_LLM_CONTEXT) {
    llm.context_length = Number(process.env.PROMPTFORGE_LLM_CONTEXT);
    applied.push(`context_length=${llm.context_length}`);
  }
  // Bind address. The one server-block setting that genuinely differs between
  // this box and the deployment box, and the reason it is here as well as in
  // the local config file is that a one-off LAN test should not mean editing
  // anything: PROMPTFORGE_BIND=0.0.0.0 npm start.
  if (process.env.PROMPTFORGE_BIND) {
    (config.server ??= {}).bind = process.env.PROMPTFORGE_BIND;
    applied.push(`bind=${config.server.bind}`);
  }
  // Port override so a test run can stand up its own server without
  // colliding with the one the user already has open on 8090.
  if (process.env.PROMPTFORGE_PORT) {
    (config.server ??= {}).port = Number(process.env.PROMPTFORGE_PORT);
    applied.push(`port=${config.server.port}`);
  }
  // PROMPTFORGE_MODEL_DEFAULTS=h3=some-model,wan=other - llm.model_defaults
  // from the environment, so a test can pin a target without a local file.
  if (process.env.PROMPTFORGE_MODEL_DEFAULTS) {
    const llm = (config.llm ??= {});
    llm.model_defaults = { ...(llm.model_defaults ?? {}) };
    for (const pair of process.env.PROMPTFORGE_MODEL_DEFAULTS.split(',')) {
      const at = pair.indexOf('=');
      if (at > 0) llm.model_defaults[pair.slice(0, at).trim()] = pair.slice(at + 1).trim();
    }
    applied.push(`model_defaults=${Object.keys(llm.model_defaults).join('+')}`);
  }
  // PROMPTFORGE_TLS=1 turns the HTTPS listener on - the container sets it,
  // since a compose file cannot reach into server.local.yaml.
  if (process.env.PROMPTFORGE_TLS) {
    ((config.server ??= {}).tls ??= {}).enabled = !['0', 'off', 'false'].includes(process.env.PROMPTFORGE_TLS);
    applied.push(`tls=${config.server.tls.enabled}`);
  }
  // PROMPTFORGE_AUTH=off drops back to the pre-auth header user model. The
  // suites that predate accounts (smoke, test-library) run that way, so
  // adding login did not require rewriting tests that were never about it.
  if (process.env.PROMPTFORGE_AUTH) {
    (config.auth ??= {}).enabled = !/^(off|false|0|no)$/i.test(process.env.PROMPTFORGE_AUTH);
    applied.push(`auth=${config.auth.enabled ? 'on' : 'off'}`);
  }
  // Which models can see pictures, comma-separated. For the test suites:
  // without it, a box whose server.local.yaml lists its own vision models
  // makes the suites' stub model blind, and the edit tests fail there only.
  if (process.env.PROMPTFORGE_VISION_MODELS !== undefined) {
    (config.reference_vision ??= {}).vision_models = process.env.PROMPTFORGE_VISION_MODELS.split(',').map((s) => s.trim()).filter(Boolean);
    applied.push(`vision_models=${config.reference_vision.vision_models.join('|')}`);
  }
  // The whole data directory, subtree included — accounts, the queue, model
  // requests, the run counter, training. Without this a test run rewrites the
  // real one.
  //
  // It moves the subtree because config names every path under `data/`
  // literally rather than joining it against `paths.data`, so rewriting
  // `paths.data` alone moved nothing anyone actually writes. See
  // server/paths.mjs — that bug is why the usage panel spent two days
  // reporting the test suite as its heaviest user.
  //
  // Applied BEFORE the two specific overrides below, so naming one of those
  // still wins.
  if (process.env.PROMPTFORGE_DATA_DIR) {
    const { moved } = rebaseDataPaths(
      (config.paths ??= {}),
      process.env.PROMPTFORGE_DATA_DIR,
      ROOT
    );
    // The moved keys by name. "data_dir=/tmp/x" on a box writing to the wrong
    // place is the start of an investigation; the list is the end of one.
    applied.push(
      `data_dir=${config.paths.data}${moved.length ? ` (+${moved.join(', ')})` : ''}`
    );
  }
  // So an auth test run writes accounts into a throwaway directory instead of
  // into the real data/users/ beside people's saved prompts.
  if (process.env.PROMPTFORGE_USERS_DIR) {
    (config.paths ??= {}).users = process.env.PROMPTFORGE_USERS_DIR;
    applied.push(`users_dir=${config.paths.users}`);
  }
  // Same reasoning for model requests: they are box-wide rather than per-user,
  // so a test run that submitted one would otherwise leave it sitting in the
  // owner's real list.
  if (process.env.PROMPTFORGE_REQUESTS_DIR) {
    (config.paths ??= {}).requests = process.env.PROMPTFORGE_REQUESTS_DIR;
    applied.push(`requests_dir=${config.paths.requests}`);
  }
  // Rendering on, against the ComfyUI at this URL — a stub in the render
  // suite. Never starts one (no dir), and turns the feature on only here.
  if (process.env.PROMPTFORGE_COMFYUI) {
    config.comfyui = { ...(config.comfyui ?? {}), enabled: true, url: process.env.PROMPTFORGE_COMFYUI, dir: '' };
    applied.push(`comfyui=${config.comfyui.url}`);
  }
  // Search off, so a test suite never reaches the network. The suites must run
  // on a box with no internet and give the same answer either way.
  if (process.env.PROMPTFORGE_SEARCH) {
    (config.search ??= {}).enabled = !/^(off|false|0|no)$/i.test(process.env.PROMPTFORGE_SEARCH);
    applied.push(`search=${config.search.enabled ? 'on' : 'off'}`);
  }
  // Tool calling on or off for the whole box, because the question of whether
  // it beats a bigger prompt file is decided by running the same briefs both
  // ways — and switching that with a config edit between arms is how a
  // measurement gets attributed to the wrong run.
  // Which house rules this box runs on. `v2` is the lean rewrite from 30 Aug
  // 2026 — same contract, 804 words against 1,090, and it opens with the job
  // instead of the prohibitions. Anything else is taken as a path, so a third
  // variant needs no code change.
  //
  // The shipped file stays the default and stays untouched. Reverting is this
  // variable going away, or one line in config/server.yaml.
  if (process.env.PROMPTFORGE_HOUSE_RULES) {
    const want = process.env.PROMPTFORGE_HOUSE_RULES;
    const rel =
      want === 'v2'
        ? 'prompts/_shared/house-rules-v2.md'
        : want === 'v1' || want === 'og'
          ? 'prompts/_shared/house-rules.md'
          : want;
    (config.prompts ??= {}).shared_prefix = rel;
    applied.push(`house_rules=${rel}`);
  }
  // Swap a model's system prompt file without editing config/models.yaml.
  //
  //   PROMPTFORGE_PROMPTS="illustrious=prompts/image/illustrious-min.md"
  //
  // Comma-separated `key=path` pairs. Added 2 Sep 2026 for the same reason
  // the house-rules switch exists: the question "how much of this file is
  // load-bearing" can only be answered by running the model against a shorter
  // one, and that must not mean editing the tracked registry on a live box.
  //
  // Applied to the raw config here rather than to the loaded registry, so
  // registry.mjs still validates the substitute the same way — a min file
  // whose segments disagree with models.yaml fails at boot, loudly, instead
  // of halfway through a measurement.
  if (process.env.PROMPTFORGE_PROMPTS) {
    for (const pair of process.env.PROMPTFORGE_PROMPTS.split(',')) {
      const [key, ...rest] = pair.split('=');
      const path = rest.join('=').trim();
      if (!key?.trim() || !path) continue;
      promptOverrides.set(key.trim(), path);
      applied.push(`prompt[${key.trim()}]=${path}`);
    }
  }
  // The global generation timeout. Only h3 overrides it in config/models.yaml,
  // and 120s is right for a deployment — a request that has hung should fail
  // rather than hold the card. It is wrong for reading output: a 27B at ~9
  // tokens a second on the P40 hits it mid-prompt on anima, and a truncated
  // answer is exactly the thing that cannot be judged.
  if (process.env.PROMPTFORGE_LLM_TIMEOUT) {
    (config.llm ??= {}).timeout_ms = Number(process.env.PROMPTFORGE_LLM_TIMEOUT);
    applied.push(`llm_timeout=${config.llm.timeout_ms}`);
  }
  if (process.env.PROMPTFORGE_CANDIDATES) {
    (config.candidates ??= {}).enabled = !/^(off|false|0|no)$/i.test(
      process.env.PROMPTFORGE_CANDIDATES
    );
    applied.push(`candidates=${config.candidates.enabled ? 'on' : 'off'}`);
  }
  if (process.env.PROMPTFORGE_TOOLS) {
    (config.tools ??= {}).enabled = !/^(off|false|0|no)$/i.test(process.env.PROMPTFORGE_TOOLS);
    applied.push(`tools=${config.tools.enabled ? 'on' : 'off'}`);
  }
  // The look-first reference pass, off. Same shape as the two above and there
  // for the same reason: it is a whole extra generation, so "what does this
  // actually cost" has to be answerable by running the same brief twice on
  // the same box rather than by editing config between the two runs.
  //
  // Off means the pictures go with the compile call, which is what this did
  // before 8 Sep 2026 — a working path, not a broken one.
  if (/^(off|false|0|no)$/i.test(process.env.PROMPTFORGE_REFERENCE_BLUEPRINT ?? '')) {
    (config.prompts ??= {}).reference_blueprint = '';
    applied.push('reference_blueprint=off');
  }
  if (applied.length) console.log(`[config] env overrides: ${applied.join(', ')}`);
  return config;
}

export const config = applyFeatureChoices(applyNetworkChoice(applyEnvOverrides(loadServerConfig())));

/**
 * Rendering and LoRA training as switched on from the setup wizard or the
 * Setup panel (4 Oct 2026), from data/comfyui.json and data/training.json.
 * Below server.local.yaml, and PROMPTFORGE_COMFYUI (the render suite's stub)
 * outranks the saved ComfyUI choice. See server/featuresetup.mjs.
 */
function applyFeatureChoices(cfg) {
  const setup = createFeatureSetup({ rootDir: ROOT, dataDir: cfg.paths?.data ?? 'data' });
  return setup.apply(cfg, process.env.PROMPTFORGE_COMFYUI ? [...localServerKeys, 'comfyui'] : localServerKeys);
}
export const featureSetup = createFeatureSetup({ rootDir: ROOT, dataDir: config.paths?.data ?? 'data' });
export const h3Guides = createH3Guides({ rootDir: ROOT, dataDir: config.paths?.data ?? 'data' });
// Where each optional feature is set, for the Setup panel: here, or by hand.
export function featureSource(block) {
  if (block === 'comfyui' && process.env.PROMPTFORGE_COMFYUI) return 'environment';
  if (localServerKeys.some((k) => k === block || k.startsWith(`${block}.`))) return 'local_config';
  return featureSetup.exists(block) ? 'setting' : 'default';
}

/**
 * "Let other devices connect" - the one setup question that decides who can
 * reach this install (22 Sep 2026). Saved to data/network.json by the owner's
 * switch; applied here, at boot, because a listener cannot change its address
 * while running. Where it sits: server.yaml < this < server.local.yaml < env.
 * So the P40, whose local file sets bind, and a container, whose compose file
 * sets PROMPTFORGE_BIND, are never moved by it.
 */
export function networkChoiceFile(cfg) {
  return path.resolve(ROOT, cfg.paths?.data ?? 'data', 'network.json');
}
export function bindSource() {
  if (process.env.PROMPTFORGE_BIND) return 'environment';
  if (localBindConfigured) return 'local_config';
  return existsSync(networkChoiceFile(config)) ? 'setting' : 'default';
}
function applyNetworkChoice(cfg) {
  if (process.env.PROMPTFORGE_BIND || localBindConfigured) return cfg;
  try {
    const file = networkChoiceFile(cfg);
    if (!existsSync(file)) return cfg;
    const saved = JSON.parse(readFileSync(file, 'utf8'));
    if (typeof saved.allow_remote === 'boolean') {
      (cfg.server ??= {}).bind = saved.allow_remote ? '0.0.0.0' : '127.0.0.1';
      console.log(`[config] data/network.json: other devices ${saved.allow_remote ? 'may' : 'may not'} connect`);
    }
  } catch (err) {
    console.warn(`[config] ignoring data/network.json: ${err.message}`);
  }
  return cfg;
}

export let registry;
try {
  registry = loadRegistry(ROOT, { prompts: promptOverrides });
} catch (err) {
  // Loud, naming the offending key. A broken registry must never boot into a
  // half-working dropdown.
  console.error(`FATAL: ${err.message}`);
  process.exit(1);
}

// llm.model_defaults: a per-machine default_llm_model per target. Which models
// exist is a property of the box, so the pin h3 needs on the P40 lives in that
// box's server.local.yaml rather than in the shared registry - where it named
// a model no other install has (PR #1 deleted it for that reason).
for (const [id, name] of Object.entries(config.llm?.model_defaults ?? {})) {
  const entry = registry.get(id);
  if (!entry) console.warn(`[config] llm.model_defaults.${id}: no such target in models.yaml — ignored`);
  else if (name) entry.default_llm_model = String(name);
}

export const prompts = createPromptStore(ROOT, config, registry);

export let llm;
try {
  // Every generation's measured speed goes to the metrics (and so to Grafana
  // when monitoring is on). `metrics` is created further down; the hook only
  // runs once requests arrive.
  llm = createLLM(config, {
    onUsage: (model, usage) => {
      const speed = speedOf(usage);
      if (speed) metrics.recordSpeed(model, speed);
    },
  });
} catch (err) {
  console.error(`FATAL: ${err.message}`);
  process.exit(1);
}

// Set just below; the queue reaches it through this binding.
export let idleOffload = null;

// Render from PromptForge (docs/render-plan.md). Off unless comfyui.enabled.
// `let`, not const: switching rendering on from the setup wizard builds it
// again (handleAdminComfySetup), so the first connect needs no restart.
export let comfy = createComfy(config, { rootDir: ROOT, dataDir: config.paths?.data ?? 'data' });

// Songs (YuE2) on a ComfyUI of their own (owner, 11 Dec 2026: songs render
// on the V100s, pictures stay on the 3080 Ti). `comfyui_audio` is laid over
// `comfyui`, so it only names what differs: its port, its card, a longer
// timeout. Both write renders to the same folder, so one readRender serves
// both. Unset, songs go to the picture ComfyUI.
const comfyAudio = config.comfyui_audio && config.comfyui?.enabled === true
  ? createComfy(
      { ...config, comfyui: { ...config.comfyui, ...config.comfyui_audio } },
      { rootDir: ROOT, dataDir: config.paths?.data ?? 'data' }
    )
  : null;
export const songComfy = () => comfyAudio ?? comfy;

/** The configured ComfyUI's port: comfy.freeIfIdle answers for that one, freeOtherComfyUIs for the rest. */
const comfyPort = () => {
  try {
    const u = new URL(config.comfyui?.url ?? 'http://127.0.0.1:8188');
    return Number(u.port || (u.protocol === 'https:' ? 443 : 80));
  } catch {
    return 8188;
  }
};

/** Free every idle ComfyUI holding the card before an LLM loads, and log what it did. */
export async function freeComfyUIsForLoad(why) {
  // ComfyUI on a card of its own (comfyui.gpu) is not in an LLM's way, and
  // freeing it would only make the next render load cold.
  if (comfy.enabled && !comfy.ownCard && (await comfy.freeIfIdle())) console.log(`[${why}] freed ComfyUI's models for an LLM load`);
  const other = await freeOtherComfyUIs({ exceptPort: comfyPort() }).catch(() => ({ freed: [], busy: [] }));
  for (const h of other.freed) console.log(`[${why}] freed ${describeHolder(h)} for an LLM load`);
  for (const h of other.busy) console.log(`[${why}] ${describeHolder(h)} is busy; left alone`);
}

/** An LLM error's message, plus what holds the GPU when a model could not load. */
export async function llmErrorMessage(err) {
  const why = await explainLoadFailure(err.verbatim ?? err.message).catch(() => null);
  return why ? `${err.message} ${why}` : err.message;
}
// The owner's catalogue of model files and LoRA corrections (stage 2).
export const renderModels = createRenderModels(ROOT, config.paths?.data ?? 'data');
// Everyone's own workflows and presets (stage 3).
export const userRender = createUserRender(ROOT, config);

export const inferenceQueue = createQueue({
  concurrency: config.llm?.num_parallel ?? 1,
  name: 'inference',
  onActivity: () => idleOffload?.touch(),
  // ComfyUI keeps its last model on the card after a render, so the next
  // render is fast. Beside a resident LLM that is measured to fit; what does
  // not fit is the LLM LOADING into a card ComfyUI is holding. So before any
  // LLM job, when nothing is resident (it is about to load), ComfyUI lets go.
  //
  // Not before an edit either: an edit mostly is ComfyUI, and runEdit frees
  // it itself when its writer has an LLM to load. Freeing here threw the
  // editor out before every edit, so each one ran cold (measured 4 Oct 2026:
  // 65 s a time with the 4-step LoRA, 26 s warm).
  //
  // Any idle ComfyUI, not just one this server holds or the configured one:
  // see freeIfIdle and server/gpu-holders.mjs.
  beforeStart: async (ticket) => {
    if (ticket.kind === 'render' || ticket.kind === 'edit') return;
    const resident = (await llm.resident().catch(() => null)) ?? [];
    if (!resident.length) await freeComfyUIsForLoad('render');
  },
});

// Unload after the keep_alive time idle, on llama-swap. Ollama applies
// keep_alive itself on every request, so this is llama.cpp only — see
// createIdleOffload for why PromptForge has to own the clock there.
//
// llm.offload_exempt names models this clock must leave alone, by name prefix.
// A coding agent on the owner's PC talks to llama-swap directly, so a long job
// on an already-loaded model is invisible here and the clock would unload it
// mid-job. An exempt model carries its own llama-swap ttl instead, which counts
// llama-swap's own traffic and so sees that agent.
const offloadExempt = config.llm?.offload_exempt ?? [];
idleOffload = createIdleOffload({
  getKeepAlive: () => llm.getKeepAlive(),
  isBusy: () => inferenceQueue.stats().depth > 0,
  unloadAll: () => llm.unloadAll({ skip: (m) => offloadExempt.some((p) => String(m).startsWith(p)) }),
  snapshot: () => llm.runningStates(),
  // Any client mid-answer on a model this clock would unload holds it, for up
  // to 15 minutes (20 Nov 2026). An exempt model is not unloaded here, so its
  // own answers hold nothing.
  busyModels: async () => (await llm.busyModels())?.filter((m) => !offloadExempt.some((p) => String(m).startsWith(p))) ?? null,
  maxHoldSeconds: 15 * 60,
});
if (llm.backend === 'llamacpp') {
  setInterval(() => {
    idleOffload.tick().catch((err) => console.error('[offload] idle tick failed:', err));
  }, 5000);
}

// A fresh install starts with the same tag data the P40 runs on: the Danbooru
// tag list (pulled 7 Sep 2026), the character table, and the paraphrase
// lexicon that Anima v4/v5 checks tags against. The lexicon was built against
// that exact tag list, so they ship as a matched set in data/seed/ and are
// copied into place only where nothing exists yet. A box with its own copies
// (the P40, refreshed by update-tags) is never touched, and the live files
// stay gitignored so a refresh never shows up as a change.
for (const [seed, target] of [
  ['tags.sqlite', config.tags?.db_path ?? 'data/tags/tags.sqlite'],
  ['character_traits.sqlite', config.traits?.table_path ?? 'data/tags/character_traits.sqlite'],
  ['danbooru-visual-paraphrases.json', config.lexicon?.path ?? 'data/tags/danbooru-visual-paraphrases.json'],
  ['character_series.json', 'data/tags/character_series.json'],
]) {
  const from = path.join(ROOT, 'data', 'seed', seed);
  const to = path.resolve(ROOT, target);
  if (existsSync(to) || !existsSync(from)) continue;
  try {
    mkdirSync(path.dirname(to), { recursive: true });
    copyFileSync(from, to);
    console.log(`[seed] ${target} copied from data/seed/ — first start on this install`);
  } catch (err) {
    console.warn(`[seed] could not copy ${seed}: ${err.message}`);
  }
}

// Missing tag database is a warning, never a boot failure.
export const tags = createTagStore(ROOT, config);

// Who else is in a series, for Describe - see server/charcast.mjs.
export const charCast = createCharCast({
  rootDir: ROOT,
  seriesPath: 'data/tags/character_series.json',
  tablePath: config.traits?.table_path ?? 'data/tags/character_traits.sqlite',
});

// The tag database as something the model can call, rather than something the
// prompt file has to describe. Built from the same store, so a database that
// failed to open means no tools offered — see server/tools.mjs.
// The owner's paraphrase lexicon: "beauty mark" is `mole`. Reviewed phrases
// only, each target checked against this same database on first use. See
// server/lexicon.mjs and `lexicon` in config/server.yaml.
export const lexicon = createLexicon(ROOT, config.lexicon ?? {}, tags);
export const lexiconFor = (model) => config.lexicon?.enabled === true && model.lexicon === true;

// A user's text-modifier vocabulary, which the third pass never remaps on a
// one-list prompt. Read once, from his own document.
const modifierWords = loadModifierVocabulary(ROOT, config.lexicon?.modifier_vocabulary);
if (config.lexicon?.modifier_vocabulary && !modifierWords.size) {
  console.warn(`[lexicon] no text modifiers read from ${config.lexicon.modifier_vocabulary}`);
}

/**
 * The third pass over one positive prompt — see server/tagpass.mjs.
 *
 * Booru models only. The label split and join happens for any of them, so a
 * labelled prompt never reaches anyone with its labels in; the lexicon's
 * replacements only where the model has it on. Logged whenever it changes
 * something, so a model that keeps writing the same fake tag is visible.
 */
export function thirdPass(model, text, { brief = '', spared = [] } = {}) {
  if (!model.tag_style) return text;
  const result = tagPass(text, {
    known: tags.loaded ? (t) => tags.postCount(t) > 0 : null,
    resolve: lexiconFor(model) ? (p, o) => lexicon.resolve(p, o) : null,
    allowed: [
      ...(config.lexicon?.always_valid ?? []),
      ...Object.values(model.quality_presets ?? {}).flat(),
      ...Object.values(model.styles ?? {}).flat(),
    ],
    spared,
    modifiers: modifierWords,
    variant: model.tag_style,
    context: brief,
  });
  const parts = [];
  if (result.replaced.length) parts.push(`replaced ${result.replaced.join(', ')}`);
  if (result.dropped.length) parts.push(`removed unverified ${result.dropped.join(', ')}`);
  if (result.moved.length) parts.push(`moved to modifiers ${result.moved.join(', ')}`);
  if (parts.length) console.log(`[lexicon] ${model.key}: ${parts.join('; ')}`);
  return result.text;
}

export const toolbox = createToolbox(tags, {
  limit: config.tools?.result_limit ?? 15,
  maxQueries: config.tools?.max_queries_per_call ?? 24,
  lexicon,
});
// Reference documents a model may open mid-generation. Same progressive
// disclosure a Codex skill gets: an index in the tool description, the
// document only when asked. See server/guidance.mjs.
export const guidance = createGuidance(ROOT);

// The same database, read the other way round: from the brief, before the
// first token, with no model in the loop. See server/candidates.mjs for why
// both exist and what each one cannot do.
export const candidates = createCandidateFinder(tags, config.candidates ?? {});

// Keyframe readings, kept between generations so a re-roll does not pay for
// the same picture twice. Process-local and bounded — see the header of
// server/keyframes.mjs.
//
// **Emptied by POST /api/prompts/reload**, and that is not housekeeping. A
// reading is the output of director-keyframe.md, which ships as a draft
// nobody has judged yet and is expected to be rewritten a few times. A cache
// that survived the reload would answer the next run with readings from the
// old instruction, and the person comparing two prompts would be measuring
// the wrong one — the exact trap scripts/lib/system-prompt.mjs exists to
// close on the other side of the app.
export const keyframeCache = createKeyframeCache();
// h3's reference picture readings, the same kind of cache for the same reason.
export const pictureCache = createKeyframeCache();

// The reference image cross-check. Built after the tag store because every tag
// the model adds is verified against it, and reads its instructions through
// prompts.referenceVision() on each call rather than capturing them here — so
// POST /api/prompts/reload changes the pass without a restart.
export const visionTags = createVisionTags({
  // Its own base url, falling back to the LLM's. These are the same backend on
  // an Ollama-only box and the fallback keeps that a no-op — but this pass
  // calls Ollama's NATIVE /api/chat with an image attached, which llama.cpp
  // does not serve. So the moment llm.backend moves to llamacpp for prompt
  // generation, vision has to keep pointing at Ollama or Tab 3's cross-check
  // starts 404ing. Set reference_vision.base_url in server.local.yaml when the
  // two diverge; leave it unset otherwise.
  baseUrl:
    config.reference_vision?.base_url ?? llm.baseUrl ?? 'http://127.0.0.1:11434/v1',
  // Which request shape carries the picture. `auto` follows this, which is
  // right whenever vision and generation share a server — and since 8 Sep 2026
  // on the P40 they do again, through llama-server's own --mmproj.
  // From `llm`, not config: the server picked in the Backend panel is saved in
  // data/backend.json and never reached config, so pictures kept going to the old one.
  backend: llm.backend ?? 'ollama',
  timeoutMs: config.llm?.timeout_ms,
  numCtx: config.llm?.context_length,
  tagStore: tags,
  getPrompt: () => prompts.referenceVision(),
  // The other arm — the model reads the picture and no tagger runs. Same
  // reason this is a function: POST /api/prompts/reload changes it without a
  // restart.
  getDescribePrompt: () => prompts.referenceTags(),
  settings: config.reference_vision ?? {},
});

// The one way this whole feature dies quietly, said out loud at boot.
//
// A picture has to reach a server that can decode it. Two ways to get that
// wrong, and neither throws — the route falls back to the taggers and the only
// symptom is that choosing the LLM never seems to do anything:
//
//   ollama transport, no ollama    the /api/chat this posts to does not exist
//   openai transport, no projector llama-server answers, but blind
//
// The second cannot be detected from here — it is a llama-swap start flag —
// which is exactly why reference_vision.vision_models exists and why an empty
// one on a non-ollama backend is worth a line at boot.
if (visionTags.describeEnabled) {
  const visionBackend = config.reference_vision?.transport
    ?? ((llm.backend ?? 'ollama') === 'ollama' ? 'ollama' : 'openai');
  const declared = config.reference_vision?.vision_models;
  if (visionBackend === 'openai' && declared === undefined) {
    // Absent, not empty. An empty list is a deliberate "none of them" and
    // needs no warning; absent means the gate falls back to asking /api/show,
    // which the OpenAI path does not serve — so every model reads as "did not
    // say", every one gets tried, and a blind one spends a real call to
    // return nothing.
    console.warn(
      '[vision-tags] images go to the OpenAI path and reference_vision.vision_models is not set — ' +
        'nothing here knows which llama-swap entries were started with --mmproj, so blind models will be tried anyway.'
    );
  }
}

// The sheets are this box's own measurements, kept in the data dir and out of
// git - see the note in server/benchmarks.mjs.
export const benchmarks = createBenchmarks(ROOT, { dir: path.join(config.paths?.data ?? 'data', 'benchmarks') });
export const traits = createTraitStore(ROOT, config);
export const storage = createStorage(ROOT, config);
// The shared image library — a picture and the prompt that made it. Nothing
// downstream of generation depends on it: it hands the browser an image and a
// block of text, and the existing reference card and brief do the rest.
export const sharedImages = createSharedImages(ROOT, config);
// A proxy to a real TrainFlow instance, wired only via config/server.local.yaml
// on the box - see server/training.mjs. Disabled (backend stays "stub") on
// every install that hasn't set training.backend: "trainflow" locally.
// `let` for the same reason as comfy: connecting TrainFlow from the setup
// wizard rebuilds it (handleAdminTrainingSetup), no restart.
export let training = createTraining(ROOT, config);
// Where a checkpoint or a LoRA lives, pasted in by hand once and shared by
// every pin that names that weight. See server/weightlinks.mjs for why this
// cannot be looked up automatically.
export const weightLinks = createWeightLinks(ROOT, config);
export const modelRequests = createRequestStore(ROOT, config);
// Per-model run counters, for the owner's "which of these can I delete"
// question. Written on every completed inference; read only by the admin
// panel. See server/usage.mjs — nothing downstream depends on it.
export const usageStats = createUsageStore(ROOT, config);
// Brief randomizer. Spawns scripts/randomizer.py per call — no LLM, no queue,
// no GPU. See server/randomizer.mjs.
export const randomizer = createRandomizer(ROOT, config);
// CPU, RAM and VRAM for the strip across the top. Read on its own fast poll,
// never fatal — see server/sysmon.mjs.
export const sysmon = createSysmon(config);

// The owner's "Run benchmark" button. Writes its sheet into the same folder
// the Benchmarks tab reads. See server/benchrun.mjs.
export const benchRunner = createBenchRunner({
  llm,
  queue: inferenceQueue,
  sysmon,
  speedOf,
  benchDir: path.resolve(ROOT, config.paths?.data ?? 'data', 'benchmarks'),
  owner: () => auth.ownerName || config.owner_username || 'owner',
});

// Settings a person changed through the UI, which outrank config/server.yaml
// and survive a restart. Applied here rather than inside createLLM so the
// backend has one owner of the value and this file decides where it came from.
// Which commit this process booted from, so it can notice when the working
// tree has moved on without it. See server/version.mjs for why the stale
// process is the right one to do the noticing.
export const version = createVersionWatch(ROOT);

export const runtime = createRuntimeSettings(ROOT, config);
llm.setKeepAlive(runtime.keepAlive());

// Matches the separator server/prompts.mjs composes with, so the runtime
// block reads as another section rather than a different kind of seam.
export const PROMPT_SEPARATOR = String.fromCharCode(10, 10) + '---' + String.fromCharCode(10, 10);

// Web search for chat. Enabled by config; every failure path inside it returns
// an empty result set with a reason, so a chat turn never fails because a
// search did.
export const search = createSearch(config);

// Image taggers. Separate file because the weights are machine-specific paths
// and server.yaml should stay portable. Missing config or missing weights are
// both warnings — Tab 3 reports itself unavailable rather than taking the
// server down.
export const taggerSetup = createTaggerSetup({ rootDir: ROOT, dataDir: config.paths?.data ?? 'data' });
export let taggerConfig = loadTaggerConfig();
// `let`, not const: the Setup panel rebuilds it after finding or downloading
// a tagger. Sessions load on first use, so a rebuild costs nothing and needs
// no restart. Nothing captures the old store - every use is per request.
export let taggers = createTaggerStore(taggerConfig, { rootDir: ROOT });
export function reloadTaggers() {
  taggerConfig = loadTaggerConfig();
  taggers = createTaggerStore(taggerConfig, { rootDir: ROOT });
}

export const auth = createAuth(ROOT, config);

// Prometheus-format metrics for the monitoring stack. No auth on its endpoint
// because Prometheus scrapes it and has no session — same call as /health.
export const metrics = createMetrics();

export const bind = config.server?.bind ?? '127.0.0.1';
export const port = config.server?.port ?? 8090;
export const tlsPort = config.server?.tls?.port ?? 8443;

// Another file cannot assign to a variable it imports, so those that need to call these.
export function setComfy(value) { return (comfy = value); }
export function setTraining(value) { return (training = value); }
