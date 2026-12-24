// The Edit tab.
import { readFileSync } from 'node:fs';
import path from 'node:path';
import {
  comfy, config, freeComfyUIsForLoad, inferenceQueue, llm, ROOT, taggers, visionTags,
} from './context.mjs';
import {
  cleanEditPrompt, EDIT_SEGMENT, editFileChoices, editPresets, editSettings, editSystemPrompt,
  editUserText, editWorkflowFiles, fillEditWorkflow,
} from '../imageedit.mjs';
import { parseSegments, SegmentParseError } from '../segments.mjs';
import { mayRender, whoIs } from './access.mjs';
import { openSSE, readBody, sendJSON } from './http.mjs';
import { resolveChatModel } from './llm-helpers.mjs';
import { visionBytes } from './pictures.mjs';

// ───────────────────────────── picture edits ─────────────────────────────
//
// The Edit tab and chat's edit_picture tool (4 Oct 2026): a picture and an
// instruction in, Qwen Image 2.1's edit out. Same "render" permission as the
// Render button, the owner's call. See server/imageedit.mjs.

// `let`: switching rendering on from the setup wizard turns editing on too
// (handleAdminComfySetup), since an edit is a render.
export let edit = editSettings(config);

/**
 * The pictures an edit was sent, as [{ type, data }] with base64 data, the
 * first being the one edited. Returns { pictures: [{ type, bytes }] } or
 * { error } in words the person can read.
 */
function editPictures(parts) {
  if (!Array.isArray(parts) || !parts.length) return { error: 'Add the picture to edit first.' };
  if (parts.length > edit.maxPictures) return { error: `Up to ${edit.maxPictures} pictures per edit.` };
  const maxMb = taggers.info().limits.max_image_mb ?? 20;
  const pictures = [];
  for (const p of parts) {
    const type = String(p?.type ?? '').toLowerCase();
    // What ComfyUI's LoadImage reads. The page converts anything else.
    if (!['image/png', 'image/jpeg', 'image/webp'].includes(type)) {
      return { error: `${type || 'That file'} is not a picture this can edit. PNG, JPEG or WebP.` };
    }
    const bytes = Buffer.from(String(p?.data ?? ''), 'base64');
    if (!bytes.length || bytes.length > maxMb * 1024 * 1024) return { error: `Each picture must be under ${maxMb} MB.` };
    pictures.push({ type, bytes });
  }
  return { pictures };
}

/**
 * The instruction as Qwen will read it, written by an LLM that can see the
 * pictures, under prompts/edit/qwen-image-2.1.md. Throws with a code.
 */
async function writeEditPrompt({ instruction, pictures, marked, llmModel, signal }) {
  const system = editSystemPrompt(ROOT, config, edit);
  if (!system) {
    throw Object.assign(new Error(`The edit prompt file (${edit.systemPrompt}) is missing on the server.`), { code: 'prompt_unavailable' });
  }
  const model = llmModel ?? llm.model;
  if ((await visionTags.canSee(model)) === false) {
    throw Object.assign(new Error(`${model} cannot see pictures, so it cannot write the edit. Pick a model marked vision, or send your words as they are.`), { code: 'no_vision' });
  }
  const images = [];
  for (const p of pictures) {
    const readable = await visionBytes(p.bytes, p.type);
    images.push(`data:${readable === p.bytes ? p.type : 'image/png'};base64,${readable.toString('base64')}`);
  }
  const out = [];
  for await (const ev of llm.stream({
    system,
    messages: [{
      role: 'user',
      content: [
        { type: 'text', text: editUserText({ instruction, count: pictures.length, marked }) },
        ...images.map((url) => ({ type: 'image_url', image_url: { url } })),
      ],
    }],
    model: llmModel ?? undefined,
    // Low: this is a rewrite of what the person said, not a creative brief.
    temperature: 0.4,
    thinking: false,
    signal,
    mock: { model: { key: 'edit', label: edit.label, segments: [EDIT_SEGMENT] }, brief: instruction },
  })) {
    if (ev.type === 'token') out.push(ev.text);
  }
  let parsed;
  try {
    parsed = parseSegments(out.join(''), [EDIT_SEGMENT]);
  } catch (err) {
    if (!(err instanceof SegmentParseError)) throw err;
    throw Object.assign(new Error(`The writer did not answer in the edit format. ${err.message} Try again, or send your words as they are.`), { code: 'unparseable' });
  }
  if (parsed.refused) throw Object.assign(new Error('The writer declined this edit.'), { code: 'refused' });
  const prompt = cleanEditPrompt(parsed.segments[0]?.body);
  if (!prompt || /^N\/A$/i.test(prompt)) throw Object.assign(new Error('The writer returned an empty instruction. Try again.'), { code: 'unparseable' });
  return prompt;
}

/**
 * One edit, start to finish: the writer, unless the person's words go as
 * they are, then ComfyUI. One queue ticket covers both, so nothing else takes
 * the card between them.
 *
 * `onEvent(name, data)` gets queued, status { state }, prompt { text }, and
 * the render's own node, progress and preview. Resolves { record, prompt,
 * llm_unloaded }; throws an Error carrying `code`.
 */
