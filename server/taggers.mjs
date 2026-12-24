// Image taggers. WD v3 / v1.4 ONNX on the CPU.
//
// The preprocessing here is not invented — it mirrors the ComfyUI wd14-tagger
// node that these exact weights are already used with on this machine
// (custom_nodes/comfyui-wd14-tagger/wd14tagger.py). Getting any step of it
// wrong produces confident nonsense rather than an error, so the steps are
// spelled out and commented rather than compressed. They live in
// tagger-worker.mjs, on a thread of their own; this file is what the server asks.
//
// A missing model file degrades: the store loads, reports the tagger as
// unavailable, and the app starts. Same contract as the tag database.

import { existsSync } from 'node:fs';
import path from 'node:path';
import { Worker } from 'node:worker_threads';
import { mergeReads } from './tagmerge.mjs';

const DEFAULT_GENERAL = 0.35;
const DEFAULT_CHARACTER = 0.85;

// What an H3 reference upload may be, beyond stills. Kept narrow on purpose:
// ffmpeg reads far more than this, but every type here is one a browser will
// also preview in a <video> or <audio> element, so the row shows the thing
// the person actually attached rather than a broken placeholder.
//
// Not used by Tab 3, which analyses stills and is untouched.
const DEFAULT_VIDEO_TYPES = ['video/mp4', 'video/webm', 'video/quicktime'];
const DEFAULT_AUDIO_TYPES = ['audio/mpeg', 'audio/wav', 'audio/ogg', 'audio/mp4', 'audio/flac'];

