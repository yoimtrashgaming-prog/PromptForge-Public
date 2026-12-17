// Owner uploads of model files into ComfyUI's models folders (1 Dec 2026).
//
// The owner drags a .safetensors file from his own PC onto the Render models
// panel and it lands in the folder ComfyUI reads, without a copy by hand. It
// is his alone: the route sits under /api/admin/render, which is absent from
// ADMIN_GRANTS, so the admin gate refuses everyone else. Nothing here reaches
// outside the box.
//
// The browser sends the file in chunks, each a PUT at a byte offset. The
// bytes go to a hidden `.name.part` beside the finished file (ComfyUI's
// listing skips dot-files, so a half file never shows in a dropdown), and a
// `.name.part.json` says which file it is: size and the PC's modified time.
// A chunk that fails changes nothing on disk, because a chunk is written only
// once all of it has arrived, so a broken upload carries on from the last
// whole chunk. When the last one lands the file's own header is checked
// against its size, and only then is it renamed into place.
//
// Only .safetensors: a .ckpt or .pt is a pickle, which runs code when loaded.

import { existsSync, readdirSync, readFileSync, statSync, statfsSync, openSync, readSync, closeSync, renameSync, rmSync, writeFileSync } from 'node:fs';
import { appendFile } from 'node:fs/promises';
import path from 'node:path';

/** The folders a file can go to: what the Render models panel works with. */
export const UPLOAD_FOLDERS = ['checkpoints', 'diffusion_models', 'loras', 'vae', 'text_encoders'];
/** Largest chunk the server accepts. The browser sends 32 MB. */
export const CHUNK_MAX = 64 * 1024 * 1024;
/** Space left on the drive after a file lands, so a full disk never stops ComfyUI or the LLMs. */
const SPARE_BYTES = 5 * 1024 ** 3;
/** A safetensors header is JSON; real ones are well under this. */
const HEADER_MAX = 100 * 1024 * 1024;
const NAME = /^[A-Za-z0-9][A-Za-z0-9 ._()+,\-[\]]{0,200}\.safetensors$/;

const fail = (status, code, message, extra = {}) => Object.assign(new Error(message), { statusCode: status, code, extra });

/**
 * Read a safetensors header from the start of a file's bytes. Returns
 * { length, header } with header null when the bytes stop before its end,
 * or throws when the bytes are not a safetensors file.
 */
export function readHeader(buf) {
  if (buf.length < 9) throw fail(400, 'not_safetensors', 'That is not a .safetensors file: it is too short.');
  const n = buf.readBigUInt64LE(0);
  if (n < 2n || n > BigInt(HEADER_MAX) || buf[8] !== 0x7b) {
    throw fail(400, 'not_safetensors', 'That is not a .safetensors file: its first bytes are not a safetensors header.');
  }
  const length = Number(n);
  if (buf.length < 8 + length) return { length, header: null };
  let header;
  try {
    header = JSON.parse(buf.subarray(8, 8 + length).toString('utf8'));
  } catch {
    throw fail(400, 'not_safetensors', 'That is not a .safetensors file: its header is not readable.');
  }
  if (!header || typeof header !== 'object' || Array.isArray(header)) {
    throw fail(400, 'not_safetensors', 'That is not a .safetensors file: its header is not readable.');
  }
  return { length, header };
}

/** Where the tensors say the file should end, from a parsed header. */
function expectedSize(length, header) {
  let end = 0;
  for (const [k, v] of Object.entries(header)) {
    if (k === '__metadata__') continue;
    const e = Array.isArray(v?.data_offsets) ? Number(v.data_offsets[1]) : NaN;
    if (!Number.isFinite(e)) throw fail(400, 'not_safetensors', 'The file’s header has a tensor with no position in it.');
    if (e > end) end = e;
  }
  return 8 + length + end;
}

// One chunk at a time per file: two tabs uploading the same file would
// interleave their bytes. Module-wide, since the server makes a new
// uploader whenever its ComfyUI settings are reloaded.
const busy = new Set();

