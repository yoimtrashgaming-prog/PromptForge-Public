// What chat knows and may use: its tools, guides, pictures, and how full it is.
import { EventEmitter } from 'node:events';
import { readFileSync } from 'node:fs';
import path from 'node:path';
import { Readable } from 'node:stream';
import {
  comfy, config, llm, PROMPT_SEPARATOR, prompts, registry, ROOT, storage, sysmon,
} from './context.mjs';
import { contextReport, summaryBlock, summaryRequest } from '../chat-compact.mjs';
import {
  chatLanguageLine, editToolFor, promptToolFor, renderSizeArgs, renderToolFor,
} from '../chat-prompt-tool.mjs';
import * as chatPictures from '../chatpictures.mjs';
import { MAX_LORAS, nativeSizeFor, RESOLUTION_TIERS, sizeFor } from '../comfyui.mjs';
import { fromDataUrl } from '../imageedit.mjs';
import { clockLine, runtimeContext } from '../prompts.mjs';
import { mayRender } from './access.mjs';
import { edit } from './edit.mjs';
import { backendTakesTools } from './llm-helpers.mjs';
import { handleRender, renderSetup } from './render.mjs';

/**
 * Chat's write_prompt tool definition, or null. Off with
 * `chat.prompt_tool: false` in config, and off for a backend model that
 * cannot take tools. See server/chat-prompt-tool.mjs.
 */
export async function chatPromptTool(llmModel) {
  if (config.chat?.prompt_tool === false) return null;
  const def = promptToolFor(registry.keys().map((k) => registry.get(k)));
  if (!def) return null;
  return (await backendTakesTools(llmModel)) ? def : null;
}

/**
 * Each model's guide for chat's read_guide, by model name: the reference
 * documents its writer is given, then its own prompt file - except where that
 * file is only this app's plumbing (house_rules: false, h3's app.md), so h3's
 * guide is MiniMax's skill and its two guides, exactly what its writer reads.
 */
export function chatGuides() {
  const guides = new Map();
  for (const key of registry.keys()) {
    const model = registry.get(key);
    const refs = [...(model.reference_files ?? []), ...Object.values(model.reference_files_by_mode ?? {}).flat()];
    const files = [...new Set([...refs, ...(model.house_rules === false || !model.system_prompt ? [] : [model.system_prompt])])];
    if (files.length) guides.set(model.name, files);
  }
  return guides;
}

/** The documents of one guide, each under its file name, read now. */
export function guideText(files = []) {
  const parts = [];
  for (const rel of files) {
    try {
      parts.push(`# ${path.basename(rel)}\n\n${readFileSync(path.join(ROOT, rel), 'utf8').trim()}`);
    } catch { /* a file gone since boot is left out */ }
  }
  return parts.join('\n\n---\n\n').slice(0, 80_000);
}

/**
 * Chat's render_picture tool definition, or null: off unless rendering is set
 * up, this person may render, and the chat model takes tools. Off with
 * `chat.render_tool: false`. Only models with a render workflow are offered.
 */
export async function chatRenderTool(llmModel, req) {
  if (config.chat?.render_tool === false || !comfy.enabled || !mayRender(req)) return null;
  const def = renderToolFor(registry.all().filter((m) => m.render?.workflow));
  if (!def) return null;
  return (await backendTakesTools(llmModel)) ? def : null;
}

/**
 * Chat's edit_picture tool definition, or null: off unless editing is set
 * up, this person may render, and the chat model takes tools. Off with
 * `chat.edit_tool: false`.
 */
export async function chatEditTool(llmModel, req) {
  if (config.chat?.edit_tool === false || !edit || !mayRender(req)) return null;
  return (await backendTakesTools(llmModel)) ? editToolFor(edit.label) : null;
}

/**
 * The picture chat's edit_picture works on: the newest one in the
 * conversation, whether an edit chat made (kept on disk with it) or pictures
 * the person sent (held in memory; all of one message's, the first being the
 * one edited). Returns { pictures: [{ type, bytes }] } or { error }.
 */
