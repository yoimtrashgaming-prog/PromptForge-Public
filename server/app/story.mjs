// Planning a video story (POST /api/story/plan) and working out what
// comes next in one (POST /api/story/next). The wording and the parsing are
// in ../story.mjs; the parts themselves are written by revise.mjs.
import { inferenceQueue, llm, registry, storage } from './context.mjs';
import { chooseModel } from '../llm.mjs';
import { whoIs } from './access.mjs';
import { readBody, sendJSON } from './http.mjs';
import { writerNotInstalled } from './llm-helpers.mjs';
import { MAX_PARTS, nextMessages, parsePlan, planMessages } from '../story.mjs';

/** The request, checked, or null with the refusal already sent. */
async function readStoryRequest(req, res) {
  let body;
  try {
    body = await readBody(req);
  } catch (err) {
    sendJSON(res, err.statusCode ?? 400, { error: 'bad_request', message: err.message });
    return null;
  }
  const model = registry.get(body.model);
  if (!model || model.type !== 'video') {
    sendJSON(res, 400, { error: 'unknown_model', message: 'Stories are for video models.' });
    return null;
  }
  const gone = await writerNotInstalled(model, req);
  if (gone) {
    sendJSON(res, 400, gone);
    return null;
  }
  return {
    body, model,
    idea: String(body.idea ?? '').trim().slice(0, 8000),
    seconds: Math.min(60, Math.max(2, Number(body.seconds) || model.default_duration || 5)),
  };
}

/** One short call in the queue, answered as numbered lines. Null once answered with an error. */
async function askForLines(req, res, model, { system, messages }, count, idea) {
  const abort = new AbortController();
  res.on('close', () => abort.abort());
  const ticket = inferenceQueue.enqueue({ user: whoIs(req), model: model.key });
  try {
    if (!(await ticket.turn(abort.signal))) return null;
    let text = '';
    for await (const ev of llm.stream({
      system, messages, temperature: 0.7, thinking: false,
      model: chooseModel(model, storage.getPrefs(whoIs(req))),
      timeoutMs: model.timeout_ms, contextLength: model.context_length, signal: abort.signal,
      mock: { model, brief: idea },
    })) if (ev.type === 'token') text += ev.text ?? '';
    const lines = parsePlan(text, count);
    if (lines.length === count) return lines;
    console.warn(`[story] ${model.key}: ${lines.length} of ${count} lines, began: ${JSON.stringify(text.slice(0, 200))}`);
    sendJSON(res, 502, { error: 'no_plan', message: 'The model did not work out the story this time. Try again.' });
  } catch (err) {
    if (!abort.signal.aborted) sendJSON(res, 502, { error: 'plan_failed', message: `That did not work: ${err.message}` });
  } finally {
    ticket.release();
  }
  return null;
}

export async function handleStoryPlan(req, res) {
  const ask = await readStoryRequest(req, res);
  if (!ask) return undefined;
  const { body, model, idea, seconds } = ask;
  if (!idea) return sendJSON(res, 400, { error: 'no_idea', message: 'Write the idea in the brief first.' });
  const count = Math.min(MAX_PARTS, Math.max(2, Math.round(Number(body.count)) || 4));
  const { kept, ...call } = planMessages({
    idea, count, seconds, beats: Array.isArray(body.beats) ? body.beats : [], written: body.written,
  });
  const beats = await askForLines(req, res, model, call, count, idea);
  if (!beats) return undefined;
  // A line the person decided comes back exactly as they wrote it.
  if (!body.written) kept.forEach((b, i) => { beats[i] = b; });
  return sendJSON(res, 200, { beats });
}

/** Continue story: a line for every part so far, and one for what happens next. */
export async function handleStoryNext(req, res) {
  const ask = await readStoryRequest(req, res);
  if (!ask) return undefined;
  const { body, model, idea, seconds } = ask;
  const parts = (Array.isArray(body.parts) ? body.parts : []).map((p) => String(p ?? '')).slice(0, MAX_PARTS);
  if (!parts.length || parts.some((p) => !p.trim())) {
    return sendJSON(res, 400, { error: 'no_parts', message: 'There is nothing to continue yet.' });
  }
  if (parts.length >= MAX_PARTS) {
    return sendJSON(res, 400, { error: 'too_long', message: `A story stops at ${MAX_PARTS} parts.` });
  }
  const known = parts.map((_, i) => String(body.beats?.[i] ?? '').trim());
  const next = String(body.next ?? '').trim().slice(0, 600);
  // Every line known already: nothing to ask the model.
  if (next && known.every(Boolean)) return sendJSON(res, 200, { beats: [...known, next] });
  const beats = await askForLines(req, res, model, nextMessages({ idea, beats: known, parts, seconds, next }), parts.length + 1, idea);
  if (!beats) return undefined;
  known.forEach((b, i) => { if (b) beats[i] = b; });
  if (next) beats[parts.length] = next;
  return sendJSON(res, 200, { beats });
}
