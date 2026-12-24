// The owner's routes. Nothing here checks who is asking: server.mjs does, before any of it runs.
import { spawn } from 'node:child_process';
import { createReadStream, existsSync, mkdirSync, readFileSync, statSync, writeFileSync } from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import {
  auth, benchRunner, bind, bindSource, comfy, config, featureSetup, featureSource, h3Guides,
  inferenceQueue, llm, localLlmConfigured, localTaggerKeys, modelRequests, networkChoiceFile, port,
  registry, reloadTaggers, ROOT, runtime, setComfy, setTraining, taggerConfig, taggerSetup, tags,
  training, usageStats,
} from './context.mjs';
import { createComfy } from '../comfyui.mjs';
import { cleanUrl, findComfy } from '../featuresetup.mjs';
import { GUIDE_URLS, LICENCE_URL, referencesMissing } from '../h3guides.mjs';
import { editSettings } from '../imageedit.mjs';
import { parseKeepAlive } from '../keepalive.mjs';
import { probeModels } from '../llm.mjs';
import { createTraining } from '../training.mjs';
import { whoIs } from './access.mjs';
import { setEdit } from './edit.mjs';
import { MIME, readBody, readRawBody, sendJSON } from './http.mjs';

/**
 * /api/admin/tags/update — owner only, enforced by the caller.
 *
 * Runs scripts/update-tags.mjs as a child process rather than importing it.
 * Two reasons, both practical: node:sqlite is synchronous, so ~180,000
 * inserts plus an index build and a VACUUM would block the event loop and
 * freeze the app for everyone while it ran; and the script already exists,
 * is the documented command, and stays the single definition of what an
 * import means.
 *
 * The store's handle is closed for the duration. The script renames a freshly
 * built database over the live file, and Windows refuses to rename over an
 * open handle. Searches degrade to a message in the suggestion list while it
 * is shut — the same path a missing database already takes.
 */
let tagUpdateRunning = false;

export async function handleAdminTagsUpdate(req, res) {
  if (req.method !== 'POST') {
    return sendJSON(res, 405, { error: 'method_not_allowed' });
  }
  if (tagUpdateRunning) {
    return sendJSON(res, 409, {
      error: 'already_running',
      message: 'A tag update is already running.',
    });
  }

  tagUpdateRunning = true;
  tags.close('tag database is being updated — try again in a moment');

  const started = Date.now();
  const script = path.join(ROOT, 'scripts', 'update-tags.mjs');
  const lines = [];

  try {
    const code = await new Promise((resolve, reject) => {
      const child = spawn(process.execPath, [script], { cwd: ROOT });
      const take = (buf) => {
        // Split on newline and trim, rather than a regex: CRLF is handled by
        // the trim, and this line has no escapes to get mangled.
        for (const line of String(buf).split(String.fromCharCode(10))) {
          if (line.trim()) lines.push(line.trim());
        }
      };
      child.stdout.on('data', take);
      child.stderr.on('data', take);
      child.on('error', reject);
      child.on('close', resolve);
    });

    // Reopen whatever is on disk now: the new database on success, and the
    // untouched old one on failure, since the script only ever replaces it
    // after everything has succeeded.
    const info = tags.reload();

    if (code !== 0) {
      return sendJSON(res, 502, {
        error: 'update_failed',
        message: lines[lines.length - 1] ?? `update-tags exited ${code}`,
        took_ms: Date.now() - started,
        log: lines,
        tags: info,
      });
    }

    return sendJSON(res, 200, {
      ok: true,
      took_ms: Date.now() - started,
      log: lines,
      tags: info,
    });
  } catch (err) {
    tags.reload();
    return sendJSON(res, 500, {
      error: 'update_failed',
      message: err.message,
      took_ms: Date.now() - started,
      log: lines,
    });
  } finally {
    tagUpdateRunning = false;
  }
}
/**
 * /api/admin/queue/move — owner only, enforced by the caller.
 *
 * Five people share one GPU and one FIFO line. Most of the time first-come is
 * exactly right, and the queue is deliberately not a priority system — but
 * "someone is three deep behind a 27B h3 generation and needs one quick
 * prompt" is a real situation on this box, and the alternative to a control
 * is asking people to stop working.
 *
 * **Owner-gated on purpose.** It is not a fairness mechanism, it is an
 * override, and an override everyone holds is just a race to click first.
 * The gate is the blanket `/api/admin/` check above, which is server-side and
 * cannot be reached by hiding a button — the same rule the rest of the admin
 * surface follows.
 *
 * Reordering never touches a running job, and never cancels anything. The
 * worst it can do is make someone wait one place longer, which the queue
 * already tells them about through the position events they are subscribed
 * to.
 */
