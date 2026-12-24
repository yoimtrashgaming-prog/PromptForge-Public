// Rendering pictures and songs, and the owner's render models.
import { createReadStream, readFileSync, statSync } from 'node:fs';
import path from 'node:path';
import {
  comfy, inferenceQueue, llm, registry, renderModels, ROOT, sharedImages, songComfy, userRender,
} from './context.mjs';
import {
  composePositive, fillWorkflow, loraMatches, mapWorkflow, MAX_LORAS, nativeSizeFor,
  RESOLUTION_TIERS, sizeFor, validateSettings, workflowDefaults,
} from '../comfyui.mjs';
import { createModelUpload, UPLOAD_FOLDERS } from '../modelupload.mjs';
import { safeUsername } from '../storage.mjs';
import { isOwner, mayRender, whoIs } from './access.mjs';
import { openSSE, readBody, sendJSON } from './http.mjs';

// ───────────────────────────── render ─────────────────────────────
//
// Render from PromptForge, stage 1 of docs/render-plan.md: the finished
// prompt goes to ComfyUI through the model's own workflow, progress streams
// back over SSE, and the picture is kept on the server for keep_hours,
// readable only by whoever made it.

/**
 * A model's render setup: its workflow, mapped, with defaults and presets.
 * Read per request, so editing a workflow file needs no restart. Returns
 * { error } when the model has none or it does not map.
 *
 * With `workflowId`, one of `user`'s own uploads (stage 3) replaces the
 * starter. The model's catalogue still decides which model files can be
 * picked (agreed 3 Oct): an upload naming a file the owner never added gets
 * the starter's file instead.
 */
export function renderSetup(model, { user = null, workflowId = null } = {}) {
  const r = model?.render;
  if (!r?.workflow) return { error: `${model?.label ?? 'That model'} has no render workflow.` };
  let starter;
  try {
    starter = JSON.parse(readFileSync(path.resolve(ROOT, r.workflow), 'utf8'));
  } catch (err) {
    return { error: `The ${model.label} workflow could not be read: ${err.message}` };
  }
  const starterMap = mapWorkflow(starter);
  if (starterMap.error) return { error: `${model.label} workflow: ${starterMap.error}` };
  const starterFile = workflowDefaults(starter, starterMap).model_file;

  let wf = starter;
  // The editable copy only decorates the PNG. A missing one costs the
  // "reopens in ComfyUI" part and nothing else.
  let ui = null;
  let ownWorkflow = null;
  if (workflowId) {
    ownWorkflow = userRender.read(user).workflows.find((w) => w.id === workflowId && w.models.includes(model.key)) ?? null;
    const files = ownWorkflow ? userRender.workflowFiles(user, workflowId) : null;
    if (!files?.api) return { error: 'That workflow is not one of yours for this model.' };
    wf = files.api;
    ui = files.ui ?? null;
  } else {
    try {
      if (r.ui_workflow) ui = JSON.parse(readFileSync(path.resolve(ROOT, r.ui_workflow), 'utf8'));
    } catch {
      ui = null;
    }
  }
  const map = workflowId ? mapWorkflow(wf) : starterMap;
  if (map.error) return { error: `Your workflow: ${map.error}` };
  const defaults = workflowDefaults(wf, map);
  // The basic negative is the model's own negative_defaults (agreed 3 Oct),
  // the workflow's only when the model has none; a model without a negative
  // sends an empty one, as its starter workflow does.
  defaults.negative = model.has_negative ? (model.negative_defaults ?? defaults.negative) : '';
  const presets = (r.presets ?? []).filter((p) => p?.name);
  const unique = (list) => [...new Set(list.filter(Boolean))];
  const catalogue = renderModels.read();

  // Model files: the workflow's own, any a preset names, and every file the
  // owner added for this model (agreed 3 Oct: only those, never the whole
  // folder, which mixes every model on the box).
  // None when the workflow's loader is not one it can fill (a GGUF loader, or
  // two of them): a choice there changed nothing and named the wrong file.
  const modelFiles = !map.loader ? [] : unique([
    starterFile,
    ...presets.map((p) => p.model_file),
    ...Object.entries(catalogue.files).filter(([, e]) => e.model === model.key).map(([f]) => f),
  ]);
  if (ownWorkflow && map.loader && !modelFiles.includes(defaults.model_file)) defaults.model_file = starterFile;
  // Each file's own preset: what the owner set, over a model preset naming
  // that file. Most specific wins (render-plan.md, Presets).
  const FILE_FIELDS = ['steps', 'cfg', 'sampler', 'scheduler', 'prefix', 'negative'];
  const filePresets = Object.fromEntries(
    modelFiles.map((f) => {
      const fromModel = presets.find((p) => p.model_file === f) ?? {};
      const own = catalogue.files[f] ?? {};
      return [f, Object.fromEntries(FILE_FIELDS.flatMap((k) => (own[k] ?? fromModel[k]) !== undefined ? [[k, own[k] ?? fromModel[k]]] : []))];
    })
  );
  // Text encoders and VAEs are few: everything installed, workflow's first.
  const textEncoders = map.textEncoder ? unique([defaults.text_encoder, ...comfy.installed('text_encoders')]) : [];
  const vaes = map.vae ? unique([defaults.vae, ...comfy.installed('vae')]) : [];
  // LoRAs: every installed one, each marked whether it is for this model —
  // the owner's word first, else what the file says it was trained on.
  const loras = map.lora
    ? comfy.installed('loras').map((file) => {
        const info = comfy.loraInfo(file);
        const own = catalogue.loras[file] ?? {};
        return {
          file,
          matches: Array.isArray(own.models) ? own.models.includes(model.key) : loraMatches(info, r.lora_match),
          triggers: own.triggers ?? String(info.trigger ?? '').split(',').map((t) => t.trim()).filter(Boolean),
          architecture: info.architecture,
        };
      })
    : [];
  return {
    wf,
    ui,
    map,
    defaults,
    presets,
    modelFiles,
    filePresets,
    textEncoders,
    vaes,
    loras,
    ownWorkflow,
    vramGb: Number(r.vram_gb) || comfy.defaultVramGb,
  };
}

