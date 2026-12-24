// The real app against a stand-in LLM that answers awkwardly.
//
//   node scripts/test-whole-app.mjs
//
// No model and no network: a stub that speaks Ollama's shape says exactly what
// each case needs, and what is checked is what a person would see. Written for
// the bug hunt of 24 Dec 2026; every case here failed before it.

import http from 'node:http';
import net from 'node:net';
import { spawn } from 'node:child_process';
import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { freePort } from './lib/freeport.mjs';
import { parseCookies } from '../server/auth.mjs';
import { createBenchRunner } from '../server/benchrun.mjs';
import { createQueue } from '../server/queue.mjs';
import * as compact from '../server/chat-compact.mjs';
import * as keyframes from '../server/keyframes.mjs';
import { createStorage } from '../server/storage.mjs';

const ROOT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..');
const LLM = await freePort(11486);
const PORT = await freePort(8086);
const DATA = mkdtempSync(path.join(tmpdir(), 'pf-whole-'));
const BASE = `http://127.0.0.1:${PORT}`;

let passed = 0;
const failures = [];
const check = (what, ok, detail) => {
  if (ok) passed += 1;
  else failures.push(`${what}${detail ? ` — ${detail}` : ''}`);
};
const wait = (ms) => new Promise((r) => setTimeout(r, ms));

// ── parts that need no app ───────────────────────────────────
{
  let got;
  try { got = parseCookies('other=100%; pf_session=abc'); } catch (err) { got = { error: err.message }; }
  check('another tool\'s cookie with a bare % does not lock anyone out', got.pf_session === 'abc', JSON.stringify(got));

  check('a refusal to read a picture is not a reading of it',
    keyframes.declined?.("I'm sorry, but I can't help with that image.") === true && keyframes.declined?.('A woman turns to the window, unable to look away.') === false);

  for (const no of ['I apologize, but I cannot assist with that.', "I'm really sorry, but I can't.", 'thinking</think>I cannot do this']) check(`"${no}" is a refusal`, keyframes.declined?.(no) === true);
  check('...and a short reading that starts the same way is not', keyframes.declined?.("I'm unable to make out the face, but a woman in a red coat walks through snow.") === false);

  // The benchmark frees its model while it still holds its place.
  const order = [];
  const queue = createQueue({ concurrency: 1, name: 'bench' });
  let bench;
  const llm = {
    backend: 'stub',
    unloadAll: async () => { order.push(queue.stats().jobs.find((j) => j.state === 'running')?.user ?? 'nobody'); },
    async *stream() {
      yield { type: 'token', text: 'x' };
      yield { type: 'usage', usage: {} };
      if (order.stop) bench.cancel();
    },
  };
  const make = () => createBenchRunner({
    llm, queue, sysmon: { read: async () => ({}) }, benchDir: path.join(DATA, 'bench'), owner: () => 'bench',
    speedOf: () => ({ prompt_tokens: 10, completion_tokens: 10, prompt_seconds: 1, decode_seconds: 1 }),
  });
  bench = make();
  bench.start(['a']);
  const next = queue.enqueue({ user: 'friendo' });
  await next.started;
  await wait(30);
  check('a benchmark never unloads the model under the next person', order.length > 1 && order.every((u) => u === 'bench'), order.join());
  next.release();
  order.stop = true;
  bench = make();
  bench.start(['a']);
  for (let i = 0; i < 50 && bench.status().state === 'running'; i += 1) await wait(10);
  check('...and one cancelled after its cold run saves no speed', !bench.status().results?.some((r) => r.decode_tps), JSON.stringify(bench.status().results));

  const chat = {
    compacted: { upto: 0, summary: 's', from_title: 'old', carried: ['### anima\n\nThe brief: a fox\n\nold fox', '### krea2\n\nThe brief: a barn\n\nred barn'] },
    messages: [{ role: 'user', content: 'hi' }, { role: 'assistant', content: 'new fox', tool: { name: 'write_prompt', model: 'anima', brief: 'a fox' } }],
  };
  const all = compact.allCarriedPrompts?.(chat) ?? [];
  check('a chat continued twice still has the first chat\'s prompts', all.some((p) => p.includes('red barn')) && all.some((p) => p.includes('new fox')) && !all.some((p) => p.includes('old fox')), all.join('|'));
  check('...and an old prompt is not shown beside its newer version', !compact.summaryBlock(chat).includes('old fox'));

  const store = createStorage(ROOT, { paths: { data: path.join(DATA, 'store'), users: path.join(DATA, 'store') } });
  const block = store.saveSystemPrompt('friendo', { title: 'Mine', models: ['anima', 'krea2'], body: 'x' });
  store.setSystemPromptFlags(block.id, { defaultFor: 'anima', isDefault: true });
  store.saveSystemPrompt('friendo', { id: block.id, title: 'Mine', models: ['krea2'], body: 'x' });
  check('a prompt no longer written for a model stops being its default', !store.defaultSystemPrompt('anima'));
}

