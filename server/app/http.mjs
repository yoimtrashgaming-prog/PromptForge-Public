// Reading requests and sending answers, streams and files.
import { createReadStream, existsSync, readFileSync, statSync } from 'node:fs';
import path from 'node:path';
import { gzipSync } from 'node:zlib';
import { config, ROOT } from './context.mjs';

// ───────────────────────────── http helpers ─────────────────────────────

// The only file /api/docs/h3-director will serve. A constant rather than
// anything derived from a request, which is what makes that route incapable
// of traversal in the first place.
export const DIRECTOR_DOC = path.join(ROOT, 'docs', 'minimax_h3_director.md');

export const MIME = {
  '.html': 'text/html; charset=utf-8',
  '.css': 'text/css; charset=utf-8',
  '.js': 'text/javascript; charset=utf-8',
  '.mjs': 'text/javascript; charset=utf-8',
  '.json': 'application/json; charset=utf-8',
  '.svg': 'image/svg+xml',
  '.png': 'image/png',
  '.jpg': 'image/jpeg',
  '.jpeg': 'image/jpeg',
  '.webp': 'image/webp',
  '.ico': 'image/x-icon',
  '.woff2': 'font/woff2',
};

export function sendJSON(res, status, body) {
  const payload = JSON.stringify(body, null, 2);
  res.writeHead(status, {
    'content-type': 'application/json; charset=utf-8',
    'content-length': Buffer.byteLength(payload),
    'cache-control': 'no-store',
  });
  res.end(payload);
}

export async function readBody(req, limitBytes = 2 * 1024 * 1024) {
  const chunks = [];
  let size = 0;
  for await (const chunk of req) {
    size += chunk.length;
    if (size > limitBytes) {
      const err = new Error(`Request body exceeds ${Math.round(limitBytes / 1024)}KB.`);
      err.statusCode = 413;
      throw err;
    }
    chunks.push(chunk);
  }
  if (!chunks.length) return {};
  try {
    return JSON.parse(Buffer.concat(chunks).toString('utf8'));
  } catch {
    const err = new Error('Request body is not valid JSON.');
    err.statusCode = 400;
    throw err;
  }
}

/** Open an SSE stream using the one event shape shared by every streaming endpoint. */
export function openSSE(req, res) {
  res.writeHead(200, {
    'content-type': 'text/event-stream; charset=utf-8',
    'cache-control': 'no-cache, no-transform',
    connection: 'keep-alive',
    'x-accel-buffering': 'no',
  });
  res.flushHeaders?.();

  let closed = false;
  // res rather than req, for the reason the abort wirings give: on a client
  // disconnect only `res` emits 'close'. This flag guards the keep-alive
  // write below, so with req it stayed false forever and the interval went on
  // writing to a dead socket every 15 seconds.
  res.on('close', () => {
    closed = true;
  });
  // A write that lands after the socket died is reported as an 'error' event,
  // and an 'error' nobody listens for is thrown — which the process cannot
  // survive. The stream is over either way; treat it as closed.
  res.on('error', () => {
    closed = true;
  });

  // Comment frame every 15s so intermediaries do not reap an idle stream
  // while a request sits in the queue.
  const keepAlive = setInterval(() => {
    if (!closed) res.write(': keep-alive\n\n');
  }, 15000);

  return {
    get closed() {
      return closed;
    },
    send(event, data) {
      if (closed) return;
      res.write(`event: ${event}\ndata: ${JSON.stringify(data)}\n\n`);
    },
    end() {
      clearInterval(keepAlive);
      // Set here, not left to the 'close' event: that arrives later, and a
      // send() in between would write after end.
      if (!closed) {
        closed = true;
        res.end();
      }
    },
  };
}

// Text files go out gzipped: the page is close to a megabyte of script, and a
// phone on the tailnet waits for all of it. Kept in memory until the file on
// disk changes, so an edit is still live on the next reload.
const GZIP_TYPES = new Set(['.html', '.css', '.js', '.mjs', '.json', '.svg']);
const gzipped = new Map();