export async function handleAdminQueueMove(req, res) {
  if (req.method !== 'POST') {
    return sendJSON(res, 405, { error: 'method_not_allowed', message: 'POST only.' });
  }
  const body = await readBody(req, 4 * 1024);
  const id = Number(body.id);
  if (!Number.isInteger(id)) {
    return sendJSON(res, 400, { error: 'bad_id', message: 'A numeric job id is required.' });
  }

  const result = inferenceQueue.move(id, String(body.direction ?? 'up'));
  if (!result.ok) {
    // 409 for a job that moved on under them, 400 for a direction that does
    // not exist. The first is a race and the panel just refreshes; the second
    // is a caller bug.
    const status = result.code === 'bad_direction' ? 400 : 409;
    return sendJSON(res, status, { error: result.code, message: result.message });
  }
  // The new line comes back with the result, so the panel repaints from the
  // authoritative order rather than guessing what its own click did.
  return sendJSON(res, 200, { ...result, queue: inferenceQueue.stats() });
}

/**
 * /api/admin/models/keep-alive — owner only, enforced by the caller.
 *
 * Body: { value }. Accepts a preset, a bare number of minutes, or anything
 * Ollama's duration syntax covers - see parseKeepAlive, which is where the
 * "what a person is likely to type" work lives.
 *
 * Owner-gated because it is a decision about a shared card, not a personal
 * preference: setting it to "never unload" on a box that also runs ComfyUI
 * takes the GPU away from everyone else's image generation.
 *
 * Takes effect on the next request and persists across restarts. It does NOT
 * change what is loaded right now - Ollama applies keep_alive when it serves a
 * request, so shortening it does not evict anything already resident. Offload
 * is the button for that, and the panel says so.
 */
export async function handleAdminKeepAlive(req, res) {
  if (req.method !== 'POST') {
    return sendJSON(res, 405, { error: 'method_not_allowed', message: 'POST only.' });
  }
  const body = await readBody(req, 4 * 1024).catch(() => ({}));
  const parsed = parseKeepAlive(body.value);
  if (!parsed.ok) {
    return sendJSON(res, 400, { error: 'bad_value', message: parsed.message });
  }
  runtime.setKeepAlive(parsed.value);
  llm.setKeepAlive(parsed.value);
  console.log(`[llm] keep_alive set to ${parsed.value} (${parsed.label}) by ${whoIs(req)}`);
  return sendJSON(res, 200, { value: parsed.value, label: parsed.label });
}

/**
 * /api/admin/cards — owner only, enforced by the caller.
 *
 * Reserve a card. The card router (cardrouter.mjs, in front of llama-swap
 * since 29 Nov 2026) puts each model on whichever card is free; a reserved
 * card only takes the models named in its reservation, and with none named it
 * takes nothing new. The router owns the reservation file; this passes
 * through to its /cards so PromptForge, other apps and a shell all change the same
 * thing.
 *
 *   GET  -> { available, cards: { gpu0: { reserved, loaded }, ... }, models }
 *   PUT  { card, reserve: { models: [...] } | null }
 *
 * `available: false` when the LLM server is not behind the router (plain
 * llama-swap, Ollama, another box): the panel hides itself.
 */
export async function handleAdminCards(req, res) {
  const { backend, base_url: baseUrl } = llm.getBackendInfo();
  const root = String(baseUrl ?? '').replace(/[/]v1[/]?$/, '').replace(/[/]$/, '');
  const unavailable = (why) => sendJSON(res, 200, { available: false, detail: why });
  if (backend !== 'llamacpp' || !root) return unavailable('Not a llama-swap backend.');

  if (req.method === 'PUT') {
    const body = await readBody(req, 8 * 1024).catch(() => ({}));
    const reserve = body.reserve
      ? { by: whoIs(req), models: (Array.isArray(body.reserve.models) ? body.reserve.models : []).map(String) }
      : null;
    try {
      const r = await fetch(`${root}/cards`, {
        method: 'PUT',
        headers: { 'content-type': 'application/json' },
        body: JSON.stringify({ card: String(body.card ?? ''), reserve }),
        signal: AbortSignal.timeout(90_000),
      });
      const data = await r.json().catch(() => ({}));
      if (!r.ok) return sendJSON(res, r.status, { error: 'bad_value', message: data.error ?? `HTTP ${r.status}` });
      console.log(`[cards] ${body.card} ${reserve ? `reserved for ${reserve.models.join(', ') || 'nothing new'}` : 'released'} by ${whoIs(req)}`);
    } catch (err) {
      return sendJSON(res, 502, { error: 'unreachable', message: `Could not reach the card router - ${err.message}` });
    }
  } else if (req.method !== 'GET') {
    return sendJSON(res, 405, { error: 'method_not_allowed', message: 'GET or PUT only.' });
  }

  try {
    const r = await fetch(`${root}/cards`, { signal: AbortSignal.timeout(5000) });
    if (!r.ok) return unavailable(`No card router at ${root} (HTTP ${r.status}).`);
    const data = await r.json();
    const m = await fetch(`${root}/v1/models`, { signal: AbortSignal.timeout(5000) }).then((x) => x.json()).catch(() => ({}));
    return sendJSON(res, 200, { available: true, cards: data.cards ?? {}, models: (m.data ?? []).map((x) => x.id) });
  } catch (err) {
    return unavailable(`Could not reach the card router - ${err.message}`);
  }
}