export function latestChatPictures(user, chat, held) {
  for (let i = chat.messages.length - 1; i >= 0; i -= 1) {
    const m = chat.messages[i];
    // One chat rendered counts too: it is the picture the person is looking at.
    const kept = m.edit?.picture ?? m.render?.picture;
    if (kept) {
      const file = storage.chatPicturePath(user, chat.id, kept);
      if (file) return { pictures: [{ type: 'image/png', bytes: readFileSync(file) }] };
    }
    if (m.pictures) {
      const urls = held?.get(i);
      if (!urls?.length) {
        return { error: 'The picture sent here is no longer held (sent pictures are kept in memory for two hours, and not across a restart). Attach it again.' };
      }
      return { pictures: urls.map(fromDataUrl).filter(Boolean).slice(0, edit.maxPictures) };
    }
  }
  return { error: 'There is no picture in this conversation to edit yet. Attach one.' };
}

/**
 * The prompt and the negative to render, from a finished generation's
 * segments: the first segment that is neither the negative nor an
 * explanation, and the negative the model wrote, if any. The same rule the
 * Render button follows in the browser (renderTexts in web/app.js).
 */
export function renderTextsFrom(model, segments = []) {
  const meta = new Set(model.meta_segments ?? []);
  const neg = segments.find((s) => /^negative prompt$/i.test(s.label));
  const pos = segments.find((s) => s !== neg && !meta.has(s.label) && String(s.body ?? '').trim());
  return { positive: String(pos?.body ?? '').trim(), negative: String(neg?.body ?? '').trim() };
}

/**
 * Settings for a render chat asked for (30 Nov 2026: the Render settings the
 * person picked). `saved` is what the page holds for this model — the same
 * settings the Render pop-out keeps, set from the Prompt tab or from chat's
 * own Render button: workflow, model file, sampler settings, LoRAs, size and
 * seed mode. Before this, chat always drew the starter at its first preset
 * with no LoRAs, so Krea2 was always Turbo whatever had been picked.
 *
 * Without saved settings (a model never set up in the pop-out): the starter
 * at its first preset with that file's own catalogue settings, as the pop-out
 * opens. A saved choice the server no longer offers (a file the owner
 * removed, a deleted LoRA, a workflow not approved) falls back to the
 * default quietly, as the pop-out does, so a stale pick never stops a render.
 *
 * Size: one named in chat wins, by the pop-out's own rules (an aspect alone
 * is the workflow's pixel count reshaped, a resolution is the short side, a
 * resolution alone keeps the workflow's shape); else the saved aspect and
 * resolution; else the workflow's size.
 *
 * @returns { settings, workflow } or { error }.
 */
