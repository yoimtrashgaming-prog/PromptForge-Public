/**
 * Every name a file uses must exist: declared there, imported, or a known
 * global. A forgotten import is otherwise invisible until someone presses the
 * button that needs it, and a `catch` can hide it even then.
 *
 *   node scripts/check-names.mjs
 *
 * Three faults:
 *   - a name used that nothing declares
 *   - an import of something the other file does not export
 *   - an assignment to an imported name, which throws when it runs
 *
 * GLOBALS is short on purpose. `history`, `name`, `status`, `event` and the
 * like are real browser globals AND names this app uses for its own things, so
 * a missing import would silently pick up the browser's. Write window.history
 * when the browser's one is meant.
 */
import { readFileSync, readdirSync, existsSync } from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { withParser, analyze } from './lib/scope.mjs';

const ROOT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..');
const parse = withParser();
if (!parse) {
  console.log('  SKIP  this Node does not carry the parser the check needs');
  process.exit(0);
}

const words = (s) => s.trim().split(/\s+/);
const SHARED = words(`
  Array ArrayBuffer BigInt Boolean DataView Date Error Float32Array Float64Array Infinity Int16Array Int32Array
  Intl JSON Map Math NaN Number Object Promise Proxy RangeError Reflect RegExp Set String Symbol SyntaxError
  TypeError Uint8Array Uint8ClampedArray Uint16Array Uint32Array WeakMap WeakSet decodeURIComponent
  encodeURIComponent isNaN isFinite parseFloat parseInt undefined globalThis
  AbortController AbortSignal Blob DOMException Event File FormData Headers Request Response TextDecoder
  TextEncoder URL URLSearchParams WebSocket atob btoa clearInterval clearTimeout console crypto fetch
  performance queueMicrotask setInterval setTimeout structuredClone CompressionStream DecompressionStream TransformStream
`);
const BROWSER = words(`
  window document navigator location innerWidth innerHeight localStorage sessionStorage indexedDB BroadcastChannel alert confirm prompt
  requestAnimationFrame cancelAnimationFrame getComputedStyle matchMedia createImageBitmap
  Audio CSS ClipboardItem CustomEvent DOMParser DataTransfer Element EventSource FileReader HTMLElement HTMLVideoElement Image
  IntersectionObserver KeyboardEvent MutationObserver Node NodeFilter Option PointerEvent ResizeObserver MouseEvent
  XMLHttpRequest XMLSerializer OffscreenCanvas ImageData Path2D
`);
const NODE = words('process Buffer setImmediate clearImmediate');

const walk = (dir, ext) => (existsSync(path.join(ROOT, dir))
  ? readdirSync(path.join(ROOT, dir), { withFileTypes: true }).flatMap((e) => (e.isDirectory()
    ? walk(`${dir}/${e.name}`, ext)
    : e.name.endsWith(ext) ? [`${dir}/${e.name}`] : []))
  : []);

// layout-studio is a separate page built from classic scripts that share
// names through window, which is not what this reads.
const files = [
  ...walk('web', '.js').filter((f) => !f.startsWith('web/layout-studio/')),
  'server.mjs',
  ...walk('server', '.mjs'),
];

const modules = new Map();
for (const rel of files) modules.set(rel, analyze(parse(readFileSync(path.join(ROOT, rel), 'utf8'))));

/** The project file an import names, or null for a package or a node: module. */
const target = (rel, from) => {
  if (from.startsWith('/') && rel.startsWith('web/')) return `web${from}`;
  if (!from.startsWith('.')) return null;
  return path.posix.normalize(`${path.posix.dirname(rel)}/${from}`);
};
const exported = (rel, name, seen = new Set()) => {
  if (seen.has(rel)) return false;
  seen.add(rel);
  const m = modules.get(rel);
  return m.exports.has(name) || m.exportAll.some((f) => modules.has(target(rel, f)) && exported(target(rel, f), name, seen));
};

const faults = [];
for (const [rel, m] of modules) {
  const known = new Set([...SHARED, ...(rel.startsWith('web/') ? BROWSER : NODE)]);
  const imported = new Set(m.imports.map((i) => i.local));
  const seen = new Set();
  for (const r of m.refs) {
    const at = `${rel}:${r.node.loc.start.line}`;
    if (!r.top && !r.inTypeof && !known.has(r.name) && !seen.has(r.name)) {
      seen.add(r.name);
      faults.push(`${at}  ${r.name} is not declared or imported`);
    }
    if (r.top && r.write && imported.has(r.name)) faults.push(`${at}  ${r.name} is imported, so it cannot be assigned here`);
  }
  for (const i of m.imports) {
    const to = target(rel, i.from);
    if (!to) continue;
    const at = `${rel}:${i.node.loc.start.line}`;
    if (!modules.has(to)) faults.push(`${at}  imports ${i.from}, which does not exist`);
    else if (i.name !== '*' && !exported(to, i.name)) faults.push(`${at}  imports ${i.name} from ${to}, which does not export it`);
  }
}

for (const f of faults) console.log(`  FAIL  ${f}`);
if (faults.length) {
  console.log(`\n${faults.length} FAILED\n`);
  process.exit(1);
}
console.log(`ALL PASSED (${files.length} files)`);