/**
 * /api/admin/models/backend — owner only, enforced by the caller.
 *
 * Body: { backend?, base_url? }. Either or both may be provided; omitted
 * fields keep their current values. Switches the LLM backend live without a
 * restart. The model catalog cache is invalidated so the next poll sees the
 * new backend's models.
 */
export async function handleAdminBackend(req, res) {
  const info = () => {
    const i = llm.getBackendInfo();
    return { ...i, setup_needed: !i.saved && !localLlmConfigured };
  };
  if (req.method === 'GET') {
    return sendJSON(res, 200, info());
  }
  if (req.method !== 'POST') {
    return sendJSON(res, 405, { error: 'method_not_allowed', message: 'GET or POST only.' });
  }
  const body = await readBody(req, 4 * 1024).catch(() => ({}));
  const current = llm.getBackendInfo();
  const newBackend = body.backend || current.backend;
  const newBaseUrl = body.base_url || current.base_url;

  // The setup page's "Test connection": list what that server serves without
  // switching to it, so a typo never takes generation down for everyone.
  if (body.test) {
    return sendJSON(res, 200, await probeModels(newBackend, newBaseUrl));
  }

  if (!body.backend && !body.base_url && !body.model) {
    return sendJSON(res, 200, info());
  }

  const err = llm.setBackend(newBackend, newBaseUrl, body.model || null);
  if (err) {
    return sendJSON(res, 400, { error: 'bad_value', message: err });
  }

  console.log(`[llm] backend switched to ${newBackend} at ${newBaseUrl} by ${whoIs(req)}`);
  // Generation follows at once. A few things are decided once at boot from
  // the backend TYPE - the llama-swap idle-offload clock, the vision
  // cross-check's default server - so a change of type wants a restart.
  // Its address too: picture reading keeps the one it started with.
  const restart = newBackend !== current.backend || llm.getBackendInfo().base_url !== current.base_url;
  return sendJSON(res, 200, { ...info(), restart_recommended: restart });
}

/**
 * /api/admin/benchmark — owner only, enforced by the caller.
 *
 *   GET            the run in progress (or the last one) and the models on
 *                  offer - the same list the "Written by" picker shows
 *   POST .../run   { models: [...] } start one; runs in the background
 *   POST .../cancel stop after the current generation
 */
export async function handleAdminBenchmark(req, res, pathname) {
  if (req.method === 'GET' && pathname === '/api/admin/benchmark') {
    const hidden = config.llm?.hidden_models ?? [];
    const catalog = (await llm.catalog().catch(() => null)) ?? [];
    const models = catalog
      .map((c) => c.model)
      .filter((m) => m === llm.model || !hidden.some((h) => String(m).startsWith(h)));
    return sendJSON(res, 200, { ...benchRunner.status(), available: models, default_model: llm.model });
  }
  if (req.method !== 'POST') {
    return sendJSON(res, 405, { error: 'method_not_allowed', message: 'GET, or POST to /run or /cancel.' });
  }
  if (pathname === '/api/admin/benchmark/run') {
    const body = await readBody(req, 16 * 1024).catch(() => ({}));
    const started = benchRunner.start(Array.isArray(body.models) ? body.models : []);
    if (!started.ok) return sendJSON(res, 409, { error: 'not_started', message: started.message });
    console.log(`[benchmark] started by ${whoIs(req)} on ${body.models.length} model(s)`);
    return sendJSON(res, 200, benchRunner.status());
  }
  if (pathname === '/api/admin/benchmark/cancel') return sendJSON(res, 200, benchRunner.cancel());
  return sendJSON(res, 404, { error: 'not_found', message: `No route for ${pathname}` });
}

/**
 * /api/admin/training — the owner, or an account holding the `train` grant
 * (26 Sep 2026), enforced by the caller through ADMIN_GRANT_PREFIXES.
 *
 *   GET             /api/admin/training/status - { running, logs, images } from TrainFlow
 *   POST            /api/admin/training/start  - forwards the Settings body as-is
 *   POST            /api/admin/training/stop
 */
