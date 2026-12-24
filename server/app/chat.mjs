// Chat: one turn, and the prompt tool it can call.
import { EventEmitter } from 'node:events';
import { readFileSync } from 'node:fs';
import { Readable } from 'node:stream';
import {
  CHAT_TOOLS_ALLOWANCE, chatContextFor, chatContextTokens, chatEditTool, chatGuides, chatPromptTool,
  chatRenderSettings, chatRenderTool, chatSystemBase, chatTurnNote, compactChat, guideText,
  latestChatPictures, renderTextsFrom, runRenderTool, summariseChat,
} from './chat-context.mjs';
import {
  comfy, config, inferenceQueue, llm, llmErrorMessage, metrics, PROMPT_SEPARATOR, registry, search,
  storage, taggers, usageStats, visionTags,
} from './context.mjs';
import { allCarriedPrompts, COMPACT_AT, FULL_AT, planReplay, summaryBlock } from '../chat-compact.mjs';
import {
  chatLanguageLine, chatModesOf, chatText, editReply, editToolArgs, guideToolFor, guideToolModel,
  namedFormats, pastedFormat, promptReply, promptToolArgs, relativeDetail, renderReply,
  renderToolArgs, stepDetail, withForcedModel,
} from '../chat-prompt-tool.mjs';
import * as chatPictures from '../chatpictures.mjs';
import { LLMError } from '../llm.mjs';
import { resolveAutoMode } from '../references.mjs';
import { whoIs } from './access.mjs';
import { edit, runEdit } from './edit.mjs';
import { handleGenerate } from './generate.mjs';
import { openSSE, readBody, sendJSON } from './http.mjs';
import { backendTakesTools, resolveChatModel, toolArgsForBackend } from './llm-helpers.mjs';
import { visionBytes } from './pictures.mjs';

/** Pictures one chat message may carry. */
const CHAT_MAX_PICTURES = 4;

/**
 * One real generation for chat's write_prompt tool: handleGenerate itself,
 * called in process with the chat person's own identity, so every step the
 * model's tab runs (character lookup, tools, cleanup, their switched-off
 * segments) runs here too. Its SSE goes into a stand-in response and is read
 * back as events. See server/chat-prompt-tool.mjs.
 *
 * Takes its own queue ticket like any generation, so the caller must have
 * released the chat's ticket first or this waits behind it forever.
 *
 * @returns { segments } on success, { refused, segments } on a refusal, or
 *          { error } in words the person can read.
 */
/**
 * A prompt tool call with no format named keeps the format chat last wrote
 * for that model in this conversation, the way the tab keeps its own. "Change
 * the lighting" on an I2VA prompt came back as REF2VA (10 Nov 2026) because
 * every call started from the default.
 */
function withRememberedFormat(args, chat) {
  if (args.error) return args;
  const settled = settledFormat(args, chat);
  if (settled.mode) return settled;
  const last = [...(chat?.messages ?? [])].reverse().find((m) => m.tool?.model === args.model.key && m.tool.mode);
  return last && (args.model.modes ?? []).includes(last.tool.mode) ? { ...args, mode: last.tool.mode } : args;
}

/**
 * A prompt tool call with the person's chat prompt settings applied
 * (13 Nov 2026, a user's ask: "I can't control the settings").
 *
 * A format set for this model, or a detail level or creativity set for all
 * models, is theirs and wins over anything the chat model sent. Left on Auto, the format is settled as above
 * and the detail steps from the last prompt this model wrote here — see
 * stepDetail in server/chat-prompt-tool.mjs.
 */
function withChatSettings(args, chat, prefs = {}) {
  if (args.error) return args;
  const format = prefs.chat_prompt_formats?.[args.model.key];
  let out = format && chatModesOf(args.model).includes(format)
    ? { ...args, mode: format }
    : withRememberedFormat(args, chat);
  // Only the formats chat may write (chat_modes in config/models.yaml): a
  // pasted Director prompt or a guess outside them gets the first of them.
  const allowed = chatModesOf(args.model);
  if (out.mode && allowed.length && !allowed.includes(out.mode)) {
    console.log(`[chat] format ${out.mode} -> ${allowed[0]} (not a chat format)`);
    out = { ...out, mode: allowed[0] };
  }
  if (typeof prefs.chat_prompt_creativity === 'string') out = { ...out, creativity: prefs.chat_prompt_creativity };
  if (Number.isInteger(prefs.chat_prompt_detail)) return { ...out, detail: prefs.chat_prompt_detail };
  const last = [...(chat?.messages ?? [])].reverse().find((m) => m.tool?.model === args.model.key);
  if (!last) return out;
  const previous = last.tool.detail ?? args.model.default_detail ?? 5;
  const said = [...(chat?.messages ?? [])].reverse().find((m) => m.role === 'user')?.content ?? '';
  const text = typeof said === 'string' ? said : '';
  const detail = stepDetail(relativeDetail(out.detail ?? null, previous, text), previous, text);
  if (out.detail != null && detail !== out.detail) {
    console.log(`[chat] detail ${out.detail} -> ${detail} (last prompt was ${previous})`);
  }
  // A longer or shorter version of the prompt just written arrives as that
  // prompt and a number, with no words about the change (13 Nov 2026: three
  // calls at detail 3, 5 and 3 came back word for word the same - the writer
  // given a finished prompt keeps it). Said in the brief, as a fact.
  const head = String(out.brief ?? '').trim().slice(0, 80);
  if (detail !== previous && head.length >= 40 && String(last.content ?? '').includes(head)) {
    const way = detail > previous ? 'longer and more detailed' : 'shorter and barer';
    return {
      ...out,
      detail,
      brief: `${out.brief}\n\nThe person wants this prompt written again, ${way} than it is now ` +
        `(detail ${previous} before, ${detail} now). Same scene, same events.`,
    };
  }
  return { ...out, detail };
}

