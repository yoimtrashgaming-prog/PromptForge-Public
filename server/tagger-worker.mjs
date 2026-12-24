// The taggers' own thread: load the weights, decode the picture, read it.
// Started by server/taggers.mjs, which explains why it is not done there.
import { readFileSync } from 'node:fs';
import { parentPort } from 'node:worker_threads';
import { transcodeImage } from './media.mjs';

// danbooru category ids as they appear in the label CSV
const CAT_GENERAL = '0';
const CAT_CHARACTER = '4';

/**
 * Parse a WD label CSV into ordered tags plus the row where each category
 * starts. Order matters: the model's output vector is positional, so index N
 * of the output is row N of this file. Ratings come first, then general, then
 * character.
 */
function loadLabels(file) {
  const text = readFileSync(file, 'utf8');
  const lines = text.split(/\r?\n/).filter((l) => l.trim());
  const tags = [];
  const categories = [];
  let generalIndex = null;
  let characterIndex = null;

  for (let i = 1; i < lines.length; i++) {
    // name can contain escaped commas in theory; these files do not, but split
    // with a limit so a stray comma in a tag name cannot shift the category.
    const cols = lines[i].split(',');
    if (cols.length < 3) continue;
    const name = cols[1];
    const category = cols[2];
    const idx = tags.length;
    if (generalIndex === null && category === CAT_GENERAL) generalIndex = idx;
    else if (characterIndex === null && category === CAT_CHARACTER) characterIndex = idx;
    tags.push(name);
    categories.push(category);
  }

  return { tags, categories, generalIndex, characterIndex };
}

/** Extension for the formats ffmpeg has to be told about by name. It sniffs
 *  most containers, but giving it the real extension removes the guess. */
const IMAGE_EXT = {
  'image/webp': '.webp',
  'image/png': '.png',
  'image/jpeg': '.jpg',
  'image/gif': '.gif',
  'image/bmp': '.bmp',
  'image/tiff': '.tif',
  'image/avif': '.avif',
};

/**
 * Preprocess, falling back to ffmpeg for anything jimp cannot decode.
 *
 * jimp ships bmp, gif, jpeg, png and tiff — **no webp** — while
 * `config/taggers.yaml` has advertised `image/webp` since Tab 3 was built. So
 * a webp reached the decoder and died there, which is most of what anyone
 * grabs off Civitai or out of a browser.
 *
 * The retry is driven by the decoder FAILING rather than by a list of formats
 * kept in this file. A list here would be a second copy of jimp's capabilities
 * that goes stale the next time it gains or loses a codec; the exception is
 * always current. It also picks up avif and anything else added to the
 * allowlist later with no further edit.
 *
 * One conversion, never two: if the re-encoded PNG also fails to decode, the
 * original error is what surfaces, because that is the one that describes the
 * file the person actually chose.
 */
async function decode(Jimp, buffer, size, contentType) {
  try {
    return await preprocess(Jimp, buffer, size);
  } catch (err) {
    const converted = await transcodeImage(buffer, {
      suffix: IMAGE_EXT[String(contentType ?? '').toLowerCase()] ?? '',
    });
    if (!converted.ok) {
      // ffmpeg missing is a different problem from a corrupt file, and the
      // person can act on it. A decoder message about mime types is not
      // something anyone can act on, so the ffmpeg one wins where it applies.
      const e = new Error(converted.code === 'no_ffmpeg' ? converted.message : err.message);
      e.code = converted.code === 'no_ffmpeg' ? 'no_ffmpeg' : 'decode_failed';
      throw e;
    }
    return await preprocess(Jimp, converted.bytes, size);
  }
}

/**
 * Letterbox onto a white square, then to size×size. Matches the node:
 * scale by size/max(w,h), LANCZOS, paste centred on white. The white matters —
 * these weights were trained with white padding and grey shifts the ratings.
 */
async function preprocess(Jimp, buffer, size) {
  const img = await Jimp.read(buffer);
  const w = img.bitmap.width;
  const h = img.bitmap.height;

  const ratio = size / Math.max(w, h);
  const newW = Math.max(1, Math.floor(w * ratio));
  const newH = Math.max(1, Math.floor(h * ratio));
  img.resize({ w: newW, h: newH });

  const square = new Jimp({ width: size, height: size, color: 0xffffffff });
  square.composite(img, Math.floor((size - newW) / 2), Math.floor((size - newH) / 2));

  // NHWC float32, BGR, values left in 0-255. The node does not normalise, and
  // normalising here would quietly halve every confidence.
  const { data } = square.bitmap;                     // RGBA, 4 bytes per px
  const out = new Float32Array(size * size * 3);
  for (let p = 0, o = 0; p < data.length; p += 4, o += 3) {
    out[o] = data[p + 2];       // B
    out[o + 1] = data[p + 1];   // G
    out[o + 2] = data[p];       // R
  }
  return out;
}

const loaded = new Map();   // tagger key -> { session, labels }
let ort = null;
let Jimp = null;

/** Loaded on first use: 1.2 GB and ~2.5 s, for a tab nobody may open. */
async function load({ key, modelPath, labelPath }) {
  ort ??= (await import('onnxruntime-node')).default;
  Jimp ??= (await import('jimp')).Jimp;
  if (!loaded.has(key)) {
    loaded.set(key, {
      labels: loadLabels(labelPath),
      session: await ort.InferenceSession.create(modelPath),
    });
  }
  return loaded.get(key);
}

async function read(job) {
  const { session, labels } = await load(job);
  const inputName = session.inputNames[0];
  const size = Number(session.inputMetadata?.[0]?.shape?.[1] ?? 448);

  const started = Date.now();
  // Bytes cross to this thread as a plain Uint8Array.
  const pixels = await decode(Jimp, Buffer.from(job.bytes), size, job.contentType);
  const tensor = new ort.Tensor('float32', pixels, [1, size, size, 3]);
  const out = await session.run({ [inputName]: tensor });
  const probs = out[session.outputNames[0]].data;

  const { tags, generalIndex, characterIndex } = labels;
  const gStart = generalIndex ?? 0;
  const cStart = characterIndex ?? probs.length;

  const pick = (from, to, threshold) => {
    const hits = [];
    for (let i = from; i < to && i < probs.length; i++) {
      if (probs[i] > threshold) hits.push({ tag: tags[i], confidence: Number(probs[i].toFixed(4)) });
    }
    return hits.sort((a, b) => b.confidence - a.confidence);
  };

  // Ratings are the handful of rows before general and are reported as a
  // ranked list rather than thresholded — one of them is always the answer.
  const ratings = [];
  for (let i = 0; i < gStart && i < probs.length; i++) {
    ratings.push({ tag: tags[i], confidence: Number(probs[i].toFixed(4)) });
  }
  ratings.sort((a, b) => b.confidence - a.confidence);

  return {
    tagger: job.key,
    model: job.model,
    ratings,
    general: pick(gStart, cStart, job.general),
    character: pick(cStart, probs.length, job.character),
    thresholds: { general: job.general, character: job.character },
    took_ms: Date.now() - started,
  };
}

// One at a time, in the order they came.
let turn = Promise.resolve();
parentPort.on('message', (job) => {
  turn = turn.then(async () => {
    try {
      const result = await read(job);
      parentPort.postMessage({ id: job.id, result, loaded: job.key });
    } catch (err) {
      parentPort.postMessage({ id: job.id, error: { message: err.message, code: err.code } });
    }
  });
});