export async function handleAdminTraining(req, res, pathname, url) {
  if (req.method === 'GET' && pathname === '/api/admin/training/status') {
    const result = await training.status();
    if (!result.ok) return sendJSON(res, result.status, { error: 'training_unavailable', message: result.message });
    return sendJSON(res, 200, result.data);
  }
  // Dataset uploads. TrainFlow has no upload route of its own - only path
  // fields naming files that are already on the box - so without this the
  // only way to get a training set there is scp, which is no answer for
  // someone working in a browser.
  if (req.method === 'GET' && pathname === '/api/admin/training/layout') {
    const result = training.layout();
    return sendJSON(res, result.status, result.data);
  }
  if (req.method === 'GET' && pathname === '/api/admin/training/output') {
    const result = training.listOutput(url.searchParams.get('slot'));
    return sendJSON(res, result.status, result.ok ? result.data : { error: 'not_found', message: result.message });
  }
  // Streamed, not buffered: a LoRA is hundreds of megabytes and reading one
  // into memory to hand it over would be a needless spike on a shared box.
  if (req.method === 'GET' && pathname === '/api/admin/training/download') {
    const target = training.outputFilePath(url.searchParams.get('slot'), url.searchParams.get('file'));
    if (!target) return sendJSON(res, 404, { error: 'not_found', message: 'No such file in that output slot.' });
    const st = statSync(target);
    res.writeHead(200, {
      'content-type': MIME[path.extname(target).toLowerCase()] ?? 'application/octet-stream',
      'content-length': st.size,
      'content-disposition': `attachment; filename="${path.basename(target).replace(/"/g, '')}"`,
      'cache-control': 'no-store',
    });
    return createReadStream(target)
      .on('error', () => res.destroy())
      .pipe(res);
  }
  if (req.method === 'GET' && pathname === '/api/admin/training/datasets') {
    const result = training.listDatasets();
    return sendJSON(res, result.status, result.ok ? result.data : { error: 'bad_request', message: result.message });
  }
  if (req.method === 'GET' && pathname === '/api/admin/training/dataset') {
    const result = training.listDataset(url.searchParams.get('name'));
    return sendJSON(res, result.status, result.ok ? result.data : { error: 'bad_request', message: result.message });
  }
  if (req.method === 'PUT' && pathname === '/api/admin/training/dataset') {
    const maxMb = config.training?.max_upload_mb ?? 64;
    let buf;
    try {
      buf = await readRawBody(req, maxMb * 1024 * 1024);
    } catch (err) {
      return sendJSON(res, err.statusCode === 413 ? 413 : 400, {
        error: 'upload_failed',
        message: err.statusCode === 413 ? `Over the ${maxMb} MB per-file limit.` : 'Could not read the upload.',
      });
    }
    const result = training.saveDatasetFile(url.searchParams.get('name'), url.searchParams.get('file'), buf);
    return sendJSON(res, result.status, result.ok ? result.data : { error: 'upload_failed', message: result.message });
  }

  if (req.method !== 'POST') {
    return sendJSON(res, 405, { error: 'method_not_allowed', message: 'GET .../status, or POST to /start or /stop.' });
  }
  if (pathname === '/api/admin/training/start') {
    const body = await readBody(req, 64 * 1024).catch(() => ({}));
    const result = await training.start(body);
    if (!result.ok) return sendJSON(res, result.status, { error: 'training_start_failed', message: result.message });
    console.log(`[training] start requested by ${whoIs(req)}: ${result.data?.message ?? ''}`);
    return sendJSON(res, 200, result.data);
  }
  if (pathname === '/api/admin/training/stop') {
    const result = await training.stop();
    if (!result.ok) return sendJSON(res, result.status, { error: 'training_stop_failed', message: result.message });
    console.log(`[training] stop requested by ${whoIs(req)}`);
    return sendJSON(res, 200, result.data);
  }
  return sendJSON(res, 404, { error: 'not_found', message: `No route for ${pathname}` });
}

/**
 * /api/admin/taggers — owner only, enforced by the caller.
 *
 *   GET                     each tagger: found or missing, where, who set it
 *   POST .../scan {folder}  search a folder for the files by name; save and
 *                           load whatever complete set turns up
 *   POST .../download {key} fetch a public WD tagger into taggers/ (runs in
 *                           the background; GET reports progress)
 */