export function createModelUpload(comfyDir) {
  const root = comfyDir ? path.join(comfyDir, 'models') : null;

  const folderDir = (folder) => {
    if (!root) throw fail(404, 'no_folder', 'This server does not know where ComfyUI keeps its models.');
    if (!UPLOAD_FOLDERS.includes(folder)) throw fail(400, 'bad_folder', `"${folder}" is not one of ${UPLOAD_FOLDERS.join(', ')}.`);
    return path.join(root, folder);
  };
  const checkName = (name) => {
    if (typeof name !== 'string' || !NAME.test(name) || name.includes('..')) {
      if (typeof name === 'string' && /\.(ckpt|pt|pth|bin|pkl)$/i.test(name)) {
        throw fail(400, 'pickle', 'Only .safetensors files: .ckpt, .pt and .bin files can run code when they load.');
      }
      throw fail(400, 'bad_name', 'The file name must end in .safetensors and use only letters, numbers, spaces and . _ - ( ) [ ] + ,');
    }
    return name;
  };
  const partOf = (folder, name) => path.join(folderDir(folder), `.${name}.part`);
  const sizeOr0 = (p) => {
    try {
      return statSync(p).size;
    } catch {
      return 0;
    }
  };
  const freeBytes = (dir) => {
    const s = statfsSync(dir);
    return Number(s.bavail) * Number(s.bsize);
  };

  /** Uploads that stopped part way, for the panel to offer Resume or Delete. */
  function list() {
    if (!root) return [];
    const out = [];
    for (const folder of UPLOAD_FOLDERS) {
      let names = [];
      try {
        names = readdirSync(path.join(root, folder));
      } catch {
        continue;
      }
      for (const n of names) {
        const m = /^\.(.+)\.part$/.exec(n);
        if (!m) continue;
        const part = path.join(root, folder, n);
        let meta = {};
        try {
          meta = JSON.parse(readFileSync(`${part}.json`, 'utf8'));
        } catch {}
        out.push({ folder, name: m[1], size: sizeOr0(part), total: meta.total ?? null, modified: meta.modified ?? null });
      }
    }
    return out;
  }

  function freeGb() {
    if (!root) return null;
    try {
      return Math.floor(freeBytes(root) / 1e9);
    } catch {
      return null;
    }
  }

  /**
   * One chunk. q: { folder, name, offset, total, modified } from the URL.
   * Returns { size, done }.
   */
  async function receive(req, q) {
    const dir = folderDir(q.folder);
    const name = checkName(q.name);
    const offset = Number(q.offset);
    const total = Number(q.total);
    const modified = Number(q.modified) || 0;
    if (!Number.isSafeInteger(total) || total < 9) throw fail(400, 'bad_request', 'The file size is missing.');
    if (!Number.isSafeInteger(offset) || offset < 0 || offset >= total) throw fail(400, 'bad_request', 'The chunk position is out of range.');
    const final = path.join(dir, name);
    if (existsSync(final)) throw fail(409, 'exists', `${q.folder}/${name} is already on the server. Delete or rename it there first.`);
    const part = partOf(q.folder, name);
    const metaPath = `${part}.json`;
    if (busy.has(part)) throw fail(409, 'busy', 'That file is already uploading in another tab.');
    busy.add(part);
    try {
      const have = sizeOr0(part);
      if (have > 0) {
        // A part left from before must be this same file, or appending
        // would splice two files together.
        let meta = {};
        try {
          meta = JSON.parse(readFileSync(metaPath, 'utf8'));
        } catch {}
        if (meta.total !== total || (meta.modified && modified && meta.modified !== modified)) {
          throw fail(409, 'different_file', `A different ${name} was part uploaded here. Delete that one to start this one.`, { size: have });
        }
      }
      if (have !== offset) throw fail(409, 'offset', `The server has ${have} bytes of this file, so it carries on from there.`, { size: have });

      if (offset === 0 && freeBytes(dir) < total + SPARE_BYTES) {
        throw fail(507, 'no_space', `Not enough room: the file is ${(total / 1e9).toFixed(1)} GB and the models drive has ${(freeBytes(dir) / 1e9).toFixed(1)} GB free (5 GB is kept spare).`);
      }

      // The whole chunk is read before a byte is written, so a dropped
      // connection leaves the part exactly as it was.
      const chunks = [];
      let len = 0;
      for await (const c of req) {
        len += c.length;
        if (len > CHUNK_MAX) throw fail(413, 'too_big', `A chunk can be at most ${CHUNK_MAX / 1024 / 1024} MB.`);
        if (offset + len > total) throw fail(413, 'too_big', 'That chunk runs past the end of the file.');
        chunks.push(c);
      }
      if (!len) throw fail(400, 'bad_request', 'The chunk was empty.');
      // A connection cut part way can end the stream quietly; then the
      // chunk is short of what the browser said it was sending.
      const said = Number(req.headers['content-length']);
      if (!req.complete || !Number.isFinite(said) || said !== len) {
        throw fail(400, 'cut_off', 'The chunk was cut off part way. Nothing from it was kept.');
      }
      const buf = Buffer.concat(chunks, len);
      if (offset === 0) {
        readHeader(buf);
        writeFileSync(metaPath, JSON.stringify({ total, modified }));
      }
      await appendFile(part, buf);
      const size = offset + len;
      if (size < total) return { size, done: false };

      // Last chunk: the header must account for every byte, which also
      // catches a file cut short on the PC side.
      const head = Buffer.alloc(Math.min(total, 8 + HEADER_MAX));
      const fd = openSync(part, 'r');
      let got;
      try {
        got = readSync(fd, head, 0, head.length, 0);
      } finally {
        closeSync(fd);
      }
      const { length, header } = readHeader(head.subarray(0, got));
      if (!header) throw fail(400, 'not_safetensors', 'The file’s header is cut short.');
      const want = expectedSize(length, header);
      if (want !== total) {
        rmSync(part, { force: true });
        rmSync(metaPath, { force: true });
        throw fail(400, 'broken', `The file is ${total} bytes but its header says ${want}: it is damaged or incomplete on your PC. Nothing was kept.`);
      }
      if (existsSync(final)) throw fail(409, 'exists', `${q.folder}/${name} appeared on the server meanwhile. The upload is kept as a part.`);
      renameSync(part, final);
      rmSync(metaPath, { force: true });
      console.log(`[render] owner uploaded ${q.folder}/${name} (${(total / 1e9).toFixed(2)} GB)`);
      return { size, done: true };
    } finally {
      busy.delete(part);
    }
  }

  /** Throw away a part. */
  function cancel(folder, name) {
    const part = partOf(folder, checkName(name));
    if (busy.has(part)) throw fail(409, 'busy', 'That file is uploading right now: stop it first.');
    rmSync(part, { force: true });
    rmSync(`${part}.json`, { force: true });
  }

  return { list, freeGb, receive, cancel };
}