/**
 * /api/admin/render — the owner's catalogue. Owner only: absent from
 * ADMIN_GRANTS, so the blanket /api/admin/ gate refuses everyone else.
 *
 *   GET    /api/admin/render            everything the panel shows
 *   PUT    /api/admin/render/files      { file, model, steps?, cfg?, sampler?, scheduler?, prefix?, negative? }
 *   DELETE /api/admin/render/files      { file }
 *   PUT    /api/admin/render/loras      { file, models?, triggers? }
 *   PUT    /api/admin/render/approve    { user, id, approve }  (refuse deletes it)
 *   PUT    /api/admin/render/upload?folder&name&offset&total&modified   raw bytes, one chunk
 *   DELETE /api/admin/render/upload     { folder, name }  (throws away a part upload)
 */
export async function handleAdminRender(req, res, pathname) {
  if (!comfy.enabled) {
    return sendJSON(res, 404, { error: 'render_disabled', message: 'Rendering is not set up on this server.' });
  }
  // Model files from the owner's PC, in chunks (server/modelupload.mjs).
  // Before readBody: a chunk is raw bytes, not JSON.
  if (pathname === '/api/admin/render/upload' && req.method === 'PUT') {
    const q = Object.fromEntries(new URL(req.url, 'http://local').searchParams);
    try {
      return sendJSON(res, 200, await createModelUpload(comfy.dir).receive(req, q));
    } catch (err) {
      req.resume();
      return sendJSON(res, err.statusCode ?? 500, { error: err.code ?? 'upload_failed', message: err.message, ...(err.extra ?? {}) });
    }
  }
  // Models that can render, and the folder their workflow's loader reads.
  // A function, because after a write the setups must be read again.
  const renderableNow = () =>
    registry.all().flatMap((m) => {
      const s = m.render?.workflow ? renderSetup(m) : null;
      return s && !s.error ? [{ model: m, setup: s }] : [];
    });
  const renderable = renderableNow();
  const ctx = (folder) => ({
    modelKeys: renderable.map((r) => r.model.key),
    samplers: comfy.lists.samplers,
    schedulers: comfy.lists.schedulers,
    installed: comfy.installed(folder),
  });
  const reply = () => {
    const catalogue = renderModels.read();
    const renderable = renderableNow();
    return sendJSON(res, 200, {
      models: renderable.map(({ model, setup }) => ({
        key: model.key,
        label: model.label,
        folder: setup.map.loaderFolder,
        workflow_file: setup.defaults.model_file,
        files: setup.modelFiles.map((file) => ({ file, ...setup.filePresets[file], own: Boolean(catalogue.files[file]) })),
        has_negative: model.has_negative,
      })),
      // What could be added, per loader folder.
      installed: Object.fromEntries(
        [...new Set(renderable.map((r) => r.setup.map.loaderFolder).filter(Boolean))].map((f) => [f, comfy.installed(f)])
      ),
      loras: comfy.installed('loras').map((file) => {
        const info = comfy.loraInfo(file);
        const own = catalogue.loras[file] ?? {};
        return {
          file,
          architecture: info.architecture,
          file_triggers: String(info.trigger ?? '').split(',').map((t) => t.trim()).filter(Boolean),
          // Which models it shows for now, whoever decided.
          models: renderable.filter(({ model, setup }) => setup.loras.find((l) => l.file === file)?.matches).map(({ model }) => model.key),
          own,
        };
      }),
      samplers: comfy.lists.samplers,
      schedulers: comfy.lists.schedulers,
      // Uploads waiting for the owner, with the node types they use — the
      // thing to look at before saying yes.
      pending: userRender.pending().map(({ user, id, name, models, node_types, created_at }) => ({ user, id, name, models, node_types, created_at })),
      // Uploads from the owner's PC: where files can go, room left, and any
      // that stopped part way. Null when this server cannot see the folders.
      uploads: comfy.dir
        ? { folders: UPLOAD_FOLDERS, free_gb: createModelUpload(comfy.dir).freeGb(), partial: createModelUpload(comfy.dir).list() }
        : null,
    });
  };

  if (req.method === 'GET' && pathname === '/api/admin/render') return reply();

  try {
    const body = await readBody(req, 64 * 1024);
    if (pathname === '/api/admin/render/files' && req.method === 'PUT') {
      const target = renderable.find((r) => r.model.key === body.model);
      if (!target) return sendJSON(res, 400, { error: 'unknown_model', message: `Unknown model "${body.model}".` });
      renderModels.setFile(body.file, body, ctx(target.setup.map.loaderFolder));
      return reply();
    }
    if (pathname === '/api/admin/render/files' && req.method === 'DELETE') {
      renderModels.removeFile(String(body.file ?? ''));
      return reply();
    }
    if (pathname === '/api/admin/render/upload' && req.method === 'DELETE') {
      createModelUpload(comfy.dir).cancel(String(body.folder ?? ''), body.name);
      return reply();
    }
    if (pathname === '/api/admin/render/loras' && req.method === 'PUT') {
      renderModels.setLora(body.file, body, ctx('loras'));
      return reply();
    }
    // Approve lets it run; refuse deletes it, so it stops waiting and the
    // person sees it gone from their list.
    if (pathname === '/api/admin/render/approve' && req.method === 'PUT') {
      const user = safeUsername(body.user, null);
      if (!user) return sendJSON(res, 400, { error: 'bad_request', message: 'Which account?' });
      if (body.approve) userRender.setApproved(user, String(body.id), true);
      else userRender.removeWorkflow(user, String(body.id));
      console.log(`[render] owner ${body.approve ? 'approved' : 'refused'} workflow ${body.id} from ${user}`);
      return reply();
    }
  } catch (err) {
    return sendJSON(res, err.statusCode ?? 400, { error: 'bad_request', message: err.message });
  }
  return sendJSON(res, 404, { error: 'not_found', message: `No route for ${pathname}` });
}

