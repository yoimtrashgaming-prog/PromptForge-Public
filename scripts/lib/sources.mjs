// The files that make up the page script and the server, for the tests that
// read source rather than run it. Add nothing by hand: a file in one of these
// folders is part of the scan, so moving code cannot move it out of a check.
import { existsSync, readFileSync, readdirSync } from 'node:fs';
import path from 'node:path';

const walk = (root, dir, ext) => (existsSync(path.join(root, dir))
  ? readdirSync(path.join(root, dir), { withFileTypes: true }).flatMap((e) => (e.isDirectory()
    ? walk(root, `${dir}/${e.name}`, ext)
    : e.name.endsWith(ext) ? [`${dir}/${e.name}`] : []))
  : []).sort();

/** web/app.js and everything it was split into. */
export const appFiles = (root) => ['web/app.js', ...walk(root, 'web/app', '.js')];
/** server.mjs and everything it was split into. */
export const serverFiles = (root) => ['server.mjs', ...walk(root, 'server/app', '.mjs')];

const joined = (root, files) => files.map((f) => readFileSync(path.join(root, f), 'utf8')).join('\n');
export const appSource = (root) => joined(root, appFiles(root));
export const serverSource = (root) => joined(root, serverFiles(root));
