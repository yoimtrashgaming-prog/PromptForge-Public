#!/usr/bin/env node
// Checks the generated web/music-library.json read by web/song-style.js.
// Usage: node scripts/check-music-library.mjs [path]

import { readFileSync } from 'node:fs';
import { fileURLToPath } from 'node:url';

const path = process.argv[2]
  ? process.argv[2]
  : fileURLToPath(new URL('../web/music-library.json', import.meta.url));

let lib;
try {
  lib = JSON.parse(readFileSync(path, 'utf8'));
} catch (err) {
  console.error(`music-library: cannot read ${path}: ${err.message}`);
  process.exit(1);
}

const problems = [];
const isNonEmptyString = (v) => typeof v === 'string' && v.trim() !== '';
const words = (t) => String(t).split(/\s+/).filter(Boolean).length;

const styles = Array.isArray(lib?.styles) ? lib.styles : [];
const instruments = Array.isArray(lib?.instruments) ? lib.instruments : [];
const families = Array.isArray(lib?.families) ? lib.families : [];
for (const key of ['styles', 'instruments', 'families']) {
  if (!Array.isArray(lib?.[key])) problems.push(`${key}: missing or not an array`);
}

// (f) instruments: id, term, label, group are non-empty strings.
const instrumentIds = new Set();
instruments.forEach((inst, i) => {
  const where = `instruments[${i}]${inst?.id ? ` (${inst.id})` : ''}`;
  if (!inst || typeof inst !== 'object') { problems.push(`${where}: not an object`); return; }
  for (const key of ['id', 'term', 'label', 'group']) {
    if (!isNonEmptyString(inst[key])) problems.push(`${where}: ${key} missing or not a non-empty string`);
  }
  if (typeof inst.id === 'string') instrumentIds.add(inst.id);
});

// (g) term lists: genders/deliveries/backings/textures/effects non-empty arrays;
// deliveries/backings/textures/effects entries have non-empty label and term;
// moods is a non-empty array of strings.
for (const key of ['genders', 'deliveries', 'backings', 'textures', 'effects']) {
  const list = lib?.[key];
  if (!Array.isArray(list) || list.length === 0) {
    problems.push(`${key}: missing, not an array, or empty`);
    continue;
  }
  if (key === 'genders') continue;
  list.forEach((entry, i) => {
    for (const field of ['label', 'term']) {
      if (!entry || typeof entry !== 'object' || !isNonEmptyString(entry[field])) {
        problems.push(`${key}[${i}]: ${field} missing or not a non-empty string`);
      }
    }
  });
}
if (!Array.isArray(lib?.moods) || lib.moods.length === 0) {
  problems.push('moods: missing, not an array, or empty');
} else {
  lib.moods.forEach((m, i) => {
    if (typeof m !== 'string') problems.push(`moods[${i}]: not a string`);
  });
}

const familyIds = new Set(families.filter((f) => f && typeof f.id === 'string').map((f) => f.id));

// (a)–(e) styles.
const seenStyleIds = new Set();
styles.forEach((s, i) => {
  const where = `styles[${i}]${s?.id ? ` (${s.id})` : ''}`;
  if (!s || typeof s !== 'object') { problems.push(`${where}: not an object`); return; }
  for (const key of ['id', 'family', 'name', 'genre', 'delivery', 'noun']) {
    if (!isNonEmptyString(s[key])) problems.push(`${where}: ${key} missing or not a non-empty string`);
  }
  if (typeof s.backing !== 'string') problems.push(`${where}: backing missing or not a string`);
  if (!Array.isArray(s.sound) || s.sound.length < 1 || s.sound.length > 4 || !s.sound.every(isNonEmptyString)) {
    problems.push(`${where}: sound must be an array of 1-4 non-empty strings`);
  }
  if (s.default !== 'vocal' && s.default !== 'instrumental') {
    problems.push(`${where}: default must be "vocal" or "instrumental"`);
  }
  if (!Array.isArray(s.instruments) || s.instruments.length < 1 || !s.instruments.every((x) => typeof x === 'string')) {
    problems.push(`${where}: instruments must be an array of 1+ strings`);
  }
  if (typeof s.id === 'string') { // (d)
    if (seenStyleIds.has(s.id)) problems.push(`${where}: duplicate id "${s.id}"`);
    seenStyleIds.add(s.id);
  }
  if (typeof s.family === 'string' && !familyIds.has(s.family)) { // (b)
    problems.push(`${where}: family "${s.family}" not in families`);
  }
  if (Array.isArray(s.instruments)) { // (c)
    for (const id of s.instruments) {
      if (typeof id === 'string' && !instrumentIds.has(id)) {
        problems.push(`${where}: instrument "${id}" not in instruments`);
      }
    }
  }
  const term = (name, value) => { // (e) no prose: <= 6 words, no . ; :
    if (typeof value !== 'string') return;
    if (words(value) > 6) problems.push(`${where}: ${name} "${value}" is ${words(value)} words`);
    if (/[.;:]/.test(value)) problems.push(`${where}: ${name} "${value}" contains . ; :`);
  };
  term('genre', s.genre);
  term('delivery', s.delivery);
  term('backing', s.backing);
  if (Array.isArray(s.sound)) s.sound.forEach((t, j) => term(`sound[${j}]`, t));
});

// (c) family palettes reference instruments.
families.forEach((f, i) => {
  const where = `families[${i}]${f?.id ? ` (${f.id})` : ''}`;
  if (!f || typeof f !== 'object') { problems.push(`${where}: not an object`); return; }
  if (f.palette !== undefined && !Array.isArray(f.palette)) {
    problems.push(`${where}: palette is not an array`);
    return;
  }
  for (const id of f.palette ?? []) {
    if (typeof id !== 'string' || !instrumentIds.has(id)) {
      problems.push(`${where}: palette instrument "${id}" not in instruments`);
    }
  }
});

for (const p of problems) console.log(p);
console.log(`music-library: ${styles.length} styles, ${instruments.length} instruments, ${problems.length} problems`);
process.exit(problems.length > 0 ? 1 : 0);
