// What survives a model switch and a page reload (23 Dec 2026).
//
// Each model keeps its own last prompt, with its undo steps, story and
// picture, and gets it back when you return to it. A result is stored under
// the model that wrote it, so one model never shows under another name.
//
// A reload brings back the model, the brief, the settings and those prompts.
// sessionStorage, like the session history: it dies with the tab and is never
// sent anywhere. Reference pictures are files, which cannot be stored there.
import { ME } from './account.js';
import { builderState, setBuilderState } from './builder.js';
import {
  $, currentModel, history, lastResult, REGISTRY, setHistory, setLastResult, setStory, story,
} from './core.js';
import { dropEditWork } from './edit-store.js';
import { showResult, updateActionButtons } from './generate.js';
import { bringRendersBack, lastRender, setLastRender, showRenderResult } from './render.js';

const KEY = 'promptforge:work';
const UNDO_KEPT = 10;
const kept = new Map();          // model key -> { result, history, story, render }
export const lastOfType = {};    // 'image' -> the model last used there

// The prompt being written now: whose it is, and the element it streams into.
let running = null;
export function setRunning(value) { running = value; }
/** Is a prompt for this model being written, or revised, right now? */
export const isWriting = (key = currentModel?.key) => Boolean(running) && running.key === key;
/** The model a prompt is being written for, or null. */
export const writingFor = () => running?.key ?? null;
/** ...and is it a new one, so the prompt it replaces is off the screen? */
export const isReplacing = () => isWriting() && !running.revising;

/** Put away what is on screen, under the model it belongs to. */
export function keepWork(key) {
  if (lastResult?.segments?.length && lastResult.model === key) {
    kept.set(key, { result: lastResult, history, story, render: lastRender });
  } else kept.delete(key);
}

/** Put this model back the way it was left. Call after clearOutput. */
export function bringBack(key) {
  const k = kept.get(key);
  if (k) {
    setHistory(k.history ?? []);
    setStory(k.story ?? null);
    setLastResult(k.result);
  }
  // Still being written: show it arriving rather than the one before it.
  if (isWriting(key) && !running.revising) $('#output-mount').replaceChildren(running.el);
  else if (k) {
    showResult(k.result);
    if (k.render?.url) {
      setLastRender(k.render);
      showRenderResult(k.render);
    }
  }
  if (isWriting(key) && running.revising) $('#output-mount').append(running.el);
  bringRendersBack();
  updateActionButtons();
}

/** A picture that finished while another model was on screen, if its prompt is still that model's. */
export function pictureAway(key, result, render) {
  const k = kept.get(key);
  if (k?.result !== result) return false;
  k.render = render;
  saveSoon();
  return true;
}

/** A prompt that finished while another model was on screen. */
export function finishAway(key, result, { story: tale = null, at = 0, undo = true } = {}) {
  const k = kept.get(key);
  if (tale) {
    tale.parts[at] = result;
    tale.at = at;
  }
  const steps = undo ? [...(k?.history ?? []), ...(k?.result ? [k.result] : [])] : [];
  kept.set(key, { result, history: steps, story: tale, render: null });
  saveSoon();
}

let live = false;
let timer = null;
const who = () => ME?.user?.username ?? '';

function save() {
  clearTimeout(timer);
  timer = null;
  if (!live || !currentModel) return;
  // The sign-in ran out: saved with no name, it would come back to nobody.
  // What was saved before that stays, for the same person.
  if (ME?.auth_enabled && !ME.authenticated) return;
  keepWork(currentModel.key);
  try {
    sessionStorage.setItem(KEY, JSON.stringify({
      user: who(),
      model: currentModel.key,
      lastOfType,
      builder: builderState(),
      kept: [...kept].map(([key, k]) => [key, { ...k, history: (k.history ?? []).slice(-UNDO_KEPT) }]),
    }));
  } catch { /* full, or storage is off: a reload starts clean, as it used to */ }
}

export function saveSoon() {
  if (live && !timer) timer = setTimeout(save, 400);
}

/** Read what the last page left. Returns the model to open on, or null. */
export function loadWork() {
  let saved;
  try { saved = JSON.parse(sessionStorage.getItem(KEY) ?? 'null'); } catch { return null; }
  // Somebody else signed in on this tab: not theirs to see.
  if (!saved || saved.user !== who()) return null;
  const known = (key) => REGISTRY.models.find((m) => m.key === key);
  for (const [key, k] of saved.kept ?? []) if (known(key) && k?.result?.segments?.length) kept.set(key, k);
  for (const [type, key] of Object.entries(saved.lastOfType ?? {})) if (known(key)?.type === type) lastOfType[type] = key;
  setBuilderState(saved.builder);
  return known(saved.model) ?? null;
}

export function startKeeping() {
  live = true;
  for (const ev of ['input', 'change', 'click']) $('#builder-mount').addEventListener(ev, saveSoon);
  window.addEventListener('pagehide', save);
}

/**
 * Signing out takes it all away. The Layout Studio's project is the person's
 * own saved file: it goes only when somebody else signs in. Resolves once the
 * Edit tab's pictures are gone too.
 */
export function forgetWork({ newPerson = false } = {}) {
  live = false;
  clearTimeout(timer);
  const pictures = dropEditWork();
  try { sessionStorage.removeItem(KEY); } catch { /* nothing to do */ }
  // The Layout Studio saves its own project in this browser, and again as its
  // page closes: the page goes first, or the next person opens on it.
  document.querySelector('#layout-frame iframe')?.remove();
  if (!newPerson) return pictures;
  try {
    for (const k of Object.keys(localStorage)) if (k.includes('-layout-project')) localStorage.removeItem(k);
  } catch { /* nothing to do */ }
  return pictures;
}