// ── the app ──────────────────────────────────────────────────
const stub = { text: '', calls: [], hold: null };
const llm = http.createServer(async (req, res) => {
  let raw = '';
  for await (const c of req) raw += c;
  const send = (o) => { res.writeHead(200, { 'content-type': 'application/json' }); res.end(JSON.stringify(o)); };
  if (req.url.startsWith('/v1/models')) return send({ data: [{ id: 'stub:8b' }] });
  if (req.url.startsWith('/api/tags')) return send({ models: [{ name: 'stub:8b', size: 5e9 }] });
  if (req.url.startsWith('/api/ps')) return send({ models: [{ name: 'stub:8b', size: 5e9, size_vram: 5e9 }] });
  if (req.url.startsWith('/api/show')) return send({ capabilities: ['completion', 'vision'] });
  if (!req.url.startsWith('/api/chat')) return send({});
  stub.calls.push(JSON.parse(raw));
  if (stub.hold) await stub.hold;
  res.writeHead(200, { 'content-type': 'application/x-ndjson' });
  res.write(JSON.stringify({ message: { content: stub.text }, done: false }) + '\n');
  res.end(JSON.stringify({ message: { content: '' }, done: true, done_reason: 'stop' }) + '\n');
});
await new Promise((r) => llm.listen(LLM, '127.0.0.1', r));
const app = spawn(process.execPath, ['server.mjs'], {
  cwd: ROOT,
  env: {
    ...process.env, PROMPTFORGE_PORT: String(PORT), PROMPTFORGE_BIND: '127.0.0.1', PROMPTFORGE_AUTH: 'off', PROMPTFORGE_SEARCH: 'off',
    PROMPTFORGE_LLM_BACKEND: 'ollama', PROMPTFORGE_LLM_BASE_URL: `http://127.0.0.1:${LLM}/v1`, PROMPTFORGE_LLM_MODEL: 'stub:8b',
    PROMPTFORGE_DATA_DIR: DATA, PROMPTFORGE_USERS_DIR: path.join(DATA, 'users'),
  },
  stdio: ['ignore', 'pipe', 'pipe'],
});
let log = '';
app.stdout.on('data', (d) => { log += d; });
app.stderr.on('data', (d) => { log += d; });

const call = async (method, url, body) => {
  const r = await fetch(BASE + url, {
    method,
    headers: { 'x-promptforge-user': 'friendo', ...(body ? { 'content-type': 'application/json' } : {}) },
    body: body ? JSON.stringify(body) : undefined,
    signal: AbortSignal.timeout(20000),
  });
  const text = await r.text();
  const events = text.split('\n\n').map((f) => [/^event: (.*)$/m.exec(f)?.[1], /^data: (.*)$/m.exec(f)?.[1]])
    .filter(([e, d]) => e && d).map(([event, d]) => ({ event, data: JSON.parse(d) }));
  let json = null;
  try { json = JSON.parse(text); } catch { /* a stream */ }
  return { status: r.status, json, events, done: events.find((e) => e.event === 'done')?.data, error: events.find((e) => e.event === 'error')?.data };
};
const seg = (label, body) => ({ label, body });
const body = (r, label) => r.done?.segments?.find((s) => s.label === label)?.body;

