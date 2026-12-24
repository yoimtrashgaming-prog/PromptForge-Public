// Choosing the model, its sampling and tools, and waiting for it to load.
import { config, guidance, llm, storage, toolbox } from './context.mjs';
import { chooseModel, ERR } from '../llm.mjs';
import { whoIs } from './access.mjs';

export function samplingFor(model, controls) {
  const preset = controls?.creativity ?? model.default_creativity ?? 'balanced';
  const table = model.creativity_presets ?? {};
  return table[preset] ?? table.balanced ?? {};
}

// ─────────────────────────────── routes ───────────────────────────────

// How long to keep waiting on a backend that says it is still loading, and
// how often to re-ask. The ceiling is deliberately below the 120s global
// request timeout so a genuinely stuck load still surfaces as an error
// rather than hanging until the socket dies.
export const MODEL_LOADING_RETRY_MS = 3000;
export const MODEL_LOADING_MAX_WAIT_MS = 90000;

export function sleep(ms, signal) {
  return new Promise((resolve) => {
    const timer = setTimeout(resolve, ms);
    signal?.addEventListener('abort', () => { clearTimeout(timer); resolve(); }, { once: true });
  });
}

/**
 * A tool call's arguments in the shape the backend will render.
 *
 * llm.mjs normalises what comes *in* to a JSON string, because that is the
 * OpenAI wire shape and one shape is easier to consume than two. Sending it
 * back is where the two diverge: Ollama's chat template treats `arguments` as
 * an object and walks its keys, so handing it a string produces
 *
 *   HTTP 400 — Value looks like object, but can't find closing '}' symbol
 *
 * on the round *after* the tool ran, which reads like the tool broke and is
 * actually the template refusing to render the model's own previous turn.
 * Measured against `qwen3.8-27b-heretic` on the P40, 30 Aug 2026, after three
 * perfectly good searches.
 *
 * Unparseable arguments become an empty object rather than throwing: the tool
 * has already answered, and losing the round to a malformed echo of a call
 * that worked would be the wrong failure.
 */
export function toolArgsForBackend(raw) {
  if ((llm.backend ?? 'ollama') !== 'ollama') return raw;
  if (raw && typeof raw === 'object') return raw;
  try {
    const parsed = JSON.parse(raw);
    return parsed && typeof parsed === 'object' ? parsed : {};
  } catch {
    return {};
  }
}

/**
 * The tools this generation may offer, or null for none.
 *
 * Four gates, and every one of them fails to null — which is the behaviour of
 * the day before tools existed, and the arm of the experiment that OBLITERATED
 * runs in:
 *
 *   1. `tools.enabled` in config/server.yaml, or PROMPTFORGE_TOOLS.
 *   2. The registry entry opting in. Only the booru dialects want a tag
 *      search; asking krea2 to look up `thigh_boots` before writing a
 *      paragraph of prose is a round trip spent on nothing.
 *   3. The tag database being open. server/tools.mjs returns no definitions
 *      without it, because a tool that always answers "unavailable" is worse
 *      than no tool.
 *   4. **The backend reporting the capability.** Checked 30 Aug 2026:
 *      `qwen3.8-27b-heretic`, `hf.co/unsloth/Qwen3.8-27B-GGUF:UD-Q3_K_XL` and
 *      `huihui_ai/qwen3.5-abliterated:9b` all report `tools`;
 *      `hf.co/OBLITERATUS/Qwen3.8-27B-OBLITERATED:Q4_K_M` does not. Sending a
 *      tools array to a model without the capability makes Ollama refuse the
 *      whole request, so this gate is what stops the feature breaking the one
 *      model that cannot use it.
 *
 * Unknown counts as no, the same call refineWithVision makes about vision: if
 * /api/tags could not be read we do not know, and guessing costs a failed
 * generation rather than a missing feature.
 */
export async function toolsFor(model, llmModel) {
  if (config.tools?.enabled !== true) return null;
  if (model.tools !== true) return null;
  // Two tools, offered independently. A model with a tag database and no
  // guidance documents gets one; a prose model with documents and no tag
  // style gets the other. Bailing when the tag search alone is unavailable
  // would have hidden the guidance tool behind a database it never needed.
  const defs = [
    ...toolbox.definitions({ variant: model.tag_style ?? 'underscore' }),
    ...guidance.definitions(model),
  ];
  if (!defs.length) return null;
  return (await backendTakesTools(llmModel)) ? defs : null;
}

/** Gate 4 of toolsFor, shared with chat's write_prompt tool. */
export async function backendTakesTools(llmModel) {
  const name = llmModel ?? llm.model;
  const rows = await llm.catalog();
  // Only ollama reports capabilities. Other backends either report no catalog
  // or, since llama-swap arrived, a catalog whose capability fields are all
  // null — which means "unknown", not "no". Reading that silence as absence
  // would switch tools off on every model the moment the backend changed, so
  // trust the config here. llama.cpp and vLLM both take an OpenAI tools array.
  if (rows == null || llm.backend !== 'ollama') return true;
  const tagged = (s) => (String(s).includes(':') ? String(s) : `${s}:latest`);
  const row = rows.find((r) => tagged(r.model) === tagged(name));
  return Boolean(row?.capabilities?.includes('tools'));
}

/**
 * Which model answers this turn.
 *
 * The selector is populated from what the backend has actually pulled, so a
 * name that is not installed means either a stale page or a hand-written
 * request. Both deserve the same answer — named, before a conversation is
 * created and before anyone waits in the queue — rather than a 30-second wait
 * ending in the backend's own 404.
 *
 * Absent means "no opinion", and the backend applies its configured default.
 * That is deliberately not the same as sending the configured name: one place
 * decides what the default is, which is the same rule chooseModel() follows
 * for prompt writing.
 *
 * A backend that cannot list what it holds — anything but Ollama — is trusted
 * rather than second-guessed. It loads one model at start, so the selector has
 * nothing to offer and this never fires.
 */
export async function resolveChatModel(wanted) {
  const name = String(wanted ?? '').trim();
  if (!name) return { model: null };
  const installed = (await llm.health())?.installed ?? [];
  if (installed.length && !installed.includes(name)) {
    return {
      error: {
        error: ERR.MODEL_NOT_INSTALLED,
        message: `${name} is not installed. Pick another model, or ask the owner to pull it.`,
      },
    };
  }
  return { model: name };
}

/**
 * The prompt writer this person chose under "Written by", when it is no longer
 * installed. Chat has always checked this (resolveChatModel above); generate
 * and refine did not, and a preference saved before the model was deleted -
 * six went on 30 Sep 2026 - ended every generation on "HTTP 404" and
 * llama-swap's raw JSON. Only the person's own choice is checked: a registry
 * pin or the configured default missing is the owner's problem and keeps the
 * backend's own error.
 */
export async function writerNotInstalled(model, req) {
  const prefs = storage.getPrefs(whoIs(req));
  const chosen = chooseModel(model, prefs);
  if (!chosen || model.llm_model || chosen !== String(prefs.prompt_llm ?? '').trim()) return null;
  const { error } = await resolveChatModel(chosen);
  return error
    ? { ...error, message: `${chosen}, picked under Written by, is not installed any more. Pick another model there, or ask the owner to pull it.` }
    : null;
}
