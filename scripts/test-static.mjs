/**
 * The page files: compressed, never stale, and never outside web/.
 * And the short model names, which are for reading and never for sending.
 *
 * Run: node scripts/test-static.mjs
 */
import http from 'node:http';
import { mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { spawn } from 'node:child_process';
import { gunzipSync } from 'node:zlib';
import { tmpdir } from 'node:os';
import path from 'node:path';
import { freePort } from './lib/freeport.mjs';
import { readableModel } from '../web/app/core.js';

let fail = 0;
let total = 0;
const ok = (cond, name, detail = '') => { total += 1; if (!cond) fail += 1; console.log(`  ${cond ? 'PASS' : 'FAIL'}  ${name}${cond ? '' : ` ${detail}`}`); };

const PORT = await freePort(8161);
const data = mkdtempSync(path.join(tmpdir(), 'pf-static-'));
const probe = path.join('web', `static-test-${process.pid}.js`);
// http rather than fetch: fetch unpacks gzip by itself and hides the headers.
const get = (url, headers = {}) => new Promise((done, bad) => {
  http.get({ host: '127.0.0.1', port: PORT, path: url, headers }, (r) => {
    const parts = [];
    r.on('data', (d) => parts.push(d)).on('end', () => done({ status: r.statusCode, headers: r.headers, body: Buffer.concat(parts) }));
  }).on('error', bad);
});
const app = spawn(process.execPath, ['server.mjs'], { stdio: 'ignore', env: { ...process.env, PROMPTFORGE_LLM_BACKEND: 'mock', PROMPTFORGE_AUTH: 'off', PROMPTFORGE_BIND: '127.0.0.1', PROMPTFORGE_PORT: String(PORT), PROMPTFORGE_DATA_DIR: data } });
try {
  for (let i = 0; i < 75; i += 1) { try { if ((await get('/health')).status === 200) break; } catch { /* not up yet */ } await new Promise((r) => setTimeout(r, 200)); }
  const disk = readFileSync('web/app/chat.js');
  const zip = await get('/app/chat.js', { 'accept-encoding': 'gzip, br' });
  ok(zip.headers['content-encoding'] === 'gzip' && gunzipSync(zip.body).equals(disk), 'a script is sent gzipped and unpacks to the file on disk');
  ok(zip.body.length < disk.length / 2, 'and is less than half the size', `${zip.body.length} of ${disk.length}`);
  ok(Number(zip.headers['content-length']) === zip.body.length, 'with the right length');
  const plain = await get('/app/chat.js');
  ok(!plain.headers['content-encoding'] && plain.body.equals(disk), 'a browser that does not ask for gzip gets the plain file');
  ok(/accept-encoding/.test(plain.headers.vary) && /no-cache/.test(plain.headers['cache-control']), 'both say so to a cache, and both are asked for every time');
  const again = await get('/app/chat.js', { 'if-none-match': zip.headers.etag, 'accept-encoding': 'gzip' });
  ok(again.status === 304 && again.body.length === 0, 'a file the browser already has is not sent again');
  writeFileSync(probe, 'export const a = 1;\n');
  const one = await get(`/${path.basename(probe)}`, { 'accept-encoding': 'gzip' });
  writeFileSync(probe, 'export const a = 22;\n');
  const two = await get(`/${path.basename(probe)}`, { 'accept-encoding': 'gzip', 'if-none-match': one.headers.etag });
  ok(two.status === 200 && /22/.test(gunzipSync(two.body)), 'an edited file is live on the next request');
  ok((await get('/%2e%2e%2fserver.mjs', { 'accept-encoding': 'gzip' })).status !== 200, 'nothing outside web/ is served');
} finally {
  app.kill();
  rmSync(probe, { force: true });
  rmSync(data, { recursive: true, force: true });
}

for (const [id, want] of [
  ['hf.co/HauhauCS/Qwen3.8-27B-Uncensored-Aggressive:IQ4_XS', 'Qwen3.8 27B Uncensored Aggressive · IQ4_XS'],
  ['hf.co/HauhauCS/Qwen3.5-9B-Uncensored-HauhauCS-Aggressive:Q8_0', 'Qwen3.5 9B Uncensored Aggressive · Q8_0'],
  ['hf.co/Qwen/Qwen3-VL-8B-Instruct-GGUF:F16', 'Qwen3 VL 8B Instruct · F16'],
  ['My-Own-Model-8B:v1-Q8_0', 'My-Own-Model-8B:v1-Q8_0'],
  ['qwen3:8b', 'qwen3:8b'],
  [undefined, ''],
]) ok(readableModel(id) === want, `reads as "${want}"`, readableModel(id));

console.log(fail ? `\n${fail} of ${total} FAILED` : `\nALL PASSED (${total})`);
process.exit(fail ? 1 : 0);