try {
  for (let i = 0; i < 150; i += 1) {
    try { if ((await fetch(`${BASE}/api/models`)).ok) break; } catch { /* not up yet */ }
    await wait(100);
  }
  await call('POST', '/api/account', { preferences: { omit_segments: { illustrious: [] } } });

  // ── what a finished prompt looks like ─────────────────────
  stub.text = '===SEGMENT: Positive prompt===\n1girl, (soft lighting:1.2), (from above:1.1), <lora:my_style:0.8>, solo\n===SEGMENT: Negative prompt===\nworst quality\n===SEGMENT: Reasoning===\nBecause.';
  const gen = await call('POST', '/api/generate', { model: 'illustrious', brief: 'a girl on a roof', controls: {} });
  const pos = body(gen, 'Positive prompt') ?? '';
  check('weighted tags and a LoRA reach the finished prompt', ['(soft lighting:1.2)', '(from above:1.1)', '<lora:my_style:0.8>'].every((t) => pos.includes(t)), pos || JSON.stringify(gen.error));

  stub.text = '===SEGMENT: Positive prompt===\n1girl, (red hair, blue eyes)\n===SEGMENT: Negative prompt===\nlowres, (worst quality, low quality:1.4), blurry\n===SEGMENT: Reasoning===\nBecause.';
  const typed = await call('POST', '/api/generate', { model: 'illustrious', brief: 'a girl', controls: { positive: '(red hair, blue eyes)', negative: '(worst quality, low quality:1.4)' } });
  check('a group the person typed arrives once, whole', body(typed, 'Positive prompt') === '1girl, (red hair, blue eyes)' && body(typed, 'Negative prompt')?.split('low quality').length === 2,
    `${body(typed, 'Positive prompt')} / ${body(typed, 'Negative prompt')}`);

  // ── Refine ────────────────────────────────────────────────
  const draft = [seg('Positive prompt', '1girl, solo, red hair'), seg('Negative prompt', 'worst quality, my_own_word'), seg('Reasoning', 'Because.')];
  const refine = (extra = {}) => call('POST', '/api/revise', { model: 'illustrious', brief: 'a girl', instruction: 'make it rain', segments: draft, controls: { negative: 'my_own_word' }, ...extra });
  stub.text = '===SEGMENT: Positive prompt===\n1girl, solo, red hair, (rain:1.2), solo\n===SEGMENT: Negative prompt===\nworst quality';
  const r1 = await refine();
  check('Refine works when the commentary is left out', Boolean(r1.done), JSON.stringify(r1.error));
  check('...the person\'s own negative stays', /my_own_word/.test(body(r1, 'Negative prompt') ?? ''), body(r1, 'Negative prompt'));
  check('...the answer is cleaned like a first draft', body(r1, 'Positive prompt') === '1girl, solo, red hair, (rain:1.2)', body(r1, 'Positive prompt'));
  check('...the old commentary is kept', body(r1, 'Reasoning') === 'Because.');
  check('Refine shows the model its list of segments', JSON.stringify(stub.calls.at(-1)?.messages?.[0] ?? '').includes('===SEGMENT:'));

  // What was asked for wins over the boxes beside the prompt.
  stub.text = '===SEGMENT: Positive prompt===\n1girl, red dress, from below\n===SEGMENT: Negative prompt===\nN/A';
  const won = await refine({
    instruction: 'make the dress red and show her from below',
    segments: [seg('Positive prompt', '1girl, blue dress, from above, mytrigger'), seg('Negative prompt', 'worst quality, blurry'), seg('Reasoning', 'x')],
    controls: { positive: 'blue dress, mytrigger', camera_angle: 'from above' },
  });
  const p2 = body(won, "Positive prompt") ?? "";
  check('Refine does not put back what it was asked to change', !/blue dress|from above/.test(p2) && /red dress/.test(p2), p2);
  check('...a custom word the request does not mention still comes back', /mytrigger/.test(p2), p2);
  check('...N/A leaves the negative that was there', body(won, 'Negative prompt') === 'worst quality, blurry', body(won, 'Negative prompt'));

  stub.text = '===SEGMENT: Positive prompt===\n1girl, red dress, rain\n===SEGMENT: Negative prompt===\nworst quality';
  const next = body(await refine({ segments: [seg('Positive prompt', '1girl, red dress'), seg('Negative prompt', 'worst quality'), seg('Reasoning', 'x')], controls: { positive: 'blue dress, mytrigger' } }), 'Positive prompt') ?? '';
  check('...nor does the next Refine, about something else', !/blue dress/.test(next) && /mytrigger/.test(next), next);
  check('...and the model is not told of it', !/blue dress/.test(JSON.stringify(stub.calls.at(-1)?.messages ?? '')));

  // A second change must keep what the first one added.
  const added = [seg('Positive prompt', '1girl, mychar_v2, zed \\(my oc\\)'), seg('Negative prompt', 'lowres, blurry'), seg('Reasoning', 'x')];
  stub.text = '===SEGMENT: Positive prompt===\n1girl, mychar_v2, zed \\(my oc\\), night\n===SEGMENT: Negative prompt===\nlowres';
  const r3 = await refine({ instruction: 'make it night, and take blurry out of the negative', segments: added, controls: {} });
  check('words an earlier Refine added survive the next one', body(r3, 'Positive prompt') === '1girl, mychar_v2, zed \\(my oc\\), night', body(r3, 'Positive prompt'));
  check('a default taken out of the negative on request stays out', body(r3, 'Negative prompt') === 'lowres', body(r3, 'Negative prompt'));

  const models = (await call('GET', '/api/models')).json.models;
  const krea = models.find((m) => m.key === 'krea2');
  const style = Array.isArray(krea.styles) ? krea.styles[0]?.name ?? krea.styles[0] : Object.keys(krea.styles ?? {})[0];
  const enhanced = krea.segments[0];
  stub.text = `===SEGMENT: ${enhanced}===\nA girl.`;
  const r4 = await call('POST', '/api/revise', { model: 'krea2', brief: 'a girl', instruction: 'use the style I picked', segments: [seg(enhanced, 'A girl.')], controls: { style } });
  check('a style picked before Refine is pasted even when the text comes back unchanged', (body(r4, enhanced) ?? '').length > 10, `${style}: ${body(r4, enhanced)}`);

  for (const text of ['A girl.', 'A girl at night.']) {
    stub.text = `===SEGMENT: ${enhanced}===\n${text}`;
    const r = body(await call('POST', '/api/revise', { model: 'krea2', brief: 'a girl', instruction: 'x', segments: [seg(enhanced, 'A girl.')], controls: { style, positive: 'mytrigger' } }), enhanced) ?? '';
    const block = String(krea.styles?.[style] ?? '').slice(0, 25) || (body(r4, enhanced) ?? '').slice(8, 33);
    check(`style and trigger each arrive once ("${text}")`, r.split(block).length === 2 && r.split('mytrigger').length === 2, r);
  }

  await call('POST', '/api/account', { preferences: { omit_segments: { illustrious: ['Negative prompt', 'Reasoning'] } } });
  stub.text = '===SEGMENT: Positive prompt===\n1girl, rain\n===SEGMENT: Negative prompt===\nzzz';
  const r5 = await refine({ segments: [seg('Positive prompt', '1girl'), seg('Negative prompt', 'hat')], controls: { negative: 'hat' } });
  check('a switched-off negative stays the person\'s own', body(r5, 'Negative prompt') === 'hat', body(r5, 'Negative prompt'));
  await call('POST', '/api/account', { preferences: { omit_segments: { illustrious: [] } } });

  stub.text = "===SEGMENT: Refused===\nThis request can't be built into a prompt.";
  const r2 = await refine();
  check('a refusal in Refine is said, and nothing is replaced', r2.error?.code === 'refused' && !r2.done, JSON.stringify(r2.error ?? r2.done?.segments));

  const made = await call('POST', '/api/system-prompts', { title: 'Mine', models: ['illustrious'], body: 'MY OWN RULES. Answer as ===SEGMENT: Positive prompt===' });
  const id = made.json?.id ?? made.json?.block?.id ?? made.json?.system_prompt?.id;
  await call('POST', '/api/account', { preferences: { system_prompts: { illustrious: id } } });
  stub.text = '===SEGMENT: Positive prompt===\n1girl, solo, rain\n===SEGMENT: Negative prompt===\nworst quality';
  await refine();
  check('Refine follows the person\'s own system prompt', JSON.stringify(stub.calls.at(-1)?.messages).includes('MY OWN RULES'), String(id));
  await call('POST', '/api/account', { preferences: { system_prompts: { illustrious: 'base' } } });

  // ── the line: Refine takes a place, and the next is told ──
  let open;
  stub.hold = new Promise((r) => { open = r; });
  // Two, so the line is full whether the box runs one job at a time or two.
  const slow = Promise.all([refine(), refine()]);
  await wait(300);
  const second = call('POST', '/api/generate', { model: 'illustrious', brief: 'a cat', controls: {} });
  await wait(300);
  open();
  stub.hold = null;
  await slow;
  const told = (await second).events.filter((e) => e.event === 'queued').map((e) => e.data.position);
  check('someone waiting behind a Refine is told so', told.some((p) => p > 0), JSON.stringify(told));

  // ── tag search keeps a face a face ────────────────────────
  const face = await call('GET', `/api/tags/search?q=${encodeURIComponent('^_^')}`);
  if (face.json?.results?.length) check('tag search gives ^_^ and not ^ ^', face.json.results.some((t) => t.tag === '^_^'), JSON.stringify(face.json.results[0]));

  // ── one request line must not end the server ──────────────
  await new Promise((resolve) => {
    const s = net.connect(PORT, '127.0.0.1', () => s.write('GET // HTTP/1.1\r\nHost: x\r\nConnection: Upgrade\r\nUpgrade: websocket\r\n\r\n'));
    s.on('close', resolve);
    s.on('error', resolve);
    setTimeout(resolve, 1000).unref();
  });
  await wait(100);
  check('an odd upgrade request does not stop the server', app.exitCode === null, `exit ${app.exitCode}`);
} catch (err) {
  failures.push(`suite threw — ${err.message}\n${log.slice(-600)}`);
} finally {
  app.kill();
  llm.closeAllConnections?.();
  llm.close();
  rmSync(DATA, { recursive: true, force: true });
}

if (failures.length) {
  console.log(`\n${failures.length} FAILED:`);
  for (const f of failures) console.log(`  ${f}`);
  process.exit(1);
}
console.log(`ALL PASSED (${passed})`);
process.exit(0);