export async function handleAdminTaggers(req, res, pathname) {
  const reply = (extra = {}) => sendJSON(res, 200, { ...taggerSetup.status(taggerConfig, localTaggerKeys), ...extra });
  if (req.method === 'GET' && pathname === '/api/admin/taggers') return reply();
  if (req.method !== 'POST') {
    return sendJSON(res, 405, { error: 'method_not_allowed', message: 'GET, or POST to /scan or /download.' });
  }
  const body = await readBody(req, 4 * 1024).catch(() => ({}));

  if (pathname === '/api/admin/taggers/scan') {
    const folder = String(body.folder ?? '').trim().replace(/^["']|["']$/g, '');
    if (!folder || !existsSync(folder) || !statSync(folder).isDirectory()) {
      return sendJSON(res, 400, { error: 'bad_folder', message: `"${folder}" is not a folder on this machine.` });
    }
    const { found, searched, capped } = taggerSetup.scan(folder, taggerConfig);
    // A tagger taggers.local.yaml pins is reported but never overwritten.
    const usable = Object.fromEntries(
      Object.entries(found).filter(([k]) => !localTaggerKeys.some((x) => x.startsWith(`taggers.${k}.`)))
    );
    if (Object.keys(usable).length) {
      taggerSetup.save(usable);
      reloadTaggers();
      console.log(`[taggers] found in ${folder}: ${Object.keys(usable).join(', ')} — set by ${whoIs(req)}`);
    }
    return reply({ scan: { folder, found: Object.keys(found), searched, capped } });
  }

  if (pathname === '/api/admin/taggers/download') {
    const key = String(body.key ?? '');
    if (localTaggerKeys.some((x) => x.startsWith(`taggers.${key}.`))) {
      return sendJSON(res, 409, { error: 'managed_elsewhere', message: 'That tagger is set in config/taggers.local.yaml on this machine.' });
    }
    const started = taggerSetup.startDownload(key, taggerConfig, () => {
      reloadTaggers();
      console.log(`[taggers] ${key} downloaded into taggers/`);
    });
    if (!started.ok) return sendJSON(res, 400, { error: 'bad_value', message: started.message });
    return reply();
  }

  return sendJSON(res, 404, { error: 'not_found', message: `No route for ${pathname}` });
}

/**
 * /api/admin/network — owner only, enforced by the caller.
 *
 * The "Let other devices connect" switch. GET says what is running, what is
 * saved for the next start, who decides (the switch, server.local.yaml, or
 * the environment - a container), and the addresses other devices would use.
 * POST { allow_remote } saves the choice; it takes effect at the next start.
 */
export async function handleAdminNetwork(req, res) {
  const running = !['127.0.0.1', 'localhost', '::1'].includes(bind);
  const source = bindSource();
  const file = networkChoiceFile(config);
  let saved = running;
  try {
    if (existsSync(file)) saved = JSON.parse(readFileSync(file, 'utf8')).allow_remote === true;
  } catch { /* unreadable: report the running state */ }

  if (req.method === 'POST') {
    if (source === 'environment' || source === 'local_config') {
      return sendJSON(res, 409, {
        error: 'managed_elsewhere',
        message: source === 'environment'
          ? 'This is set by the container (PROMPTFORGE_BIND in compose.yaml), not here.'
          : 'This is set in config/server.local.yaml on this machine, not here.',
      });
    }
    const body = await readBody(req, 1024).catch(() => ({}));
    if (typeof body.allow_remote !== 'boolean') {
      return sendJSON(res, 400, { error: 'bad_value', message: 'allow_remote must be true or false.' });
    }
    mkdirSync(path.dirname(file), { recursive: true });
    writeFileSync(file, JSON.stringify({ allow_remote: body.allow_remote }, null, 2));
    saved = body.allow_remote;
    console.log(`[network] other devices ${saved ? 'may' : 'may not'} connect after the next start — set by ${whoIs(req)}`);
  } else if (req.method !== 'GET') {
    return sendJSON(res, 405, { error: 'method_not_allowed', message: 'GET or POST only.' });
  }

  return sendJSON(res, 200, {
    allow_remote: running,
    saved,
    restart_needed: saved !== running,
    source,
    in_container: existsSync('/.dockerenv') || existsSync('/run/.containerenv'),
    port,
    addresses: running ? lanAddresses(port) : [],
  });
}

/**
 * /api/admin/setup/comfyui — owner only, enforced by the caller. Rendering
 * from the setup wizard and the Setup panel: GET says where it stands; POST
 * { folder } finds ComfyUI and its Python in one pasted folder, { url } uses a
 * ComfyUI that is already running, { enabled: false } switches rendering off.
 *
 * Switching it ON from off rebuilds the client at once - nothing can be
 * running or held yet. Any other change waits for a restart, because a
 * ComfyUI this server started has to be stopped by the client that started it.
 */
export async function handleAdminComfySetup(req, res) {
  const source = featureSource('comfyui');
  const reply = async () => {
    const saved = source === 'setting' ? featureSetup.read('comfyui') : null;
    const now = config.comfyui ?? {};
    const restartNeeded = Boolean(saved) && (
      Boolean(saved.enabled) !== comfy.enabled ||
      (saved.enabled && ((saved.dir || '') !== (now.dir || '') || (saved.url || '') !== (now.url || '')))
    );
    return sendJSON(res, 200, {
      enabled: comfy.enabled,
      running: comfy.enabled ? await comfy.up() : false,
      dir: now.dir || '',
      url: now.url || '',
      saved: saved ? { enabled: Boolean(saved.enabled), dir: saved.dir || '', url: saved.url || '' } : null,
      source,
      restart_needed: restartNeeded,
      in_container: existsSync('/.dockerenv') || existsSync('/run/.containerenv'),
      installer_url: 'https://github.com/darksidewalker/dasiwa-comfyui-installer',
    });
  };
  if (req.method === 'GET') return reply();
  if (req.method !== 'POST') return sendJSON(res, 405, { error: 'method_not_allowed', message: 'GET or POST only.' });
  if (source === 'environment' || source === 'local_config') {
    return sendJSON(res, 409, { error: 'managed_elsewhere', message: 'Rendering is set in config/server.local.yaml on this machine, not here.' });
  }
  const body = await readBody(req, 4 * 1024).catch(() => ({}));
  let choice;
  if (body.enabled === false) {
    choice = { enabled: false };
  } else if (body.folder !== undefined) {
    const found = findComfy(body.folder);
    if (found.error) return sendJSON(res, 400, { error: 'not_found', message: found.error });
    choice = { enabled: true, dir: found.dir, python: found.python, url: 'http://127.0.0.1:8188' };
  } else if (body.url !== undefined) {
    const url = cleanUrl(body.url);
    if (!url) return sendJSON(res, 400, { error: 'bad_value', message: 'Enter an address like http://127.0.0.1:8188.' });
    const up = await fetch(`${url}/system_stats`, { signal: AbortSignal.timeout(4000) }).then((r) => r.ok, () => false);
    if (!up) {
      return sendJSON(res, 400, {
        error: 'unreachable',
        message: `No ComfyUI answering at ${url}. Is it running? On another machine or outside this container it needs --listen.`,
      });
    }
    choice = { enabled: true, dir: '', python: '', url };
  } else {
    return sendJSON(res, 400, { error: 'bad_value', message: 'Send a folder, an address, or enabled: false.' });
  }
  featureSetup.write('comfyui', choice);
  console.log(`[setup] rendering ${choice.enabled ? `on (${choice.dir || choice.url})` : 'off'} — set by ${whoIs(req)}`);
  if (choice.enabled && !comfy.enabled) {
    config.comfyui = { ...(config.comfyui ?? {}), ...choice };
    setComfy(createComfy(config, { rootDir: ROOT, dataDir: config.paths?.data ?? 'data' }));
    setEdit(editSettings(config));
  }
  return reply();
}

/**
 * /api/admin/setup/training — owner only, enforced by the caller. LoRA
 * training through TrainFlow: POST { url } tests the address and connects it,
 * { enabled: false } disconnects. Rebuilt at once either way: the training
 * client holds no process, only an address the proxy reads per request.
 */
export async function handleAdminTrainingSetup(req, res) {
  const source = featureSource('training');
  const reply = () => sendJSON(res, 200, {
    enabled: training.enabled,
    url: training.baseUrl || '',
    source,
    in_container: existsSync('/.dockerenv') || existsSync('/run/.containerenv'),
    project_url: 'https://github.com/darksidewalker/DaSiWa-TrainFlow',
  });
  if (req.method === 'GET') return reply();
  if (req.method !== 'POST') return sendJSON(res, 405, { error: 'method_not_allowed', message: 'GET or POST only.' });
  if (source === 'local_config') {
    return sendJSON(res, 409, { error: 'managed_elsewhere', message: 'LoRA training is set in config/server.local.yaml on this machine, not here.' });
  }
  const body = await readBody(req, 4 * 1024).catch(() => ({}));
  let choice;
  if (body.enabled === false) {
    choice = { backend: 'stub' };
  } else {
    const url = cleanUrl(body.url);
    if (!url) return sendJSON(res, 400, { error: 'bad_value', message: 'Enter an address like http://127.0.0.1:8900.' });
    const up = await fetch(url, { signal: AbortSignal.timeout(4000) }).then((r) => r.ok, () => false);
    if (!up) return sendJSON(res, 400, { error: 'unreachable', message: `Nothing answering at ${url}. Is TrainFlow running?` });
    choice = { backend: 'trainflow', base_url: url };
  }
  featureSetup.write('training', choice);
  config.training = { ...(config.training ?? {}), ...choice };
  setTraining(createTraining(ROOT, config));
  try {
    training.ensureLayout();
  } catch (err) {
    console.warn(`[training] could not create the dataset/output folders: ${err.message}`);
  }
  console.log(`[setup] LoRA training ${training.enabled ? `on (${training.baseUrl})` : 'off'} — set by ${whoIs(req)}`);
  return reply();
}

/**
 * /api/admin/setup/guides — owner only, enforced by the caller. MiniMax's
 * H3 guides, downloaded only on the owner's agreement; see server/h3guides.mjs
 * for why. GET says where it stands; POST { accept: true } saves the
 * agreement and runs scripts/fetch-h3-references.mjs, which downloads and
 * slices them. The registry reads reference files at start-up, so H3 uses
 * them after the next restart.
 */
let h3Fetch = null;
export async function handleAdminH3Guides(req, res) {
  const h3 = registry.get('h3');
  const reply = (extra = {}) => {
    const installed = h3Guides.installed();
    return sendJSON(res, 200, {
      installed,
      accepted: Boolean(h3Guides.accepted()),
      // On disk, but this running server loaded H3 without them.
      restart_needed: installed && referencesMissing(h3),
      licence_url: LICENCE_URL,
      guide_urls: GUIDE_URLS,
      ...extra,
    });
  };
  if (req.method === 'GET') return reply();
  if (req.method !== 'POST') return sendJSON(res, 405, { error: 'method_not_allowed', message: 'GET or POST only.' });
  const body = await readBody(req, 4 * 1024).catch(() => ({}));
  if (body.accept !== true) {
    return sendJSON(res, 400, { error: 'bad_value', message: 'Send accept: true to agree to the licence and download.' });
  }
  h3Guides.accept(whoIs(req));
  console.log(`[setup] MiniMax H3 licence accepted, downloading the guides — by ${whoIs(req)}`);
  h3Fetch ??= new Promise((resolve) => {
    let out = '';
    const child = spawn(process.execPath, [path.join(ROOT, 'scripts', 'fetch-h3-references.mjs')], { cwd: ROOT });
    child.stdout.on('data', (d) => (out += d));
    child.stderr.on('data', (d) => (out += d));
    const timer = setTimeout(() => child.kill(), 180_000);
    child.on('close', (code) => {
      clearTimeout(timer);
      resolve({ ok: code === 0, log: out.trim().split('\n').slice(-12).join('\n') });
    });
    child.on('error', (err) => {
      clearTimeout(timer);
      resolve({ ok: false, log: err.message });
    });
  }).finally(() => (h3Fetch = null));
  const result = await h3Fetch;
  if (!result.ok) console.warn(`[setup] H3 guides download failed:\n${result.log}`);
  // The script's own reason for the first failure, so "permission denied"
  // does not read as "you are offline".
  const why = /FAIL\s+\S+\s+—\s+(.+)/.exec(result.log)?.[1] ?? result.log.split('\n').pop();
  return reply(result.ok ? {} : { message: `The download did not finish: ${why}`, log: result.log });
}

/**
 * The addresses another device would type, one per real network. Container
 * bridges, WSL and link-local addresses are left out: nobody can reach them
 * from another machine. 100.64.0.0/10 is the range NetBird and Tailscale hand
 * out, so it is labelled as the friends' address.
 */
function lanAddresses(p) {
  const out = [];
  for (const [name, addrs] of Object.entries(os.networkInterfaces())) {
    if (/^(docker|br-|veth|virbr|lo)|vEthernet|WSL/i.test(name)) continue;
    for (const a of addrs ?? []) {
      if (a.family !== 'IPv4' || a.internal || a.address.startsWith('169.254.')) continue;
      const [x, y] = a.address.split('.').map(Number);
      const mesh = x === 100 && y >= 64 && y <= 127;
      out.push({
        url: `http://${a.address}:${p}`,
        label: mesh ? 'Friends on your NetBird / Tailscale' : 'Other devices on your home network',
      });
    }
  }
  return out.sort((a, b) => a.label.localeCompare(b.label));
}

/**
 * /api/admin/models/unload — owner only, enforced by the caller.
 *
 * Body: { model } for one, or { all: true } for everything resident.
 *
 * keep_alive is 15m on this box because ComfyUI shares the card, so "give me
 * the GPU back now" otherwise means waiting a quarter of an hour.
 *
 * The only admin route that is not owner-only. It still is by default — an
 * override everyone holds is a race to click first — but the owner can hand
 * it to a named account from the accounts panel, because a friend waiting on
 * the GPU has a real reason to press this and the owner is not always at a
 * keyboard. ADMIN_GRANTS is the map; auth's GRANTS is why it is the only one.
 *
 * Deliberately does NOT check the queue first. A model can be unloaded while a
 * generation is running - Ollama finishes the request it is serving and drops
 * the model after - and refusing on a busy card would make the button useless
 * exactly when it is wanted. The confirm in the UI carries that warning.
 */
export async function handleAdminUnload(req, res) {
  if (req.method !== 'POST') {
    return sendJSON(res, 405, { error: 'method_not_allowed', message: 'POST only.' });
  }
  const body = await readBody(req, 4 * 1024).catch(() => ({}));

  if (body.all === true) {
    const result = await llm.unloadAll();
    return sendJSON(res, result.ok ? 200 : 502, result);
  }

  const name = String(body.model ?? '').trim();
  if (!name) {
    return sendJSON(res, 400, { error: 'no_model', message: 'Name a model, or pass all: true.' });
  }
  const result = await llm.unload(name);
  // 502 rather than 500: the failure is the backend refusing, not this server
  // breaking, and the detail comes back verbatim so the panel can say why.
  return sendJSON(res, result.ok ? 200 : 502, result);
}

/**
 * /api/admin/requests — owner only, enforced by the caller.
 *
 * Three verbs, deliberately the same three the accounts panel has: approve,
 * deny, remove. Approve and deny settle a pending request; remove clears a
 * settled one out of the list, and refuses on a pending one, because a request
 * that vanished without an answer is indistinguishable from one the app lost.
 *
 * **Approving pulls nothing.** The spec has approval "triggering a pull", and
 * that belongs to Tab 6's installed-models surface, which is out of scope —
 * a modal that quietly starts a 17GB download onto a box five people share is
 * not the smaller version of that feature. The response carries the command to
 * run instead, and the panel shows it.
 */
export async function handleAdminRequests(req, res, pathname) {
  if (req.method === 'GET' && pathname === '/api/admin/requests') {
    return sendJSON(res, 200, { requests: modelRequests.list() });
  }

  const m = pathname.match(/^\/api\/admin\/requests\/([^/]+)\/([a-z]+)$/);
  if (req.method === 'POST' && m) {
    const id = decodeURIComponent(m[1]);
    const verb = m[2];
    if (verb === 'remove') {
      return modelRequests.remove(id)
        ? sendJSON(res, 200, { deleted: id })
        : sendJSON(res, 404, { error: 'not_found', message: `No request ${id}` });
    }
    const body = await readBody(req, 4 * 1024).catch(() => ({}));
    const request = modelRequests.decide(id, verb, whoIs(req), body.note);
    return sendJSON(res, 200, {
      request,
      // Named here rather than built in the frontend: the backend knows what
      // it is, and an ollama command shown on a llama.cpp box would be a
      // confident instruction that does not work.
      pull_command:
        request.status === 'approved' && llm.backend === 'ollama'
          ? `ollama pull ${request.tag}`
          : null,
    });
  }

  return sendJSON(res, 404, { error: 'not_found', message: `No route for ${pathname}` });
}

/**
 * /api/admin/usage — owner only, enforced by the caller.
 *
 * The counters, with the backend's own catalogue merged in so a model nobody
 * has ever picked shows a zero instead of being absent. That row is the whole
 * feature: an installed 17GB model with no runs is the one to delete.
 *
 * The catalogue is best-effort. `llm.catalog()` returns its last good answer
 * or null when the backend is unreachable, and a stats panel that refuses to
 * render because a poll timed out would be worse than one showing counts
 * alone — so a failure here costs the never-used rows and nothing else.
 *
 * Only what the backend is serving, unless `?all=1`. The counts include every
 * run of the test suites, which drive the real server under fixture names —
 * see the note on summary(). `all=1` is how those rows are reached to be
 * cleared, so the filter never traps a count the owner wants gone.
 *
 * POST /api/admin/usage/forget with { model } clears one row, for after the
 * weights are actually gone.
 */
export async function handleAdminUsage(req, res, pathname, url) {
  if (req.method === 'GET' && pathname === '/api/admin/usage') {
    const installed = await llm.catalog().catch(() => null);
    return sendJSON(
      res,
      200,
      usageStats.summary({
        installed: installed ?? [],
        onlyInstalled: url?.searchParams.get('all') !== '1',
      })
    );
  }
  if (req.method === 'POST' && pathname === '/api/admin/usage/forget') {
    const body = await readBody(req, 4 * 1024).catch(() => ({}));
    const name = String(body.model ?? '').trim();
    if (!name) {
      return sendJSON(res, 400, { error: 'no_model', message: 'Which model?' });
    }
    return usageStats.forget(name)
      ? sendJSON(res, 200, { forgotten: name })
      : sendJSON(res, 404, { error: 'not_found', message: `No counter for ${name}` });
  }
  return sendJSON(res, 404, { error: 'not_found', message: `No route for ${pathname}` });
}

/** /api/admin/users — owner only, enforced by the caller. */
export async function handleAdminUsers(req, res, pathname) {
  if (req.method === 'GET' && pathname === '/api/admin/users') {
    return sendJSON(res, 200, {
      owner: auth.ownerName,
      users: auth.listAccounts().map((a) => auth.publicAccount(a)),
    });
  }

  // /api/admin/users/{username}/{action}
  const m = pathname.match(/^\/api\/admin\/users\/([^/]+)\/([a-z]+)$/);
  if (req.method === 'POST' && m) {
    const name = decodeURIComponent(m[1]);
    // Destructive, and separated from decide() for that reason: this deletes
    // the account directory, which is also where that person's saved prompt
    // library lives. The UI says so before calling it.
    if (m[2] === 'remove') {
      return sendJSON(res, 200, auth.removeAccount(name));
    }
    // The generated password is in this response and nowhere else — it is
    // never stored, and there is no second chance to read it.
    if (m[2] === 'reset') {
      return sendJSON(res, 200, await auth.resetPassword(name, whoIs(req)));
    }
    // Body: { grant, on }. Handing out permissions is never itself delegable
    // — /api/admin/users is absent from ADMIN_GRANTS, so reaching this line
    // means the caller is the owner.
    if (m[2] === 'grant') {
      const body = await readBody(req, 4 * 1024).catch(() => ({}));
      const grant = String(body.grant ?? '').trim();
      const on = body.on !== false;
      const user = auth.setGrant(name, grant, on, whoIs(req));
      console.log(`[auth] ${on ? 'granted' : 'revoked'} ${grant} for ${name} by ${whoIs(req)}`);
      return sendJSON(res, 200, { user });
    }
    return sendJSON(res, 200, { user: auth.decide(name, m[2], whoIs(req)) });
  }

  return sendJSON(res, 404, { error: 'not_found', message: `No route for ${pathname}` });
}