export function chatRenderSettings(model, ask = {}, saved = null, user = null) {
  const pref = saved && typeof saved === 'object' && !Array.isArray(saved) ? saved : {};
  let workflow = typeof pref.workflow === 'string' && pref.workflow ? pref.workflow : null;
  let setup = renderSetup(model, { user, workflowId: workflow });
  // Your own workflow, deleted or not yet approved: the starter instead.
  if (workflow && (setup.error || !setup.ownWorkflow?.approved)) {
    workflow = null;
    setup = renderSetup(model);
  }
  if (setup.error) return { error: setup.error };
  const d = setup.defaults;
  const has = (k) => pref[k] !== undefined && pref[k] !== null && pref[k] !== '';
  const SAMPLING = ['steps', 'cfg', 'sampler', 'scheduler'];

  // The base: the workflow's own values, then (starter only) the model's
  // first preset over its file's own settings, as the pop-out opens.
  const base = { steps: d.steps, cfg: d.cfg, sampler: d.sampler, scheduler: d.scheduler, model_file: d.model_file };
  if (!workflow && setup.presets[0]) {
    const p = setup.presets[0];
    if (p.model_file) Object.assign(base, setOnly(setup.filePresets[p.model_file], SAMPLING));
    Object.assign(base, setOnly(p, [...SAMPLING, 'model_file']));
  }
  const file = has('model_file') && setup.modelFiles.includes(pref.model_file) ? pref.model_file : base.model_file;
  // A picked file with no saved numbers gets that file's own settings.
  if (file !== base.model_file) Object.assign(base, setOnly(setup.filePresets[file], SAMPLING));
  const samplers = comfy.lists?.samplers ?? [];
  const schedulers = comfy.lists?.schedulers ?? [];
  const num = (k, lo, hi) => {
    const n = Number(pref[k]);
    return has(k) && Number.isFinite(n) && n >= lo && n <= hi ? n : base[k];
  };

  const { aspect, tier } = renderSizeArgs(ask, RESOLUTION_TIERS);
  let size = null;
  if (aspect || tier) {
    size = tier ? sizeFor(aspect ?? `${d.width}:${d.height}`, tier) : nativeSizeFor(aspect, d.width, d.height);
  } else if (has('aspect') && /^\d+:\d+$/.test(String(pref.aspect))) {
    const t = Number(pref.tier);
    size = RESOLUTION_TIERS.includes(t) ? sizeFor(pref.aspect, t) : nativeSizeFor(pref.aspect, d.width, d.height);
  }
  size ??= { width: d.width, height: d.height };

  const loraFiles = new Set(setup.loras.map((l) => l.file));
  const loras = (Array.isArray(pref.loras) ? pref.loras : [])
    .filter((l) => l && l.on !== false && loraFiles.has(l.file))
    .slice(0, MAX_LORAS)
    .map((l) => {
      const s = Number(l.strength);
      return { file: l.file, strength: Number.isFinite(s) ? Math.min(2, Math.max(-1, s)) : 1 };
    });
  const fixed = Number(pref.seed);
  const seed = pref.seed_mode === 'fixed' && Number.isInteger(fixed) && fixed >= 0 ? fixed : Math.floor(Math.random() * 2 ** 32);
  return {
    workflow,
    settings: {
      steps: Math.round(num('steps', 1, comfy.caps?.max_steps ?? 200)),
      cfg: num('cfg', 0, 30),
      sampler: has('sampler') && (!samplers.length || samplers.includes(pref.sampler)) ? pref.sampler : base.sampler,
      scheduler: has('scheduler') && (!schedulers.length || schedulers.includes(pref.scheduler)) ? pref.scheduler : base.scheduler,
      model_file: file,
      text_encoder: has('text_encoder') && setup.textEncoders.includes(pref.text_encoder) ? pref.text_encoder : d.text_encoder,
      vae: has('vae') && setup.vaes.includes(pref.vae) ? pref.vae : d.vae,
      width: size.width,
      height: size.height,
      seed,
      loras,
    },
  };
}

/** The listed keys of `obj` that are set. */
function setOnly(obj, keys) {
  return Object.fromEntries(keys.filter((k) => obj?.[k] !== undefined && obj[k] !== null).map((k) => [k, obj[k]]));
}

/**
 * One render for chat: handleRender's POST itself, in process, with the
 * chat person's identity — so the permission, the queue, the VRAM check and
 * where the picture is kept are exactly the Render button's. Same stand-in
 * response as runPromptTool. The caller must have released chat's own queue
 * ticket first.
 *
 * @returns the done payload, or { error } in words the person can read.
 */
export async function runRenderTool(req, body, { onEvent, signal } = {}) {
  const fakeReq = Readable.from([Buffer.from(JSON.stringify(body))]);
  fakeReq.headers = req.headers;
  fakeReq.user = req.user;
  fakeReq.method = 'POST';
  const fakeRes = new EventEmitter();
  let buffer = '';
  let result = null;
  fakeRes.writeHead = () => fakeRes;
  fakeRes.flushHeaders = () => {};
  fakeRes.write = (chunk) => {
    buffer += String(chunk);
    let at;
    while ((at = buffer.indexOf('\n\n')) !== -1) {
      const frame = buffer.slice(0, at);
      buffer = buffer.slice(at + 2);
      const event = /^event: (.+)$/m.exec(frame)?.[1];
      const data = /^data: (.+)$/m.exec(frame)?.[1];
      if (!event || !data) continue;
      let payload;
      try { payload = JSON.parse(data); } catch { continue; }
      if (event === 'done') result = payload;
      else if (event === 'error') result = { error: payload.message ?? 'The render failed.' };
      else onEvent?.(event, payload);
    }
    return true;
  };
  fakeRes.end = (text) => {
    if (text && !result) {
      try { result = { error: JSON.parse(String(text)).message ?? 'The render was refused.' }; } catch { /* not JSON */ }
    }
    fakeRes.emit('finish');
    fakeRes.emit('close');
  };
  signal?.addEventListener('abort', () => fakeRes.emit('close'), { once: true });
  await handleRender(fakeReq, fakeRes, '/api/render', new URL('http://local/api/render'));
  return result ?? { error: 'The render returned nothing.' };
}

