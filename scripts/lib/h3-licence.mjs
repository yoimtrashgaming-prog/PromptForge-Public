// Keep MiniMax-licensed guide text out of anything this project redistributes.
//
// MiniMax's H3 prompt-writing guides (and its h3-prompt-writing skill) are
// MiniMax H3 "Documentation" under the MiniMax H3 Community License: copies
// carry territorial limits and licence-copy/NOTICE duties. They are fetched
// locally on the owner's agreement (server/h3guides.mjs) and never
// redistributed, but a bundle exported on a machine that has them used to
// embed them (scripts/export-h3-forge.mjs). This module names those files and
// checks text against one-way fingerprints of the guides: truncated SHA-256 of
// lower-cased [a-z0-9_]+ 12-word windows (scripts/fixtures, no guide text; the
// same scheme as the DaSiWa node pack's tools/h3_vendor_fingerprints.py).

import { createHash } from 'node:crypto';
import { readFileSync } from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';

const FIXTURE = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..', 'fixtures', 'h3-vendor-fingerprints.json');

/** Reference files that are MiniMax's own documents (or verbatim slices of them). */
export function isLicensedReference(rel) {
  return (
    rel.startsWith('prompts/video/h3/skill/') ||
    /^prompts\/video\/h3\/references\/h3-[a-z0-9-]+\.(md|txt)$/.test(rel)
  );
}

export function loadFingerprints(file = FIXTURE) {
  const data = JSON.parse(readFileSync(file, 'utf8'));
  return { window: data.window, hashes: new Set(data.hashes) };
}

/** How many fingerprinted guide windows a text contains. */
export function vendorHits(text, { window, hashes } = loadFingerprints()) {
  const tokens = text.toLowerCase().match(/[a-z0-9_]+/g) ?? [];
  let hits = 0;
  for (let i = 0; i + window <= tokens.length; i += 1) {
    const h = createHash('sha256').update(tokens.slice(i, i + window).join(' ')).digest('hex').slice(0, 16);
    if (hashes.has(h)) hits += 1;
  }
  return hits;
}
