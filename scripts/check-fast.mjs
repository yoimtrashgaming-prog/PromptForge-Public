// The same suites as check.mjs, run in parallel.
//
//   node scripts/check-fast.mjs
//
// The list is read out of check.mjs, so there is one list to keep. Suites that
// ask for the same preferred port run one after another: freePort() closes the
// port before the suite's server opens it, so two asking at once can collide.
// Each server suite already has its own data dir.
import fs from 'node:fs';
import path from 'node:path';
import { spawn } from 'node:child_process';
import { fileURLToPath } from 'node:url';

const ROOT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..');
const LANES = 10;

const src = fs.readFileSync(path.join(ROOT, 'scripts/check.mjs'), 'utf8');
const from = src.indexOf('const SUITES = ');
const to = src.indexOf('\n];', from);
if (from < 0 || to < 0) throw new Error('could not find the SUITES list in check.mjs');
const suites = new Function(`return ${src.slice(from + 'const SUITES = '.length, to + 2)}`)();

const portsOf = ([, file]) =>
  [...fs.readFileSync(path.join(ROOT, 'scripts', file), 'utf8').matchAll(/freePort\((\d+)/g)].map((m) => m[1]);

// Merge suites that share any port into one group.
const groups = [];
for (const suite of suites) {
  const group = { suites: [suite], ports: new Set(portsOf(suite)) };
  for (let i = groups.length - 1; i >= 0; i--) {
    if ([...groups[i].ports].some((p) => group.ports.has(p))) {
      group.suites.unshift(...groups[i].suites);
      groups[i].ports.forEach((p) => group.ports.add(p));
      groups.splice(i, 1);
    }
  }
  groups.push(group);
}
groups.sort((a, b) => (b.ports.size > 0) - (a.ports.size > 0));

const run = ([name, file, , args]) =>
  new Promise((resolve) => {
    const t0 = Date.now();
    let output = '';
    const child = spawn(process.execPath, [path.join(ROOT, 'scripts', file), ...(args ?? [])], { cwd: ROOT });
    child.stdout.on('data', (d) => { output += d; });
    child.stderr.on('data', (d) => { output += d; });
    child.on('close', (code) => resolve({ name, code, output, ms: Date.now() - t0 }));
  });

const started = Date.now();
const results = [];
await Promise.all(Array.from({ length: LANES }, async () => {
  while (groups.length) {
    for (const suite of groups.shift().suites) results.push(await run(suite));
  }
}));

const failed = results.filter((r) => r.code !== 0);
for (const r of failed) {
  const lines = r.output.split('\n').filter((l) => l.trim());
  const interesting = lines.filter((l) => /FAIL|Error|error:/.test(l));
  console.log(`\n── ${r.name} (exit ${r.code}) ──`);
  for (const l of (interesting.length ? interesting : lines.slice(-15)).slice(0, 15)) console.log(`  ${l}`);
}
const slowest = [...results].sort((a, b) => b.ms - a.ms)[0];
console.log(`${results.length - failed.length} of ${suites.length} suites passed in ${((Date.now() - started) / 1000).toFixed(1)}s (slowest: ${slowest.name}, ${(slowest.ms / 1000).toFixed(1)}s)`);
process.exit(failed.length || results.length !== suites.length ? 1 : 0);