export async function handleRender(req, res, pathname, url) {
  if (!comfy.enabled) {
    return sendJSON(res, 404, { error: 'render_disabled', message: 'Rendering is not set up on this server.' });
  }
  const who = whoIs(req);

  // The picture. Only to whoever made it — prompts are unsaved on purpose,
  // and a picture carries its prompt in the PNG. Before the grant check: it
  // is your own picture, and an <img> cannot send anything but the cookie.
  const image = /^\/api\/render\/(r_[a-f0-9]{24})(?:\.(?:png|flac|mp3|opus|ogg|wav))?$/.exec(pathname);
  if (req.method === 'GET' && image) {
    const rec = comfy.readRender(image[1]);
    if (!rec || rec.user !== who) return sendJSON(res, 404, { error: 'not_found', message: 'That render is gone (they are kept for a day).' });
    const contentType = { '.flac': 'audio/flac', '.mp3': 'audio/mpeg', '.opus': 'audio/ogg', '.ogg': 'audio/ogg', '.wav': 'audio/wav' }[rec.ext] ?? 'image/png';
    // Byte ranges, so an <audio> player can seek: without a 206 answer
    // Chrome plays a song straight through and the scrub bar does nothing.
    const size = statSync(rec.file).size;
    const range = /^bytes=(\d*)-(\d*)$/.exec(String(req.headers.range ?? ''));
    if (range && (range[1] || range[2])) {
      let start = range[1] ? Number(range[1]) : size - Number(range[2]);
      let end = range[1] && range[2] ? Number(range[2]) : size - 1;
      start = Math.max(0, start);
      end = Math.min(size - 1, end);
      if (start > end) {
        res.writeHead(416, { 'content-range': `bytes */${size}` });
        return res.end();
      }
      res.writeHead(206, {
        'content-type': contentType,
        'content-range': `bytes ${start}-${end}/${size}`,
        'content-length': end - start + 1,
        'accept-ranges': 'bytes',
        'cache-control': 'private, max-age=86400',
      });
      return createReadStream(rec.file, { start, end }).on('error', () => res.destroy()).pipe(res);
    }
    res.writeHead(200, { 'content-type': contentType, 'content-length': size, 'accept-ranges': 'bytes', 'cache-control': 'private, max-age=86400' });
    return createReadStream(rec.file).on('error', () => res.destroy()).pipe(res);
  }

  // Songs are open to every signed-in account (owner, 11 Dec 2026: not
  // behind the picture render grant). The /api/ sign-in gate still applies.
  // A song, not a picture: the model's fixed audio workflow, filled in by
  // node type. The style and the lyrics are the whole prompt; the ABC node
  // writes the score first unless the mode is off.
  if (req.method === 'POST' && pathname === '/api/render/audio') {
    let body;
    try {
      body = await readBody(req, 256 * 1024);
    } catch (err) {
      return sendJSON(res, err.statusCode ?? 400, { error: 'bad_request', message: err.message });
    }
    const model = registry.get(body.model);
    if (model?.render?.kind !== 'audio' || typeof model.render.workflow !== 'string') {
      return sendJSON(res, 400, { error: 'no_workflow', message: 'This model does not render audio.' });
    }
    const style = String(body.style ?? '').trim();
    if (!style) return sendJSON(res, 400, { error: 'empty_prompt', message: 'Write a style first.' });
    if (style.length > 2000) return sendJSON(res, 400, { error: 'bad_settings', message: 'The style is at most 2000 characters.' });
    const lyrics = String(body.lyrics ?? '').trim();
    if (lyrics.length > 6000) return sendJSON(res, 400, { error: 'bad_settings', message: 'The lyrics are at most 6000 characters.' });
    const mode = body.mode ?? 'full';
    if (!['full', 'melody', 'off'].includes(mode)) return sendJSON(res, 400, { error: 'bad_settings', message: 'The mode is "full", "melody" or "off".' });
    let maxDuration = Number(body.max_duration);
    if (!Number.isFinite(maxDuration)) maxDuration = 180;
    maxDuration = Math.min(360, Math.max(10, maxDuration));
    let seed = Math.floor(Math.random() * 2 ** 32);
    const given = Number(body.seed);
    if (body.seed !== undefined && body.seed !== null && Number.isInteger(given) && given >= 0 && given <= 2 ** 32 - 1) seed = given;
    let wf;
    try {
      wf = JSON.parse(readFileSync(path.join(ROOT, model.render.workflow), 'utf8'));
    } catch {
      return sendJSON(res, 500, { error: 'no_workflow', message: 'The audio workflow could not be read.' });
    }
    // By class type, not by node id: the fixed workflow's node numbers are
    // not this route's concern.
    for (const node of Object.values(wf)) {
      const type = node?.class_type;
      if (type === 'YuE2GenerateABC' || type === 'YuE2GenerateMusic') {
        node.inputs.style = style;
        node.inputs.lyrics = lyrics;
        node.inputs.seed = seed;
        if (type === 'YuE2GenerateMusic') node.inputs.max_duration = maxDuration;
      } else if (type === 'KSampler') {
        node.inputs.seed = seed;
      }
    }
    if (mode === 'off') {
      // No score: the ABC node goes, and the music node runs with no abc.
      for (const [k, node] of Object.entries(wf)) {
        if (node?.class_type === 'YuE2GenerateABC') delete wf[k];
      }
      const music = Object.values(wf).find((n) => n?.class_type === 'YuE2GenerateMusic');
      if (music) {
        music.inputs.abc = '';
        music.inputs.mode = 'full';
      }
    } else {
      for (const node of Object.values(wf)) {
        if (node?.class_type === 'YuE2GenerateABC' || node?.class_type === 'YuE2GenerateMusic') node.inputs.mode = mode;
      }
    }

    const sse = openSSE(req, res);
    const abort = new AbortController();
    // res, not req: see handleGenerate. A closed tab cancels the render.
    res.on('close', () => abort.abort());
    const ticket = inferenceQueue.enqueue({ user: who, model: model.key, kind: 'render' });
    ticket.onPosition((position) => {
      if (position > 0) sse.send('queued', { position });
    });

    let unloaded = false;
    try {
      if (!(await ticket.turn(abort.signal)) || sse.closed) return;

      if (!(await songComfy().up())) {
        sse.send('status', { state: 'starting' });
        await songComfy().start();
        await songComfy().refreshLists();
      }
      // Measured the same way as a picture: unload the LLM only when this
      // render would not fit beside what is on the card.
      if (!songComfy().ownCard && (await songComfy().roomFor(model.render.vram_gb)) === false) {
        sse.send('status', { state: 'freeing_llm' });
        const out = await llm.unloadAll();
        unloaded = out.unloaded?.length > 0;
        if (unloaded) console.log(`[render] unloaded ${out.unloaded.join(', ')} to make room`);
      }

      console.log(`[render] ${who}: ${model.key} audio ${mode} ${maxDuration}s seed ${seed}`);
      const rec = await songComfy().run(
        { api: wf, ui: null, user: who, model: model.key, settings: { mode, max_duration: maxDuration, seed }, positive: style, negative: lyrics, output: 'audio', extra: { style, lyrics } },
        { onEvent: (name, data) => sse.send(name, data), signal: abort.signal }
      );
      sse.send('done', {
        id: rec.id,
        url: `/api/render/${rec.id}${rec.ext}`,
        kind: 'audio',
        model: rec.model,
        settings: rec.settings,
        ms: rec.ms,
        llm_unloaded: unloaded,
      });
    } catch (err) {
      if (!err.code) console.error('[render] failed:', err);
      sse.send('error', { code: err.code ?? 'render_failed', message: err.message });
    } finally {
      // The LLM was unloaded for this render, so the next prompt generation
      // has to load it again: ComfyUI lets go of the card first.
      if (unloaded) await songComfy().free();
      ticket.release();
      sse.end();
    }
    return;
  }

  if (!mayRender(req)) {
    return sendJSON(res, 403, {
      error: 'forbidden',
      message: 'That needs the "render" permission, which the owner grants per account.',
    });
  }

  // What the Render panel and its settings pop-out are built from.
  if (req.method === 'GET' && pathname === '/api/render/options') {
    const model = registry.get(url.searchParams.get('model'));
    if (!model) return sendJSON(res, 400, { error: 'unknown_model', message: 'Unknown model.' });
    // A workflow of yours that has since been deleted falls back to the
    // starter rather than hiding the whole section.
    const mine = userRender.read(who);
    const asked = url.searchParams.get('workflow') || null;
    const workflowId = asked && mine.workflows.some((w) => w.id === asked && w.models.includes(model.key)) ? asked : null;
    const setup = renderSetup(model, { user: who, workflowId });
    if (setup.error) return sendJSON(res, 200, { available: false, message: setup.error });
    const running = await comfy.up();
    // Fresh from ComfyUI when it is up; the cached lists when it is asleep,
    // rather than waking it to fill two dropdowns.
    const lists = running ? await comfy.refreshLists() : comfy.lists;
    const withDefault = (list, v) => (list.length ? (list.includes(v) ? list : [v, ...list]) : [v]);
    return sendJSON(res, 200, {
      available: true,
      model: model.key,
      workflow: setup.ownWorkflow?.name ?? path.basename(model.render.workflow, '.json'),
      // The Workflow dropdown: the starter, then this person's own for this
      // model. One waiting for the owner is listed but cannot run yet.
      workflow_id: workflowId,
      workflows: [
        { id: null, name: `Starter: ${path.basename(model.render.workflow, '.json')}`, approved: true },
        ...mine.workflows
          .filter((w) => w.models.includes(model.key))
          .map((w) => ({ id: w.id, name: w.name, approved: w.approved })),
      ],
      runnable: setup.ownWorkflow ? setup.ownWorkflow.approved : true,
      my_presets: mine.presets.filter((p) => p.model === model.key),
      has_negative: model.has_negative,
      defaults: setup.defaults,
      presets: setup.presets,
      model_files: setup.modelFiles.map((file) => ({ file, ...setup.filePresets[file] })),
      text_encoders: setup.textEncoders,
      vaes: setup.vaes,
      // Null when the workflow has no Power Lora Loader: no LoRA section.
      loras: setup.map.lora ? setup.loras : null,
      max_loras: MAX_LORAS,
      tag_model: Boolean(model.tag_style),
      samplers: withDefault(lists.samplers, setup.defaults.sampler),
      schedulers: withDefault(lists.schedulers, setup.defaults.scheduler),
      caps: comfy.caps,
      tiers: RESOLUTION_TIERS,
      // Width and height per aspect and tier, worked out here so the client
      // holds no second copy of the rounding rule. Null for N/A: the
      // workflow's own size.
      sizes: Object.fromEntries(
        (model.aspect_ratios ?? []).map((a) => [
          a,
          {
            native: nativeSizeFor(a, setup.defaults.width, setup.defaults.height),
            ...Object.fromEntries(RESOLUTION_TIERS.map((t) => [t, sizeFor(a, t)])),
          },
        ])
      ),
      running,
    });
  }

  // Our starter workflow for a model, as a template to build your own on
  // (owner's ask, 5 Oct 2026: start from something that works, and do not
  // make it elaborate). The ComfyUI-layout copy when the model ships one,
  // else the API file — ComfyUI opens either.
  if (req.method === 'GET' && pathname === '/api/render/starter') {
    const model = registry.get(url.searchParams.get('model'));
    const r = model?.render;
    if (!r?.workflow) return sendJSON(res, 404, { error: 'not_found', message: 'That model has no render workflow.' });
    let text = null;
    for (const rel of [r.ui_workflow, r.workflow].filter(Boolean)) {
      try {
        text = readFileSync(path.resolve(ROOT, rel), 'utf8');
        break;
      } catch {
        /* try the next */
      }
    }
    if (!text) return sendJSON(res, 404, { error: 'not_found', message: `The ${model.label} workflow could not be read.` });
    res.writeHead(200, {
      'content-type': 'application/json; charset=utf-8',
      'content-disposition': `attachment; filename="promptforge-${model.key}.json"`,
      'cache-control': 'no-store',
    });
    return res.end(text);
  }

  // Pin: onto the pinboard with its prompt, where it is kept like any pin.
  const pin = /^\/api\/render\/(r_[a-f0-9]{24})\/pin$/.exec(pathname);
  if (req.method === 'POST' && pin) {
    const rec = comfy.readRender(pin[1]);
    if (!rec || rec.user !== who) return sendJSON(res, 404, { error: 'not_found', message: 'That render is gone (they are kept for a day).' });
    const body = await readBody(req, 64 * 1024).catch(() => ({}));
    const stamp = new Date(rec.created_at).toISOString().slice(0, 16).replace(/[-:T]/g, '');
    try {
      const entry = sharedImages.save({
        username: who,
        name: body.name || `${rec.model}-render-${stamp}`,
        bytes: readFileSync(rec.file),
        contentType: 'image/png',
        text: rec.positive,
        brief: String(body.brief ?? ''),
        model: rec.model,
      });
      return sendJSON(res, 201, entry);
    } catch (err) {
      return sendJSON(res, err.statusCode ?? 400, { error: 'pin_failed', message: err.message });
    }
  }

  // Your own workflows (stage 3). Private: every route here reads and writes
  // only the caller's own folder.
  const renderable = () => registry.all().filter((m) => m.render?.workflow).map((m) => m.key);
  if (req.method === 'POST' && pathname === '/api/render/workflows') {
    try {
      const body = await readBody(req, 8 * 1024 * 1024);
      const entry = userRender.addWorkflow(
        who,
        // The owner's own uploads run straight away; everyone else's wait.
        { name: body.name, models: body.models, api: body.api, ui: body.ui, approved: isOwner(req) },
        { modelKeys: renderable() }
      );
      if (!entry.approved) console.log(`[render] ${who} uploaded workflow "${entry.name}", waiting for approval`);
      return sendJSON(res, 201, entry);
    } catch (err) {
      return sendJSON(res, err.statusCode ?? 400, { error: 'bad_workflow', message: err.message });
    }
  }
  const delWorkflow = /^\/api\/render\/workflows\/(w_[a-f0-9]{16})$/.exec(pathname);
  if (req.method === 'DELETE' && delWorkflow) {
    try {
      userRender.removeWorkflow(who, delWorkflow[1]);
      return sendJSON(res, 200, { ok: true });
    } catch (err) {
      return sendJSON(res, err.statusCode ?? 400, { error: 'not_found', message: err.message });
    }
  }
  // Your own presets: steps, CFG, sampler, scheduler and file, by name.
  if (pathname === '/api/render/presets' && (req.method === 'POST' || req.method === 'DELETE')) {
    try {
      const body = await readBody(req, 16 * 1024);
      if (req.method === 'DELETE') {
        userRender.removePreset(who, body.model, body.name);
        return sendJSON(res, 200, { ok: true });
      }
      return sendJSON(res, 201, userRender.savePreset(who, body, { modelKeys: renderable() }));
    } catch (err) {
      return sendJSON(res, err.statusCode ?? 400, { error: 'bad_preset', message: err.message });
    }
  }

  // Clearing the session history takes this person's renders with it.
  if (req.method === 'DELETE' && pathname === '/api/render') {
    return sendJSON(res, 200, { deleted: comfy.forgetUser(who) });
  }

  if (req.method === 'POST' && pathname === '/api/render') {
    let body;
    try {
      body = await readBody(req, 256 * 1024);
    } catch (err) {
      return sendJSON(res, err.statusCode ?? 400, { error: 'bad_request', message: err.message });
    }
    const model = registry.get(body.model);
    if (!model) return sendJSON(res, 400, { error: 'unknown_model', message: 'Unknown model.' });
    const setup = renderSetup(model, { user: who, workflowId: body.workflow || null });
    if (setup.error) return sendJSON(res, 400, { error: 'no_workflow', message: setup.error });
    // A workflow is a program ComfyUI runs; one somebody else uploaded runs
    // only once the owner has looked at it (agreed 3 Oct 2026).
    if (setup.ownWorkflow && !setup.ownWorkflow.approved) {
      return sendJSON(res, 403, { error: 'awaiting_approval', message: 'That workflow is waiting for the owner to approve it.' });
    }
    const prompt = String(body.positive ?? '').trim();
    if (!prompt) return sendJSON(res, 400, { error: 'empty_prompt', message: 'Generate a prompt first.' });
    const checked = validateSettings(body.settings, {
      caps: comfy.caps,
      samplers: comfy.lists.samplers,
      schedulers: comfy.lists.schedulers,
      modelFiles: setup.modelFiles,
      textEncoders: setup.textEncoders,
      vaes: setup.vaes,
      loras: setup.loras.map((l) => l.file),
    });
    if (!checked.ok) return sendJSON(res, 400, { error: 'bad_settings', message: checked.message });
    // The text, assembled here so every caller gets the same rule: the model
    // file's prefix, then the triggers of the LoRAs switched on, then the
    // prompt. Negative: the one the model wrote, else the file's own, else the
    // model's basic one (a file's negative replaces the basic, agreed 3 Oct).
    const filePreset = setup.filePresets[checked.settings.model_file ?? setup.defaults.model_file] ?? {};
    const positive = composePositive({
      prompt,
      prefix: filePreset.prefix,
      triggers: checked.settings.loras.flatMap((l) => setup.loras.find((x) => x.file === l.file)?.triggers ?? []),
      tagModel: Boolean(model.tag_style),
    });
    // The Render panel sends the negative as the person left it in its box
    // (4 Oct 2026, owner: auto-filled with a good one, then theirs to change),
    // and that is used exactly, empty included. Without one — chat — the same
    // rule that fills the box applies here.
    const negative = !model.has_negative
      ? ''
      : typeof body.negative === 'string'
        ? body.negative.trim().slice(0, 4000)
        : String(body.negative_segment ?? '').trim() || filePreset.negative || setup.defaults.negative;

    const sse = openSSE(req, res);
    const abort = new AbortController();
    // res, not req: see handleGenerate. A closed tab cancels the render.
    res.on('close', () => abort.abort());
    const ticket = inferenceQueue.enqueue({ user: who, model: model.key, kind: 'render' });
    ticket.onPosition((position) => {
      if (position > 0) sse.send('queued', { position });
    });

    let unloaded = false;
    try {
      if (!(await ticket.turn(abort.signal)) || sse.closed) return;

      if (!(await comfy.up())) {
        sse.send('status', { state: 'starting' });
        await comfy.start();
        await comfy.refreshLists();
      }
      // Measured 3 Oct: the default LLM and an image model share the card.
      // Unload only when this render would not fit beside what is there.
      // Never when ComfyUI has its own card: the LLMs are not on it.
      if (!comfy.ownCard && (await comfy.roomFor(setup.vramGb)) === false) {
        sse.send('status', { state: 'freeing_llm' });
        const out = await llm.unloadAll();
        unloaded = out.unloaded?.length > 0;
        if (unloaded) console.log(`[render] unloaded ${out.unloaded.join(', ')} to make room`);
      }

      const filled = fillWorkflow(setup.wf, setup.ui, setup.map, { positive, negative, settings: checked.settings });
      console.log(`[render] ${who}: ${model.key} ${checked.settings.width}x${checked.settings.height} ${checked.settings.steps} steps`);
      const rec = await comfy.run(
        { api: filled.api, ui: filled.ui, user: who, model: model.key, settings: checked.settings, positive, negative },
        { onEvent: (name, data) => sse.send(name, data), signal: abort.signal }
      );
      sse.send('done', {
        id: rec.id,
        url: `/api/render/${rec.id}.png`,
        model: rec.model,
        settings: rec.settings,
        positive,
        negative,
        ms: rec.ms,
        llm_unloaded: unloaded,
      });
    } catch (err) {
      if (!err.code) console.error('[render] failed:', err);
      sse.send('error', { code: err.code ?? 'render_failed', message: err.message });
    } finally {
      // The LLM was unloaded for this render, so the next prompt generation
      // has to load it again: ComfyUI lets go of the card first.
      if (unloaded) await comfy.free();
      ticket.release();
      sse.end();
    }
    return;
  }

  return sendJSON(res, 404, { error: 'not_found', message: `No route for ${pathname}` });
}