export function createTaggerStore(config, { rootDir = process.cwd() } = {}) {
  const defs = config?.taggers ?? {};
  const uploads = config?.uploads ?? {};
  const defaultKey = config?.default_tagger ?? Object.keys(defs)[0] ?? null;
  // Reference images are read by every tagger in this list rather than one.
  // Absent or empty means the old behaviour: the default, alone.
  const referenceKeys = (config?.reference_taggers ?? []).filter((k) => defs[k]);
  const referenceThreshold = config?.reference_threshold ?? null;

  const state = new Map();   // key -> { def, ok, detail, modelPath, labelPath, loaded }

  for (const [key, def] of Object.entries(defs)) {
    const modelPath = def.model ? path.resolve(rootDir, def.model) : null;
    const labelPath = def.labels ? path.resolve(rootDir, def.labels) : null;
    const missing = [];
    if (!modelPath || !existsSync(modelPath)) missing.push(def.model ?? '(no model path)');
    if (!labelPath || !existsSync(labelPath)) missing.push(def.labels ?? '(no labels path)');

    if (missing.length) {
      // Degrade, do not throw. A tagger whose weights are not on this box must
      // not stop the server from starting.
      console.warn(`[taggers] ${key}: unavailable — missing ${missing.join(', ')}`);
      state.set(key, { def, ok: false, detail: `missing: ${missing.join(', ')}` });
      continue;
    }
    state.set(key, { def, ok: true, detail: null, modelPath, labelPath, loaded: false });
  }

  function get(key) {
    const k = key ?? defaultKey;
    if (!k) return { ok: false, detail: 'no taggers configured' };
    return state.get(k) ?? { ok: false, detail: `unknown tagger "${k}"` };
  }

  // The reading itself happens in a worker thread (tagger-worker.mjs). On the
  // server's own thread, loading the weights and decoding a picture held up
  // every other request for 5-20 seconds: pages, streams, everybody's.
  // One worker, one picture at a time: onnxruntime saturates the cores for a
  // single inference, and it keeps one copy of the weights.
  let worker = null;
  let jobId = 0;
  const jobs = new Map();   // id -> { resolve, reject }

  function startWorker() {
    const w = new Worker(new URL('./tagger-worker.mjs', import.meta.url));
    worker = w;
    // Never the reason a script or a restart does not end.
    w.unref();
    w.on('message', ({ id, result, error, loaded }) => {
      const entry = state.get(loaded);
      if (entry) entry.loaded = true;
      const job = jobs.get(id);
      jobs.delete(id);
      if (!jobs.size) w.unref();
      if (error) job?.reject(Object.assign(new Error(error.message), error.code ? { code: error.code } : {}));
      else job?.resolve(result);
    });
    // It died: whoever was waiting hears why, and the next picture starts another.
    const gone = (err) => {
      if (worker !== w) return;
      worker = null;
      for (const entry of state.values()) entry.loaded = false;
      const waiting = [...jobs.values()];
      jobs.clear();
      for (const job of waiting) job.reject(new Error(`the tagger stopped: ${err.message}`));
    };
    w.on('error', gone);
    w.on('exit', (code) => gone(new Error(`exit code ${code}`)));
    return w;
  }

  /**
   * Tag one image.
   * @param buffer raw image bytes
   * @returns { ratings, general, character } each [{ tag, confidence }]
   */
  async function analyze(buffer, { tagger, generalThreshold, characterThreshold, contentType } = {}) {
    const entry = get(tagger);
    if (!entry.ok) {
      const err = new Error(entry.detail ?? 'tagger unavailable');
      err.code = 'tagger_unavailable';
      throw err;
    }
    const { def, modelPath, labelPath } = entry;
    const key = tagger ?? defaultKey;
    const w = worker ?? startWorker();
    const id = ++jobId;
    return new Promise((resolve, reject) => {
      jobs.set(id, { resolve, reject });
      w.ref();
      w.postMessage({
        id,
        key,
        modelPath,
        labelPath,
        model: def.name,
        bytes: buffer,
        contentType,
        general: generalThreshold ?? def.general_threshold ?? DEFAULT_GENERAL,
        character: characterThreshold ?? def.character_threshold ?? DEFAULT_CHARACTER,
      });
    });
  }

  /**
   * Tag one image with every tagger in `reference_taggers`, merged.
   *
   * Why more than one, and why at a lower floor than Tab 3 uses, is argued in
   * config/taggers.yaml. The short version: a reference image is filtered by
   * role before the model sees any of it, so a tag outside the role's classes
   * costs nothing and only tags INSIDE the role can hurt. That makes recall
   * nearly free here in a way it never is on Tab 3.
   *
   * Merged on the tag, keeping the highest confidence any tagger gave it, and
   * recording which ones saw it. The `found_by` list is not decoration: when
   * three models disagree, which of them saw a thing is the only evidence
   * available for whether it is really there.
   *
   * Falls back to a single `analyze` when the list is empty or has one entry,
   * so a box that has not configured this behaves exactly as before.
   */
  async function analyzeForReference(buffer, { contentType, generalThreshold, characterThreshold } = {}) {
    const keys = referenceKeys.length ? referenceKeys : [defaultKey];
    const gThresh = generalThreshold ?? referenceThreshold ?? undefined;

    if (keys.length === 1) {
      return analyze(buffer, { tagger: keys[0], contentType, generalThreshold: gThresh, characterThreshold });
    }

    const character = new Map();
    const used = [];
    const failed = [];
    let ratings = [];
    const started = Date.now();
    const reads = [];

    // Serial, and measured rather than assumed. Parallel was timed on the P40
    // (28 cores) on 7 Sep 2026 and is not faster: 4140/4198/4165ms against
    // 4258/4173/4005ms serial for the same pair. onnxruntime already
    // saturates the cores for one inference, so running two at once splits
    // the same threads. Serial also keeps the failure handling simple.
    for (const key of keys) {
      try {
        const r = await analyze(buffer, { tagger: key, contentType, generalThreshold: gThresh, characterThreshold });
        reads.push({ key, name: r.model, general: r.general });
        for (const t of r.character) {
          const held = character.get(t.tag);
          if (!held) character.set(t.tag, { ...t, found_by: [key] });
          else {
            held.found_by.push(key);
            if (t.confidence > held.confidence) held.confidence = t.confidence;
          }
        }
        // The first tagger's ratings win. They are a ranked list rather than a
        // threshold, one of them is always the answer, and averaging three
        // models' opinions of "is this explicit" is not a question this app
        // needs a better answer to.
        if (!ratings.length) ratings = r.ratings;
        used.push({ key, name: r.model, general: r.general.length, took_ms: r.took_ms });
      } catch (err) {
        // One tagger missing must not cost the others. On a fresh box only
        // the project-relative animetimm weights are guaranteed present.
        failed.push({ key, message: err.message });
      }
    }

    if (!used.length) {
      const err = new Error(failed[0]?.message ?? 'no tagger available');
      err.code = 'tagger_unavailable';
      throw err;
    }

    // The first entry in reference_taggers is the PRIMARY: trusted, and never
    // overruled by a second opinion. See server/tagmerge.mjs for why that is
    // not a union and not an intersection.
    const rank = (m) => [...m.values()].sort((a, b) => b.confidence - a.confidence);
    return {
      tagger: used.map((u) => u.key).join('+'),
      model: used.map((u) => u.name).join(' + '),
      ratings,
      general: mergeReads(reads),
      character: rank(character),
      thresholds: { general: gThresh ?? null, character: characterThreshold ?? null },
      taggers: used,
      ...(failed.length ? { tagger_errors: failed } : {}),
      took_ms: Date.now() - started,
    };
  }

  function list() {
    return Object.entries(defs).map(([key, def]) => {
      const s = state.get(key);
      return {
        key,
        name: def.name ?? key,
        device: def.device ?? 'cpu',
        available: Boolean(s?.ok),
        loaded: Boolean(s?.loaded),
        detail: s?.detail ?? null,
        default: key === defaultKey,
        // Each tagger's own tuned cut-offs, so Tab 3's boxes start there. They
        // were hard-coded to WD's 0.35 / 0.85 until 22 Sep 2026, which sent
        // 0.85 to animetimm - tuned at 0.51 - and hid every character it was
        // 51-85% sure of.
        general_threshold: def.general_threshold ?? null,
        character_threshold: def.character_threshold ?? null,
      };
    });
  }

  function info() {
    const all = list();
    return {
      default: defaultKey,
      available: all.filter((t) => t.available).length,
      total: all.length,
      taggers: all,
      limits: {
        max_image_mb: uploads.max_image_mb ?? 20,
        allowed_image_types: uploads.allowed_image_types ?? ['image/png', 'image/jpeg', 'image/webp'],
        // H3 references only. Tab 3 analyses stills and is unchanged — these
        // are listed here because /api/taggers is already the one place the
        // frontend asks what it may upload, and a second limits endpoint
        // would be a second thing to keep in step.
        max_video_mb: uploads.max_video_mb ?? 512,
        allowed_video_types: uploads.allowed_video_types ?? DEFAULT_VIDEO_TYPES,
        max_audio_mb: uploads.max_audio_mb ?? 64,
        allowed_audio_types: uploads.allowed_audio_types ?? DEFAULT_AUDIO_TYPES,
      },
    };
  }

  /** Server-side upload validation. The spec requires the limit be named in
   *  the rejection, not just "too large". */
  function validateUpload({ bytes, contentType }) {
    const maxMb = uploads.max_image_mb ?? 20;
    const allowed = uploads.allowed_image_types ?? ['image/png', 'image/jpeg', 'image/webp'];
    if (contentType && !allowed.includes(String(contentType).split(';')[0].trim().toLowerCase())) {
      return { ok: false, code: 'unsupported_type', message: `${contentType} is not accepted. Allowed: ${allowed.join(', ')}.` };
    }
    if (bytes > maxMb * 1024 * 1024) {
      return { ok: false, code: 'image_too_large', message: `Image is ${(bytes / 1048576).toFixed(1)} MB. The limit is ${maxMb} MB.` };
    }
    if (!bytes) return { ok: false, code: 'empty_image', message: 'No image data was received.' };
    return { ok: true };
  }

  return { analyze, analyzeForReference, list, info, validateUpload, keys: () => Object.keys(defs) };
}