export function serveStatic(req, res, urlPath) {
  const webRoot = path.join(ROOT, config.paths?.web ?? 'web');
  const rel = urlPath === '/' ? 'index.html' : decodeURIComponent(urlPath).replace(/^\/+/, '');
  const target = path.resolve(webRoot, rel);

  // Never serve outside web/.
  //
  // The trailing separator is the whole point. `decodeURIComponent` above
  // turns `%2e%2e%2f` into `../` *after* `new URL()` has normalised the
  // pathname, so a percent-encoded traversal does reach `path.resolve` and
  // does escape webRoot. A bare `startsWith(webRoot)` then waves through any
  // sibling whose name merely begins with "web" — `web-secret/keys.txt`
  // resolves outside web/ and passes a prefix test against `.../web`.
  //
  // No such sibling exists today, which is the only reason this was never a
  // hole. That is luck, not a guard: static files are deliberately ungated so
  // the login page can render, making this the one unauthenticated file read
  // in the app. Comparing against webRoot + separator makes containment a
  // property of the path rather than of what happens to sit next to it.
  const root = path.resolve(webRoot);
  if (target !== root && !target.startsWith(root + path.sep)) {
    return sendJSON(res, 403, { error: 'forbidden' });
  }
  if (!existsSync(target) || !statSync(target).isFile()) {
    return sendJSON(res, 404, { error: 'not_found', path: urlPath });
  }

  // no-cache means "ask every time", and the tag is what lets the answer be
  // "you already have it" instead of the whole file again.
  const info = statSync(target);
  const etag = `W/"${info.size.toString(36)}-${Math.floor(info.mtimeMs).toString(36)}"`;
  const ext = path.extname(target).toLowerCase();
  const headers = {
    'content-type': MIME[ext] ?? 'application/octet-stream',
    'cache-control': 'no-cache',
    etag,
  };
  if (GZIP_TYPES.has(ext)) headers.vary = 'accept-encoding';
  if (req.headers['if-none-match'] === etag) {
    res.writeHead(304, headers);
    return res.end();
  }
  if (GZIP_TYPES.has(ext) && /\bgzip\b/.test(req.headers['accept-encoding'] ?? '')) {
    let entry = gzipped.get(target);
    if (entry?.etag !== etag) {
      try {
        entry = { etag, body: gzipSync(readFileSync(target)) };
      } catch {
        return sendJSON(res, 404, { error: 'not_found', path: urlPath });
      }
      gzipped.set(target, entry);
    }
    res.writeHead(200, { ...headers, 'content-encoding': 'gzip', 'content-length': entry.body.length });
    return res.end(entry.body);
  }
  res.writeHead(200, headers);
  // A file removed between the stat above and this read (a deploy mid-request)
  // makes the stream emit 'error', and an unheard one is thrown. End the
  // response instead; the headers are already out, so there is nothing else
  // to say.
  createReadStream(target)
    .on('error', () => res.destroy())
    .pipe(res);
}

/**
 * Body ceiling for the two routes that generate a prompt.
 *
 * readBody's 2MB default was the right size for a control payload and is the
 * wrong one now that the reference pictures ride along in it. Six downscaled
 * JPEGs base64 to roughly 2MB together, so this is headroom rather than a
 * target — the browser resizes before sending and the real cap on how many
 * pictures travel is max_image_references.
 */
export const GENERATE_BODY_LIMIT = 16 * 1024 * 1024;

/**
 * Raw bytes, for uploads. readBody JSON-parses and caps at 2MB, which is the
 * right shape for control payloads and the wrong one for a 20MB PNG.
 */
export async function readRawBody(req, limitBytes) {
  const chunks = [];
  let size = 0;
  for await (const chunk of req) {
    size += chunk.length;
    if (size > limitBytes) {
      const err = new Error('too large');
      err.statusCode = 413;
      throw err;
    }
    chunks.push(chunk);
  }
  return Buffer.concat(chunks);
}