/**
 * The format as the person's own words and their pasted prompt give it,
 * over the chat model's guess (12 Nov 2026: a pasted I2VA prompt went to the
 * writer as REF2VA). The latest message of theirs that names one format wins;
 * one that names several ("make this I2VA into REF2VA") is left to the chat
 * model. Otherwise a pasted prompt keeps the format it is in.
 */
function settledFormat(args, chat) {
  const said = (chat?.messages ?? []).filter((m) => m.role === 'user').map((m) => m.content ?? '');
  for (const text of said.reverse()) {
    const named = namedFormats(args.model, [text]);
    if (named.length === 1) return logFormat(args, named[0], 'named by the person');
    if (named.length > 1) return args;
  }
  const pasted = pastedFormat(args.model, args.brief, resolveAutoMode);
  return pasted ? logFormat(args, pasted, 'the pasted prompt') : args;
}

function logFormat(args, mode, why) {
  if (args.mode && args.mode !== mode) console.log(`[chat] format ${args.mode} -> ${mode} (${why})`);
  return { ...args, mode };
}

async function runPromptTool(req, model, brief, { onQueued, signal, llmModel, mode, detail, creativity } = {}) {
  // Only what chat asked for; everything else is the tab's default. The mode
  // too: sent as nothing, h3's Auto detect was never settled and the writer
  // got every guide and the seven-section REF2VA contract (12 Nov 2026).
  const controls = {};
  if (mode) controls.mode = mode;
  else if (model.modes?.length) {
    const allowed = chatModesOf(model);
    controls.mode = allowed.includes(model.default_mode) ? model.default_mode : allowed[0];
  }
  if (detail) controls.detail = detail;
  // The person's chat setting (13 Nov 2026), when this model has that preset.
  if (creativity && model.creativity_presets?.[creativity]) controls.creativity = creativity;
  const fakeReq = Readable.from([Buffer.from(JSON.stringify({ model: model.key, brief, controls }))]);
  fakeReq.headers = req.headers;
  fakeReq.user = req.user;
  fakeReq.method = 'POST';
  if (llmModel) fakeReq.chatLlm = llmModel;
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
      if (event === 'queued') onQueued?.(payload.position);
      else if (event === 'done') result = payload.refused ? { refused: true, segments: payload.segments ?? [] } : { segments: payload.segments ?? [] };
      else if (event === 'error') result = { error: payload.message ?? 'The prompt writer failed.' };
    }
    return true;
  };
  // A refusal before streaming starts (a bad model, a full queue) is a plain
  // JSON reply through sendJSON, which ends with the body.
  fakeRes.end = (body) => {
    if (body && !result) {
      try { result = { error: JSON.parse(String(body)).message ?? 'The prompt writer refused the request.' }; } catch { /* not JSON */ }
    }
    fakeRes.emit('finish');
    fakeRes.emit('close');
  };
  // The chat closing stops the generation, the way closing a tab does.
  signal?.addEventListener('abort', () => fakeRes.emit('close'), { once: true });
  await handleGenerate(fakeReq, fakeRes);
  return result ?? { error: 'The prompt writer returned nothing.' };
}

/**
 * POST /api/chat — a turn of conversation, streamed.
 *
 * Body: { id?, message, model?, pictures?: [{ type, data (base64) }] }.
 * Pictures are held in memory only - see server/chatpictures.mjs - and the
 * message may be empty when it carries one. Without an id a new conversation is created
 * and its id comes back on the first SSE event, so the client never has to
 * guess or poll for it.
 *
 * Shares the inference queue with prompt generation, because they share one
 * GPU. That is also why the ticket carries kind: 'chat' — the active users
 * panel should say "Chatting" rather than "Generating" for a conversation.
 *
 * Web search is absent, not stubbed. The spec has Qwen deciding via native
 * tool calling against a local SearXNG, which needs Docker — out of scope, and
 * `search.enabled` is false. The seam is the `searched` and `citations` fields
 * the stored message schema already carries.
 */