/**
 * What chat should know about this turn that its prompt file cannot: which
 * cards the box has (read live, so it never goes stale the way a written-in
 * "Tesla P40" did) and whether web search ran. Both measured 2 Oct 2026:
 * chat told a person their card was the P40 a fortnight after it left, and
 * with search off it wrote "Searching for..." and then guessed.
 */
//
// **Whether search ran is no longer in here (9 Nov 2026)** - see chatTurnNote.
// The system prompt has to stay the same from turn to turn or llama.cpp
// re-reads the whole conversation; the Search button changes per message.
async function chatContext() {
  const lines = [];
  const cards = await sysmon.hardware().catch(() => []);
  if (cards.length) {
    const list = cards.map((c) =>
      `${c.name}${c.architecture ? ` (${c.architecture}${c.compute ? `, compute ${c.compute}` : ''})` : ''}, ${c.vram_gb} GB`);
    lines.push(`The ${cards.length === 1 ? 'GPU' : 'GPUs'} in this server, read live from nvidia-smi just now: ${list.join('; ')}. This is the authority on the hardware; where anything else describes it differently, this wins.`);
  }
  if (!config.search?.enabled) {
    lines.push('Web search is not available on this server. You cannot look anything up; when an answer needs current information, say so.');
  }
  return lines.join('\n');
}

/**
 * What changes per message: the time, and whether search ran. Put in front
 * of the latest message for this request only, the way search results are,
 * so the system prompt and every earlier turn stay byte-identical and
 * llama.cpp's cache of them holds (9 Nov 2026).
 */
export function chatTurnNote(body, lang = 'en', { promptToolOff = false, promptModel = null, searchFailed = null } = {}) {
  const lines = [clockLine()];
  // The model picked in the chat settings (13 Nov 2026).
  if (promptModel && !promptToolOff) {
    lines.push(`The person has set every prompt to be written for ${promptModel}: prompt tool calls write for ${promptModel} whatever model they name.`);
  }
  // The person switched the prompt tool off (13 Nov 2026). Said, because the
  // chat prompt talks about a tool that is then missing from the call.
  if (promptToolOff) {
    lines.push('The person has switched the prompt writer tool off, so there is no write_prompt tool: ' +
      'prompts for this app\'s models are written and edited here, in this reply. ' +
      'read_guide opens the guide that model\'s own prompt writer works from.');
  }
  // The person's interface language (11 Nov 2026). Here, not in the system
  // prompt, so the system prompt stays the same for everyone and between turns.
  const language = chatLanguageLine(lang);
  if (language) lines.push(language);
  if (config.search?.enabled) {
    lines.push(body.search === true
      ? (searchFailed
        ? `Web search ran for this message and brought back nothing (${searchFailed}). There are no results; answer from what you know and say so.`
        : 'Web search ran for this message; its results are in front of the question.')
      : 'Web search did not run for this message: the Search button was off, and you cannot search on your own. Never say you are searching. When an answer needs current information, say so and suggest asking again with Search on.');
  }
  return `[${lines.join(' ')}]`;
}

/**
 * The context size chat is working within, per model. llama-swap is asked
 * (its /upstream/<model>/props), because the ceiling lives in its config and
 * differs per model with what fits beside the weights; the answer is cached
 * per model for the life of the process. Anything else - Ollama, a cloud
 * API, llama-swap not answering - falls back to llm.chat_context_tokens.
 */
const chatContextSizes = new Map();
export async function chatContextTokens(model) {
  const fallback = Number(config.llm?.chat_context_tokens) || 32768;
  if (!model) return fallback;
  if (chatContextSizes.has(model)) return chatContextSizes.get(model);
  if (llm.backend !== 'llamacpp') return fallback;
  try {
    const root = String(llm.baseUrl).replace(/\/v1\/?$/, '').replace(/\/$/, '');
    // llama-swap answers /running; a bare llama-server does not, and serves
    // /props itself. Only asked of a model that is already running: /upstream
    // would start one that is not.
    const runningRes = await fetch(`${root}/running`, { signal: AbortSignal.timeout(2000) });
    let propsUrl = `${root}/props`;
    if (runningRes.ok) {
      const running = await runningRes.json();
      if (!running?.running?.some((r) => r.model === model && r.state === 'ready')) return fallback;
      propsUrl = `${root}/upstream/${model}/props`;
    }
    const props = await fetch(propsUrl, { signal: AbortSignal.timeout(3000) }).then((r) => r.json());
    const n = Number(props?.default_generation_settings?.n_ctx);
    if (n > 0) {
      chatContextSizes.set(model, n);
      return n;
    }
  } catch { /* the fallback is the answer */ }
  return fallback;
}