/** The Speed presets this server can run now: one whose LoRA is not installed is left out. */
function editPresetsNow() {
  return editPresets(edit, comfy.installed('loras'));
}

/**
 * The edit workflow, the files it names, and the files the pickers may
 * offer. Read per request, like render setups: dropping a new file into
 * ComfyUI's folder shows up without a restart.
 */
function editSetup() {
  const wf = JSON.parse(readFileSync(path.resolve(ROOT, edit.workflow), 'utf8'));
  const defaults = editWorkflowFiles(wf);
  const choices = editFileChoices(edit, defaults, {
    model: comfy.installed('diffusion_models'),
    text_encoder: comfy.installed('text_encoders'),
    vae: comfy.installed('vae'),
  });
  return { wf, defaults, choices };
}

/** Each picker's files with their sizes in GB, for the dropdowns: { model: [{ file, gb }], ... }. */
const EDIT_FOLDERS = { model: 'diffusion_models', text_encoder: 'text_encoders', vae: 'vae' };
function editFileSizes(choices) {
  return Object.fromEntries(
    Object.entries(choices).map(([slot, files]) => [slot, files.map((file) => ({ file, gb: comfy.sizeOf(EDIT_FOLDERS[slot], file) }))])
  );
}

/** The files an edit asked for, each checked against what is on offer. Returns { files } or { error }. */
function editFilesFrom(raw) {
  const { choices } = editSetup();
  const files = {};
  for (const slot of ['model', 'text_encoder', 'vae']) {
    const v = raw?.[slot];
    if (v == null || v === '') continue;
    if (!choices[slot].includes(String(v))) return { error: `${v} is not one of the installed ${slot.replace('_', ' ')} files for editing.` };
    files[slot] = String(v);
  }
  return { files };
}

export async function runEdit({ user, instruction, pictures, marked = false, llmModel = null, asWritten = false, seed = null, preset = null, files = {} }, { onEvent = () => {}, signal } = {}) {
  // No preset named (chat, or an old page): the first that can run.
  preset ??= editPresetsNow()[0];
  const ticket = inferenceQueue.enqueue({ user, model: 'edit', kind: 'edit' });
  ticket.onPosition((position) => {
    if (position > 0) onEvent('queued', { position });
  });
  const uploaded = [];
  let unloaded = false;
  try {
    if (!(await ticket.turn(signal)) || signal?.aborted) throw Object.assign(new Error('Cancelled.'), { code: 'cancelled' });
    let prompt = cleanEditPrompt(instruction);
    if (!asWritten) {
      // The queue frees ComfyUI before an LLM loads only when no LLM is
      // resident; a switch from one resident LLM to another is a load too.
      // Measured 4 Oct 2026: after an edit with the 4B, Gemma 31B could not
      // start beside the editor ComfyUI was still holding (HTTP 500).
      const want = llmModel ?? llm.model;
      {
        const resident = (await llm.resident().catch(() => null)) ?? [];
        if (!resident.some((r) => r.model === want)) await freeComfyUIsForLoad('edit');
      }
      onEvent('status', { state: 'writing' });
      prompt = await writeEditPrompt({ instruction, pictures, marked, llmModel, signal });
    }
    onEvent('prompt', { text: prompt });
    if (!(await comfy.up())) {
      onEvent('status', { state: 'starting' });
      await comfy.start();
      await comfy.refreshLists();
    }
    if (!comfy.ownCard && (await comfy.roomFor(edit.vramGb)) === false) {
      onEvent('status', { state: 'freeing_llm' });
      const out = await llm.unloadAll();
      unloaded = out.unloaded?.length > 0;
      if (unloaded) console.log(`[edit] unloaded ${out.unloaded.join(', ')} to make room`);
    }
    for (const p of pictures) uploaded.push(await comfy.upload(p.bytes, p.type));
    const { wf, defaults } = editSetup();
    const settings = {
      preset: preset.name,
      steps: preset.steps,
      lora: preset.lora,
      resolution: edit.resolution,
      seed: Number.isInteger(seed) && seed >= 0 ? seed : Math.floor(Math.random() * 2 ** 32),
      pictures: pictures.length,
      ...defaults,
      ...files,
    };
    const api = fillEditWorkflow(wf, {
      prompt,
      images: uploaded,
      seed: settings.seed,
      steps: settings.steps,
      resolution: settings.resolution,
      lora: settings.lora,
      files: { model: settings.model, text_encoder: settings.text_encoder, vae: settings.vae },
    });
    console.log(`[edit] ${user}: ${pictures.length} picture(s), ${settings.preset}`);
    const record = await comfy.run(
      { api, ui: null, user, model: 'edit', settings, positive: prompt, negative: '' },
      { onEvent, signal }
    );
    return { record, prompt, llm_unloaded: unloaded };
  } finally {
    // The person's photos leave ComfyUI's input folder as soon as it is done.
    for (const name of uploaded) comfy.removeInput(name);
    if (unloaded) await comfy.free();
    ticket.release();
  }
}