export async function handleChat(req, res) {
  let body;
  try {
    // Room for up to CHAT_MAX_PICTURES pictures as base64. The page shrinks
    // them before sending, so a real request is well under this.
    body = await readBody(req, 24 * 1024 * 1024);
  } catch (err) {
    return sendJSON(res, err.statusCode ?? 400, { error: 'bad_request', message: err.message });
  }

  // Retry (15 Nov 2026): answer the chat's last message again, without
  // saving it a second time. The page cuts the chat after that message first
  // (POST /api/chat/:id/cut). Its pictures are still held at its index, so
  // they replay as they did the first time.
  let retryOf = null;
  if (body.retry === true) {
    const existing = body.id ? storage.getChat(whoIs(req), body.id) : null;
    retryOf = existing?.messages.at(-1);
    if (retryOf?.role !== 'user') {
      return sendJSON(res, 400, { error: 'nothing_to_retry', message: 'There is no question at the end of this chat to answer again.' });
    }
    if (chatsGenerating.has(`${whoIs(req)}/${existing.id}`)) {
      return sendJSON(res, 409, { error: 'busy', message: 'This chat is still answering.' });
    }
    if (body.context_choice === 'new') {
      return sendJSON(res, 400, { error: 'retry_new_chat', message: 'Retry stays in this chat. Keep chatting or compact it instead.' });
    }
  }
  const text = retryOf ? String(retryOf.content ?? '') : String(body.message ?? '').trim();
  const pictureParts = !retryOf && Array.isArray(body.pictures) ? body.pictures : [];
  if (!retryOf && !text && !pictureParts.length) {
    return sendJSON(res, 400, { error: 'empty_message', message: 'Say something first.' });
  }
  if (pictureParts.length > CHAT_MAX_PICTURES) {
    return sendJSON(res, 400, {
      error: 'too_many_pictures',
      message: `Up to ${CHAT_MAX_PICTURES} pictures per message.`,
    });
  }

  const user = whoIs(req);
  // Composed per request, not at boot. The prompt store caches, and this
  // server is meant to run for weeks - a date baked in at startup would be
  // wrong by more than the model's own guess inside a fortnight.
  // The summary of an older stretch, when there is one, is added below.
  const systemBase = await chatSystemBase();
  if (!systemBase) {
    return sendJSON(res, 500, {
      error: 'prompt_unavailable',
      message: 'The chat system prompt is not loaded.',
    });
  }

  // Checked before anything is written or queued: an unusable model must not
  // cost a conversation file and a place in the line first.
  const picked = await resolveChatModel(body.model);
  if (picked.error) return sendJSON(res, 400, picked.error);
  // The interface language this person picked: chat answers in it, and the
  // lines code writes into a reply use it too.
  const lang = storage.getPrefs(user).language ?? 'en';
  const t = chatText(lang);
  // Also at the end of the system prompt: on the turn note alone the 27B
  // started in French and finished in English, pulled back by the English
  // tool descriptions. Fixed per person, so the cache still holds per chat.
  const systemFor = (s) => (chatLanguageLine(lang) ? `${s}${PROMPT_SEPARATOR}${chatLanguageLine(lang)}` : s);

  // Pictures: checked and decoded here, before a conversation file exists,
  // and never written anywhere - see server/chatpictures.mjs.
  const pictures = [];
  if (pictureParts.length) {
    const model = picked.model ?? llm.model;
    if ((await visionTags.canSee(model)) === false) {
      return sendJSON(res, 400, {
        error: 'no_vision',
        message: `${model} cannot see pictures. Pick a model marked vision.`,
      });
    }
    const limits = taggers.info().limits;
    for (const part of pictureParts) {
      const type = String(part?.type ?? '').toLowerCase();
      if (!limits.allowed_image_types.includes(type)) {
        return sendJSON(res, 415, { error: 'unsupported_type', message: `${type || 'That file'} is not a picture this can read.` });
      }
      const buf = Buffer.from(String(part?.data ?? ''), 'base64');
      if (!buf.length || buf.length > (limits.max_image_mb ?? 20) * 1024 * 1024) {
        return sendJSON(res, 413, { error: 'too_large', message: `Each picture must be under ${limits.max_image_mb ?? 20} MB.` });
      }
      const readable = await visionBytes(buf, type);
      const sent = readable === buf ? type : 'image/png';
      pictures.push(`data:${sent};base64,${readable.toString('base64')}`);
    }
  }

  // Existing conversation or a new one. A bad id is a 404 rather than a
  // silent new conversation, or a client bug quietly scatters orphans.
  let chat;
  // What the person chose at the context question (11 Nov 2026): 'keep'
  // sends as it is, 'compact' summarises the older part here, 'new' moves to
  // a fresh chat that starts from a summary of this one.
  const choice = ['keep', 'compact', 'new'].includes(body.context_choice) ? body.context_choice : null;
  let continueFrom = null;
  if (body.id) {
    chat = storage.getChat(user, body.id);
    if (!chat) {
      return sendJSON(res, 404, { error: 'not_found', message: `No conversation ${body.id}` });
    }
    // Asked before anything is saved, so answering and sending again does
    // not store the message twice. Counted with this message in it.
    if (choice !== 'new') {
      const context = await chatContextFor(user, chat, picked.model ?? llm.model, {
        systemBase,
        // A retry's question is already in the chat.
        pending: retryOf ? null : { role: 'user', content: text, pictures: pictures.length },
      });
      const share = context.limit ? context.used / context.limit : 0;
      if (share >= FULL_AT && choice !== 'compact' && !context.guessed) {
        return sendJSON(res, 409, { error: 'context_full', message: 'This chat is full. Compact it, or continue in a new chat.', context });
      }
      if (share >= COMPACT_AT && !choice) {
        return sendJSON(res, 409, { error: 'context_high', message: 'This chat is getting long.', context });
      }
    } else {
      continueFrom = chat;
    }
  }
  if (!chat || continueFrom) {
    chat = storage.createChat(user, { model: picked.model ?? llm.model });
  }

  // Persisted before a single token is generated. If the box dies mid-answer,
  // what the person said survives — losing their question as well as the
  // answer would be the worse half of that failure.
  //
  // The model rides along so a switch mid-conversation is recorded even if the
  // answer then fails: reopening it has to reselect what was actually last
  // asked for, not what it was opened with.
  // One reply at a time in a chat. A second tab with it open could send while
  // the first was answering: the two replies landed between each other, and
  // Stop reached only one. Nothing may wait between here and the
  // chatsGenerating.add below, or two sends could both pass.
  const key = `${user}/${chat.id}`;
  if (chatsGenerating.has(key)) {
    return sendJSON(res, 409, { error: 'busy', message: 'This chat is still answering another message.' });
  }
  if (retryOf && storage.getChat(user, chat.id)?.messages.at(-1)?.role !== 'user') {
    return sendJSON(res, 409, { error: 'busy', message: 'This was already answered.' });
  }
  // A retry's question is saved already; it is answered as it stands.
  if (!retryOf) {
    chat = storage.appendMessage(user, chat.id, {
      role: 'user',
      content: text,
      ...(picked.model ? { model: picked.model } : {}),
      // A count only. The pictures themselves stay in memory.
      ...(pictures.length ? { pictures: pictures.length } : {}),
    });
    if (pictures.length) chatPictures.hold(user, chat.id, chat.messages.length - 1, pictures);
  }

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
  //
  // **Chat no longer listens (13 Nov 2026).** Chat has no Stop button, so the
  // only thing a close ever meant here was the connection dropping — over the
  // overlay network, with the owner's PC busy rendering — and it cost the
  // reply: generation stopped, nothing was saved, and the page showed the half
  // that had arrived as if it were finished. Now the reply runs to the end and
  // is saved; the page sees the stream end without `done` and fetches it (see
  // recoverChatReply in web/app.js).
  //
  // **Stop (14 Nov 2026).** `abort` fires on one thing only: the person
  // pressing Stop, which is its own request (POST /api/chat/:id/stop), never
  // inferred from a connection closing. It closes the stream to the LLM so
  // the GPU stops, cancels a prompt writer, render or edit chat started, and
  // leaves the line if the turn is still waiting in it. What had streamed is
  // saved, marked stopped; see the catch below.
  chatsGenerating.add(key);
  chatFailures.delete(key);
  chatStops.set(key, abort);
  // Rejects on Stop, for the waits that take no signal (the queue).
  const stopped = new Promise((_, reject) => {
    abort.signal.addEventListener('abort', () => reject(chatStopError()), { once: true });
  });
  stopped.catch(() => {});
  const stopCheck = () => { if (abort.signal.aborted) throw chatStopError(); };

  sse.send('chat', { id: chat.id, title: chat.title });

  const ticket = inferenceQueue.enqueue({ user, model: picked.model ?? llm.model, kind: 'chat' });
  ticket.onPosition((position) => {
    if (position > 0) sse.send('queued', { position });
  });

  const collected = [];
  let usage = null;
  // For a stopped reply's saved message, set once a search has run.
  let searchedSoFar = null;
  let citationsSoFar = [];

  try {
    // Answered even when the page has gone while it waited: the message is
    // saved already, and a reply under it is what the page comes back for.
    // A Stop while waiting leaves the line (the finally releases the ticket).
    await Promise.race([ticket.started, stopped]);

    // ── web search, when the button is on ──
    //
    // Before the answer starts, not during it. The spec has the model deciding
    // via tool calling; the owner asked for an explicit toggle, so the search
    // is a plain step here and the person always knows whether it happened.
    //
    // A failed search is not a failed turn. `searched` records what was asked
    // and what came back either way, so a stored conversation says plainly
    // whether its answer had sources behind it.
    let searchContext = null;
    let searched = null;
    let citations = [];
    if (body.search === true) {
      sse.send('searching', { query: text });
      const found = await search.run(text);
      searched = { query: found.query, results: found.results.length, detail: found.detail ?? null };
      citations = found.results.map((r) => ({ n: r.n, url: r.url, title: r.title, domain: r.domain }));
      searchContext = search.asContext(found);
      sse.send('searched', {
        query: found.query,
        ok: found.ok,
        detail: found.detail ?? null,
        results: citations,
      });
      searchedSoFar = searched;
      citationsSoFar = citations;
      // The search takes no signal; a Stop during it lands here.
      stopCheck();
    }

    // ── summary, near the context ceiling (9 Nov 2026) ──
    //
    // Nothing is dropped silently: past COMPACT_AT of the model's context the
    // older stretch is summarised by the model itself, the page says so, and
    // the recent messages and the latest prompt per model go on word for
    // word. See server/chat-compact.mjs. Only when the person chose it (11
    // Nov 2026): the page asks at COMPACT_AT, and this turn carries the answer.
    const modelName = (key) => registry.get(key)?.name ?? key;

    // "Continue in a new chat": the whole old chat summarised into this new
    // one, with its latest prompt per model word for word. The old chat is
    // left exactly as it was.
    if (continueFrom) {
      sse.send('status', { state: 'continuing' });
      let summary = '';
      try {
        summary = await summariseChat(continueFrom, continueFrom.messages.length, { model: picked.model, signal: abort.signal });
      } catch (err) {
        if (abort.signal.aborted) throw err;
        console.warn(`[chat] summary for a new chat failed: ${err.message}`);
      }
      if (summary) {
        chat = storage.setChatCompaction(user, chat.id, {
          upto: 0,
          summary,
          model: picked.model,
          from_id: continueFrom.id,
          from_title: continueFrom.title,
          carried: allCarriedPrompts(continueFrom, modelName),
        });
      }
      sse.send('continued', { from_id: continueFrom.id, from_title: continueFrom.title, ok: Boolean(summary) });
    }

    if (choice === 'compact') {
      const contextTokens = await chatContextTokens(picked.model ?? llm.model);
      const heldNow = chatPictures.forChat(user, chat.id);
      const plan = planReplay(chat, {
        systemText: [systemBase, summaryBlock(chat, modelName), CHAT_TOOLS_ALLOWANCE].join(PROMPT_SEPARATOR),
        contextTokens,
        heldPictures: heldNow,
      });
      if (plan.compact) {
        sse.send('status', { state: 'compacting' });
        try {
          const before = chat.compacted?.upto ?? 0;
          chat = await compactChat(user, chat, plan.compact.upto, { model: picked.model, signal: abort.signal });
          if ((chat.compacted?.upto ?? 0) > before) sse.send('compacted', { upto: chat.compacted.upto });
        } catch (err) {
          if (abort.signal.aborted) throw err;
          console.warn(`[chat] summary failed, sending the conversation as it is: ${err.message}`);
        }
      }
    }
    const system = systemFor([systemBase, summaryBlock(chat, modelName)].filter(Boolean).join(PROMPT_SEPARATOR));
    const replayFrom = Math.min(chat.compacted?.upto ?? 0, chat.messages.length);

    sse.send('status', { state: 'generating' });
    usageStats.record(picked.model ?? llm.model);
    metrics.incGenerations(picked.model ?? llm.model);

    // The whole conversation, not just the latest turn — that is what makes
    // it a conversation. Nothing here trims silently, because a silent trim
    // that drops the message someone is referring to is worse than an honest
    // context error; near the ceiling the older stretch is summarised above,
    // and from then on this replays from the end of that summary.
    //
    // A picture is replayed with the message it came with for as long as it is
    // held, so a follow-up question can still look at it. One no longer held
    // (a restart, or two idle hours), or a switch to a model that cannot see,
    // leaves a note in its place rather than the model guessing.
    const held = chatPictures.forChat(user, chat.id);
    const sees = held ? (await visionTags.canSee(picked.model ?? llm.model)) !== false : false;
    // write_prompt: a prompt for one of the app's models, from that model's
    // own writer. See server/chat-prompt-tool.mjs and runPromptTool.
    // Off when the person has switched it off (13 Nov 2026): chat writes and
    // edits prompts itself. Render and edit_picture are separate switches.
    const promptToolOff = storage.getPrefs(user).chat_prompt_tool === false && config.chat?.prompt_tool !== false;
    const promptTool = promptToolOff ? null : await chatPromptTool(picked.model ?? llm.model);
    // render_picture: the same, then a render. See runRenderTool.
    const renderTool = await chatRenderTool(picked.model ?? llm.model, req);
    // edit_picture: the latest picture here, changed. See runEdit.
    const editTool = await chatEditTool(picked.model ?? llm.model, req);
    // read_guide: with the prompt tool off, the guide that model's own writer
    // uses, so chat writes from it rather than guessing (17 Nov 2026).
    const guides = promptToolOff ? chatGuides() : new Map();
    const guideTool = promptToolOff && (await backendTakesTools(picked.model ?? llm.model)) ? guideToolFor(guides) : null;
    const chatTools = [promptTool, renderTool, editTool, guideTool].filter(Boolean);
    // Indices stay absolute: held pictures and tool call ids are keyed by them.
    const history = chat.messages.slice(replayFrom).flatMap((m, j) => {
      const i = replayFrom + j;
      // A reply the tool wrote goes back as the tool call and its result.
      // Replayed as plain assistant text, it taught the model to write the
      // next prompt itself and copy the "written by the Krea2 prompt writer"
      // line onto it (2 Oct 2026) - a false label on its own work.
      if (m.tool && chatTools.some((t) => t.function.name === m.tool.name)) {
        const callId = `call_${i}`;
        return [
          {
            role: 'assistant',
            content: '',
            tool_calls: [{ id: callId, type: 'function', function: { name: m.tool.name, arguments: toolArgsForBackend(JSON.stringify(m.tool.name === 'edit_picture'
              ? { instruction: m.tool.brief }
              // The format and detail go back with the call, so a later
              // "change that" can see what the prompt was written as.
              : { model: m.tool.model, brief: m.tool.brief, ...(m.tool.mode ? { format: m.tool.mode } : {}), ...(m.tool.detail ? { detail: m.tool.detail } : {}) })) } }],
          },
          { role: 'tool', content: m.content, tool_name: m.tool.name, tool_call_id: callId },
        ];
      }
      const pics = held?.get(i);
      if (pics?.length && sees) {
        return {
          role: m.role,
          content: [
            { type: 'text', text: m.content || 'Here is a picture.' },
            ...pics.map((url) => ({ type: 'image_url', image_url: { url } })),
          ],
        };
      }
      if (m.pictures) {
        const why = pics?.length ? 'this model cannot see them' : 'they are no longer held';
        return {
          role: m.role,
          content: `${m.content}\n\n[${m.pictures} picture(s) were attached here, but ${why}.]`.trim(),
        };
      }
      return { role: m.role, content: m.content };
    });

    // Results ride in front of the latest question as a system turn rather
    // than being pasted into the person's own message: what they typed is what
    // gets stored and replayed, and a wall of search results inside it would
    // be replayed on every later turn as though they had written it.
    //
    // NOT as a system turn, which is what this was until 26 Sep 2026: Qwen's
    // chat template refuses any system message that is not the first one
    // ("System message must be at the beginning"), so every searched question
    // on llama.cpp died with a Jinja 500. The results now ride in front of
    // the latest question in THIS request only - the stored message is still
    // exactly what the person typed, so nothing is replayed on later turns.
    //
    // The time and the search note ride the same way (9 Nov 2026,
    // chatTurnNote), so the system prompt stays the same between turns.
    {
      const last = history[history.length - 1];
      const note = chatTurnNote(body, lang, {
        promptToolOff,
        promptModel: registry.get(storage.getPrefs(user).chat_prompt_model)?.name ?? null,
        searchFailed: body.search === true && !searchContext ? searched?.detail || 'no results' : null,
      });
      const lead = searchContext ? `${note}\n\n${searchContext}\n\nThe question:\n` : `${note}\n\n`;
      // The language line again after the message (12 Nov 2026): in front
      // of a pasted English prompt it was the farthest thing from the reply.
      const tail = chatLanguageLine(lang) ? `\n\n[${chatLanguageLine(lang)}]` : '';
      history[history.length - 1] = {
        ...last,
        content: Array.isArray(last.content)
          ? [{ type: 'text', text: lead }, ...last.content, ...(tail ? [{ type: 'text', text: tail }] : [])]
          : `${lead}${last.content}${tail}`,
      };
    }

    const calls = new Map();
    // Two rounds at most (17 Nov 2026): when the model opens a guide with
    // read_guide, the guide goes back as the tool's answer and it writes its
    // reply in a second round, which no longer offers the guide tool.
    let messages = history;
    let saidFirst = '';
    for (let round = 0; round < 2; round += 1) {
    calls.clear();
    const roundTools = round === 0 ? chatTools : chatTools.filter((t) => t !== guideTool);
    for await (const ev of llm.stream({
      system,
      messages,
      ...(roundTools.length ? { tools: roundTools } : {}),
      model: picked.model ?? undefined,
      temperature: storage.getPrefs(user).chat_temperature,
      // Chat is the one surface where thinking earns its cost: the answer is
      // prose rather than a format contract, so a model reasoning first tends
      // to be worth the wait. config/server.yaml sets the default.
      thinking: config.llm?.chat_thinking ?? false,
      signal: abort.signal,
      mock: { chat: true, message: text },
    })) {
      if (ev.type === 'token') {
        // What it said before opening the guide is its own paragraph.
        if (saidFirst.trim()) {
          collected.push('\n\n');
          sse.send('token', { text: '\n\n' });
          saidFirst = '';
        }
        collected.push(ev.text);
        sse.send('token', { text: ev.text });
      } else if (ev.type === 'tool_call') {
        // Accumulated by index: the OpenAI path streams a call in pieces.
        const cur = calls.get(ev.index) ?? { name: '', arguments: '' };
        calls.set(ev.index, { name: cur.name + (ev.name ?? ''), arguments: cur.arguments + (ev.arguments ?? '') });
      } else if (ev.type === 'usage') {
        usage = ev.usage;
      } else if (ev.type === 'loading') {
        // llama-swap is loading the model; the wait has its own clock.
        sse.send('status', { state: 'model_loading' });
      } else if (ev.type === 'loaded') {
        sse.send('status', { state: 'generating' });
      }
    }
    // A Stop ends the stream; no tool it was asking for runs.
    stopCheck();
    const guideCall = guideTool && round === 0 ? [...calls.values()].find((c) => c.name === 'read_guide') : null;
    if (!guideCall) break;
    const guideName = guideToolModel(guideCall.arguments, guides);
    saidFirst = collected.join('');
    console.log(`[chat] read_guide -> ${guideName ?? `"${guideCall.arguments}" (no such guide)`}`);
    sse.send('status', { state: 'reading_guide', model: guideName ?? '' });
    messages = [
      ...messages,
      {
        role: 'assistant',
        content: collected.join(''),
        tool_calls: [{ id: 'call_guide', type: 'function', function: { name: 'read_guide', arguments: toolArgsForBackend(JSON.stringify({ model: guideName ?? '' })) } }],
      },
      {
        role: 'tool',
        tool_name: 'read_guide',
        tool_call_id: 'call_guide',
        content: guideName ? guideText(guides.get(guideName)) : `There is no guide by that name. Guides: ${[...guides.keys()].join(', ')}.`,
      },
    ];
    }

    const call = [...calls.values()].find((c) => c.name === 'write_prompt');
    const renderCall = renderTool ? [...calls.values()].find((c) => c.name === 'render_picture') : null;
    let toolUsed = null;
    let rendered = null;
    let edited = null;
    const editCall = editTool && !call && !renderCall ? [...calls.values()].find((c) => c.name === 'edit_picture') : null;
    if (editCall) {
      const args = editToolArgs(editCall.arguments, lang);
      const lead = collected.join('');
      let failure = args.error ?? null;
      const source = failure ? null : latestChatPictures(user, chat, held);
      if (source?.error) failure = source.error;
      if (!failure) {
        console.log(`[chat] edit_picture: ${args.instruction.slice(0, 80)}`);
        // The edit takes its own place in the line; this turn gives up its own.
        ticket.release();
        sse.send('status', { state: 'editing' });
        try {
          // The chat model already looked at the picture to ask for this; it
          // writes Qwen's instruction too when it can see, and otherwise the
          // request goes as it was asked.
          const seesPictures = (await visionTags.canSee(picked.model ?? llm.model)) !== false;
          const out = await runEdit(
            { user, instruction: args.instruction, pictures: source.pictures, llmModel: picked.model, asWritten: !seesPictures },
            {
              signal: abort.signal,
              onEvent: (event, data) => {
                if (event === 'queued' && data.position > 0) sse.send('queued', { position: data.position });
                else if (event === 'status') sse.send('status', { state: `edit_${data.state}` });
                else if (event === 'progress') sse.send('render_progress', data);
                else if (event === 'node') sse.send('render_node', data);
              },
            }
          );
          // Kept with the conversation, on its rules, rather than as a render
          // that goes in a day (the owner's call, 4 Oct 2026).
          const rec = comfy.readRender(out.record.id);
          const picture = storage.saveChatPicture(user, chat.id, readFileSync(rec.file));
          comfy.dropRender(out.record.id);
          edited = { picture, url: `/api/chat/${chat.id}/pictures/${picture}.png`, prompt: out.prompt, ms: out.record.ms, settings: out.record.settings };
          toolUsed = { name: 'edit_picture', brief: args.instruction, prompt: out.prompt };
          sse.send('edit', edited);
        } catch (err) {
          if (!err.code) console.error('[chat] edit failed:', err);
          failure = t.editFailed(err.message);
        }
      }
      // Stopped mid-edit: the edit was cancelled, not failed.
      stopCheck();
      const reply = failure
        ? [lead.trim(), failure].filter(Boolean).join('\n\n')
        : editReply(edit.label, edited.prompt, edited.ms, lead, lang);
      const rest = reply.startsWith(lead) ? reply.slice(lead.length) : `\n\n${reply}`;
      collected.push(rest);
      sse.send('token', { text: rest });
    }
    if (renderCall && !call) {
      const models = registry.all().filter((m) => m.render?.workflow);
      const args = withChatSettings(renderToolArgs(withForcedModel(renderCall.arguments, models, storage.getPrefs(user).chat_prompt_model), models, lang), chat, storage.getPrefs(user));
      const lead = collected.join('');
      let reply;
      if (args.error) {
        reply = [lead.trim(), args.error].filter(Boolean).join('\n\n');
      } else {
        const asked = [args.aspect, args.resolution].filter(Boolean).join(' @ ');
        console.log(`[chat] render_picture -> ${args.model.key}${args.same ? ' (same prompt)' : ''}${asked ? ` [${asked}]` : ''}: ${args.brief.slice(0, 80)}`);
        ticket.release();
        // "Render that": the prompt chat last wrote for this model, as it was.
        const previous = args.same
          ? [...chat.messages].reverse().find((m) => m.tool?.model === args.model.key && m.tool.positive)
          : null;
        let segments = null;
        let texts = previous ? { positive: previous.tool.positive, negative: previous.tool.negative ?? '' } : null;
        let failure = null;
        if (!texts) {
          sse.send('status', { state: 'writing_prompt', model: args.model.name });
          const out = await runPromptTool(req, args.model, args.brief, {
            signal: abort.signal,
            llmModel: picked.model ?? llm.model,
            mode: args.mode,
            detail: args.detail,
            creativity: args.creativity,
            onQueued: (position) => { if (position > 0) sse.send('queued', { position }); },
          });
          stopCheck();
          if (out.error) failure = t.couldNot(args.model.name, out.error);
          else if (out.refused) failure = t.declined(args.model.name);
          else {
            segments = out.segments;
            texts = renderTextsFrom(args.model, segments);
          }
        }
        // The Render settings the page holds for this model (30 Nov 2026).
        const savedRender = body.render_settings && typeof body.render_settings === 'object'
          ? body.render_settings[args.model.key] ?? null
          : null;
        const plan = texts ? chatRenderSettings(args.model, args, savedRender, user) : null;
        if (!failure && plan?.error) failure = plan.error;
        if (!failure && texts) {
          sse.send('status', { state: 'rendering', model: args.model.name });
          const out = await runRenderTool(
            req,
            {
              model: args.model.key,
              ...(plan.workflow ? { workflow: plan.workflow } : {}),
              positive: texts.positive,
              negative_segment: texts.negative,
              settings: plan.settings,
            },
            {
              signal: abort.signal,
              onEvent: (event, data) => {
                if (event === 'queued' && data.position > 0) sse.send('queued', { position: data.position });
                else if (event === 'status') sse.send('status', { state: `render_${data.state}`, model: args.model.name });
                else if (event === 'progress') sse.send('render_progress', data);
                else if (event === 'node') sse.send('render_node', data);
              },
            }
          );
          stopCheck();
          if (out.error) failure = t.renderFailed(out.error);
          else {
            rendered = out;
            // A copy kept with the conversation (13 Nov 2026), so the picture
            // lasts as long as the chat does instead of the renders folder's
            // 24 hours. The render itself stays where it is, for Pin.
            try {
              const rec = comfy.readRender(out.id);
              if (rec) {
                const picture = storage.saveChatPicture(user, chat.id, readFileSync(rec.file));
                rendered = { ...out, picture, saved: `/api/chat/${chat.id}/pictures/${picture}.png` };
              }
            } catch (err) {
              console.error('[chat] could not keep the render with the chat:', err.message);
            }
          }
        }
        if (failure) {
          reply = [lead.trim(), failure].filter(Boolean).join('\n\n');
        } else {
          const shownSegments = segments ?? [{ label: 'Prompt', body: texts.positive }];
          reply = renderReply(args.model, shownSegments, rendered, lead, lang);
          toolUsed = { name: 'render_picture', model: args.model.key, brief: args.brief, mode: args.mode, detail: args.detail, positive: texts.positive, negative: texts.negative };
          sse.send('render', { ...rendered, model: args.model.key, brief: args.brief, segments: shownSegments });
        }
      }
      const rest = reply.startsWith(lead) ? reply.slice(lead.length) : `\n\n${reply}`;
      collected.push(rest);
      sse.send('token', { text: rest });
    }
    if (call) {
      const models = registry.keys().map((k) => registry.get(k));
      const args = withChatSettings(promptToolArgs(withForcedModel(call.arguments, models, storage.getPrefs(user).chat_prompt_model), models, lang), chat, storage.getPrefs(user));
      const lead = collected.join('');
      let reply;
      if (args.error) {
        reply = [lead.trim(), args.error].filter(Boolean).join('\n\n');
      } else {
        const how = [args.mode, args.detail ? `detail ${args.detail}` : null].filter(Boolean).join(', ');
        console.log(`[chat] write_prompt -> ${args.model.key}${how ? ` [${how}]` : ''}: ${args.brief.slice(0, 80)}`);
        sse.send('status', { state: 'writing_prompt', model: args.model.name });
        // The generation takes its own place in the line, so this chat turn
        // gives up its own first or the two would wait on each other forever.
        ticket.release();
        const out = await runPromptTool(req, args.model, args.brief, {
          signal: abort.signal,
          llmModel: picked.model ?? llm.model,
          mode: args.mode,
          detail: args.detail,
          creativity: args.creativity,
          onQueued: (position) => { if (position > 0) sse.send('queued', { position }); },
        });
        stopCheck();
        reply = out.error
          ? [lead.trim(), t.couldNot(args.model.name, out.error)].filter(Boolean).join('\n\n')
          : out.refused
            ? [lead.trim(), t.declined(args.model.name)].filter(Boolean).join('\n\n')
            : promptReply(args.model, out.segments, lead, lang);
        // The prompt itself is kept with the tool record, so "render that"
        // on a later turn draws exactly this one rather than a rewrite.
        if (!out.error && !out.refused) {
          toolUsed = { name: 'write_prompt', model: args.model.key, brief: args.brief, mode: args.mode, detail: args.detail, ...renderTextsFrom(args.model, out.segments) };
        }
      }
      // What streamed already stays on screen; the rest follows as one piece.
      const rest = reply.startsWith(lead) ? reply.slice(lead.length) : `\n\n${reply}`;
      collected.push(rest);
      sse.send('token', { text: rest });
    }

    const answer = collected.join('');
    const saved = storage.appendMessage(user, chat.id, {
      role: 'assistant',
      content: answer,
      searched,
      // Only the citations the answer actually used. A stored list of five
      // sources under an answer that referenced two would misrepresent it
      // every time the conversation is reopened.
      citations: citations.filter((c) => answer.includes(`[${c.n}]`)),
      ...(toolUsed ? { tool: toolUsed } : {}),
      // The picture stays on the server for keep_hours like any render; the
      // conversation keeps the link, which says so when it has expired.
      ...(rendered ? { render: { id: rendered.id, url: rendered.url, model: rendered.model, settings: rendered.settings, ms: rendered.ms, ...(rendered.picture ? { picture: rendered.picture } : {}) } } : {}),
      // The edited picture, kept with the conversation as long as it is.
      ...(edited ? { edit: edited } : {}),
    });
    sse.send('done', {
      id: chat.id,
      title: saved.title,
      content: answer,
      citations: saved.messages.at(-1).citations ?? [],
      usage,
      // What the meter shows now, counted the way the next turn will be.
      context: await chatContextFor(user, saved, picked.model ?? llm.model, { systemBase }).catch(() => null),
    });
  } catch (err) {
    // Stopped by the person (14 Nov 2026). Unlike a failure, what had
    // streamed IS saved, marked `stopped`: they chose to cut it there and
    // saw it on screen, so the next turn should know it was said. No tool
    // record goes with it - a tool that was cancelled left nothing to replay.
    // Nothing streamed (stopped in the line, or before the first token):
    // nothing is saved, and the question stands on its own.
    if (abort.signal.aborted) {
      const partial = collected.join('').trimEnd();
      let saved = null;
      if (partial) {
        saved = storage.appendMessage(user, chat.id, {
          role: 'assistant',
          content: partial,
          stopped: true,
          searched: searchedSoFar,
          citations: citationsSoFar.filter((c) => partial.includes(`[${c.n}]`)),
        });
      }
      sse.send('stopped', {
        id: chat.id,
        content: partial,
        saved: Boolean(saved),
        context: saved ? await chatContextFor(user, saved, picked.model ?? llm.model, { systemBase }).catch(() => null) : null,
      });
      return;
    }
    // Same contract as generation: whatever arrived is kept, and the client
    // decides whether to show it. An assistant message is NOT saved on
    // failure — a half-answer in the history would be replayed as context on
    // every later turn as though the model had meant it.
    const partial = collected.join('');
    const message = err instanceof LLMError ? await llmErrorMessage(err) : err.message;
    // Kept for a page that lost the stream and asks after it (recoverChatReply).
    chatFailures.set(`${user}/${chat.id}`, { message, at: Date.now() });
    if (err instanceof LLMError) {
      sse.send('error', { code: err.code, message, verbatim: err.verbatim, partial });
    } else {
      sse.send('error', { code: 'internal', message, partial });
    }
  } finally {
    chatsGenerating.delete(key);
    chatStops.delete(key);
    ticket.release();
    sse.end();
  }
}

/**
 * Chats with a reply being written right now, and the last failure of each,
 * keyed "user/chatId" (13 Nov 2026). A page whose stream dropped polls the
 * chat: `generating` says to keep waiting, `failed` says why no reply came.
 * In memory only — a restart ends every generation anyway.
 */
export const chatsGenerating = new Set();
export const chatFailures = new Map();
/** The Stop switch of each reply being written, same keys (14 Nov 2026). */
export const chatStops = new Map();
const chatStopError = () => Object.assign(new Error('Stopped.'), { code: 'stopped' });