/**
 * Summarise the older part of a conversation, in place of sending all of it
 * (9 Nov 2026; see server/chat-compact.mjs). Runs inside the chat's own
 * queue ticket, on the model the person picked. Returns the updated chat,
 * or the same one if it could not summarise - a failed summary is not a
 * failed turn; the context error, if it then comes, says what happened.
 */
export async function compactChat(user, chat, upto, { model, signal }) {
  const summary = await summariseChat(chat, upto, { model, signal });
  if (!summary) return chat;
  // A chat continued from another keeps where it came from and the prompts it
  // carried over; this replaces the record, and they are in no message here.
  const { from_id, from_title, carried } = chat.compacted ?? {};
  return storage.setChatCompaction(user, chat.id, { upto, summary, model, from_id, from_title, carried });
}

/** The model's summary of messages before `upto`, or '' when it could not. */
export async function summariseChat(chat, upto, { model, signal }) {
  const instruction = prompts.chatCompact?.() ?? null;
  if (!instruction) {
    console.warn('[chat] no prompts/chat/compact.md - not summarising');
    return '';
  }
  const name = (key) => registry.get(key)?.name ?? key;
  const out = [];
  const started = Date.now();
  for await (const ev of llm.stream({
    system: instruction,
    messages: [{ role: 'user', content: summaryRequest(chat, upto, name) }],
    model: model ?? undefined,
    temperature: 0.3,
    thinking: false,
    maxTokens: 2000,
    signal,
    mock: { chat: true, message: 'summarise' },
  })) {
    if (ev.type === 'token') out.push(ev.text);
  }
  const summary = out.join('').trim();
  if (summary) console.log(`[chat] summarised messages 0-${upto - 1} of ${chat.id} in ${Math.round((Date.now() - started) / 1000)}s (${summary.length} chars)`);
  return summary;
}

/**
 * The chat system prompt before any summary: the instruction, the date and
 * the box's own facts. One function for the turn and the meter, so the meter
 * counts what is actually sent. Null when the chat prompt is not loaded.
 */
export async function chatSystemBase() {
  const base = prompts.chat();
  // The date only: the time rides on the latest message (chatTurnNote), so
  // this stays identical all day and llama.cpp keeps its cache of the turns.
  return base ? [base, runtimeContext(new Date(), { clock: false }), await chatContext()].filter(Boolean).join(PROMPT_SEPARATOR) : null;
}

// The tool definitions ride along with every chat turn; about this many
// characters. Counted, not sent.
export const CHAT_TOOLS_ALLOWANCE = 'x'.repeat(4500);

/**
 * How full this chat's context is (11 Nov 2026), for the meter and for the
 * question at COMPACT_AT: contextReport over what the next turn would send.
 * `pending` is the message about to be sent, not stored yet.
 */
export async function chatContextFor(user, chat, model, { systemBase = null, pending = null } = {}) {
  const base = systemBase ?? (await chatSystemBase()) ?? '';
  const modelName = (key) => registry.get(key)?.name ?? key;
  const summary = chat ? summaryBlock(chat, modelName) : '';
  const contextTokens = await chatContextTokens(model);
  const report = contextReport(chat ?? { messages: [] }, {
    systemText: [base, summary, CHAT_TOOLS_ALLOWANCE].join(PROMPT_SEPARATOR),
    parts: { instructions: base, summary, tools: CHAT_TOOLS_ALLOWANCE },
    contextTokens,
    heldPictures: chat ? chatPictures.forChat(user, chat.id) : null,
    pending,
  });
  // The real size is only known once the model is loaded. Until then this is
  // the fallback, and a chat is not refused on a guess.
  return { ...report, guessed: llm.backend === 'llamacpp' && Boolean(model) && !chatContextSizes.has(model) };
}