/**
 * /api/edit — the Edit tab.
 *
 *   GET  /api/edit/options   what the tab is built from
 *   POST /api/edit           SSE: { instruction, pictures: [{ type, data }],
 *                            marked?, llm_model?, as_written?, seed? }
 *
 * The picture comes back as a render: /api/render/<id>.png, kept
 * keep_hours, pinnable like any render.
 */
export async function handleEdit(req, res, pathname) {
  if (!edit) return sendJSON(res, 404, { error: 'edit_disabled', message: 'Editing is not set up on this server.' });
  if (!mayRender(req)) {
    return sendJSON(res, 403, { error: 'forbidden', message: 'Editing needs the "render" permission, which the owner grants per account.' });
  }
  const who = whoIs(req);

  if (req.method === 'GET' && pathname === '/api/edit/options') {
    let setup;
    try {
      setup = editSetup();
    } catch (err) {
      return sendJSON(res, 200, { available: false, message: `The edit workflow could not be read: ${err.message}` });
    }
    return sendJSON(res, 200, {
      available: true,
      label: edit.label,
      max_pictures: edit.maxPictures,
      steps: edit.steps,
      resolution: edit.resolution,
      keep_hours: Number(config.comfyui?.keep_hours) || 24,
      default_llm: llm.model,
      // The Speed choices that can run here, the default first.
      presets: editPresetsNow().map(({ name, steps, lora }) => ({ name, steps, lora: Boolean(lora) })),
      // The pickers: installed files only, the workflow's own first, each
      // with its size so the lighter choice is plain.
      files: editFileSizes(setup.choices),
      defaults: setup.defaults,
      about: edit.about,
      vram_gb: edit.vramGb,
    });
  }

  // The editor's workflow as a file, to open in ComfyUI (it reads this API
  // format directly) and use there. The shipped file, untouched.
  if (req.method === 'GET' && pathname === '/api/edit/workflow') {
    let text;
    try {
      text = readFileSync(path.resolve(ROOT, edit.workflow), 'utf8');
    } catch (err) {
      return sendJSON(res, 404, { error: 'not_found', message: `The edit workflow could not be read: ${err.message}` });
    }
    res.writeHead(200, {
      'content-type': 'application/json; charset=utf-8',
      'content-disposition': 'attachment; filename="promptforge-qwen-image-edit.json"',
      'cache-control': 'no-store',
    });
    return res.end(text);
  }

  if (req.method === 'POST' && pathname === '/api/edit') {
    let body;
    try {
      body = await readBody(req, (edit.maxPictures * 30 + 1) * 1024 * 1024);
    } catch (err) {
      return sendJSON(res, err.statusCode ?? 400, { error: 'bad_request', message: err.message });
    }
    const instruction = String(body.instruction ?? '').trim();
    if (!instruction) return sendJSON(res, 400, { error: 'empty_instruction', message: 'Say what to change first.' });
    const got = editPictures(body.pictures);
    if (got.error) return sendJSON(res, 400, { error: 'bad_pictures', message: got.error });
    const picked = await resolveChatModel(body.llm_model);
    if (picked.error) return sendJSON(res, 400, picked.error);
    const presets = editPresetsNow();
    const preset = body.preset == null ? presets[0] : presets.find((p) => p.name === body.preset);
    if (!preset) return sendJSON(res, 400, { error: 'bad_preset', message: `"${body.preset}" is not a speed this server can run.` });
    const chosen = editFilesFrom(body.files);
    if (chosen.error) return sendJSON(res, 400, { error: 'bad_files', message: chosen.error });

    const sse = openSSE(req, res);
    const abort = new AbortController();
    // res, not req: see handleGenerate.
    res.on('close', () => abort.abort());
    try {
      const out = await runEdit(
        {
          user: who,
          instruction,
          pictures: got.pictures,
          marked: body.marked === true,
          llmModel: picked.model,
          asWritten: body.as_written === true,
          seed: Number.isInteger(body.seed) ? body.seed : null,
          preset,
          files: chosen.files,
        },
        { onEvent: (name, data) => sse.send(name, data), signal: abort.signal }
      );
      sse.send('done', {
        id: out.record.id,
        url: `/api/render/${out.record.id}.png`,
        prompt: out.prompt,
        settings: out.record.settings,
        ms: out.record.ms,
        llm_unloaded: out.llm_unloaded,
      });
    } catch (err) {
      if (!err.code) console.error('[edit] failed:', err);
      sse.send('error', { code: err.code ?? 'edit_failed', message: err.message });
    } finally {
      sse.end();
    }
    return;
  }

  return sendJSON(res, 404, { error: 'not_found', message: `No route for ${pathname}` });
}

// Another file cannot assign to a variable it imports, so those that need to call these.
export function setEdit(value) { return (edit = value); }
