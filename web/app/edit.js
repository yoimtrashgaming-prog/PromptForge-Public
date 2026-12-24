// The Edit tab.
import { ME } from './account.js';
import { rebuildModelSelect, selectModel } from './builder.js';
import { blobToBase64, chatModelGroups } from './chat.js';
import {
  $, $$, currentModel, currentType, REGISTRY, setCurrentType, toast, readableModel,
} from './core.js';
import { loadEditWork, saveEditWork } from './edit-store.js';
import { flagTab } from './generate.js';
import { USER_HEADER } from './library.js';
import { sseFrames } from './render.js';
import { CAN_RENDER } from './status.js';

// ── Edit tab (4 Oct 2026) ─────────────────────────────────────
//
// A picture, a request, and the image editor (Qwen Image 2.1). Each result
// becomes the picture, so the next request edits it, and the strip under it
// steps back to any version. The versions are blobs in this browser only, and
// come back after a refresh (edit-store.js); the server keeps each result for
// keep_hours like a render. Marks drawn on the
// picture go out burned into it, and the writer is told they are there.

/** Longest edge a picture is sent at. The editor works at about a megapixel; this is headroom, not a target. */
const EDIT_EDGE = 2048;
let editOptions = null;
let editVersions = []; // [{ blob, url, prompt?, renderId? }], url an object URL
let editCurrent = -1;
let editRefs = []; // [{ blob, url }]
let editAbort = null;
let editImage = null; // the current version as a loaded <img>
let editMarking = false;
let editMarked = false;
let editModel = '';
let editModelSignature = '';

/** Shown or hidden by permission and by whether the server has editing set up. */
export async function loadEditOptions() {
  const tab = $('.main-tab[data-tab="edit"]');
  if (!tab) return;
  editOptions = null;
  if (CAN_RENDER) {
    try {
      const res = await fetch('/api/edit/options', { headers: USER_HEADER });
      if (res.ok) editOptions = await res.json();
    } catch {
      /* no tab */
    }
  }
  tab.hidden = !editOptions?.available;
  if (!editOptions?.available) return;
  $('#edit-badge').textContent = editOptions.label;
  $('#edit-note').textContent =
    `Each edit is kept on the server for ${editOptions.keep_hours} hours, visible only to you. Pin one to keep it.`;
  // Speed. Remembered per viewer; a preset the server no longer offers falls
  // back to its default.
  const sel = $('#edit-preset');
  const presets = editOptions.presets ?? [];
  sel.replaceChildren(...presets.map((p) => new Option(p.name, p.name)));
  let saved = null;
  try {
    saved = localStorage.getItem('pf-edit-preset');
  } catch {
    /* default */
  }
  sel.value = presets.some((p) => p.name === saved) ? saved : presets[0]?.name ?? '';
  sel.hidden = presets.length < 2;
  paintEditFiles();
  paintEditAbout();
  paintEdit();
  await restoreEdit();
}

const editUser = () => ME?.user?.username ?? '';
let editRestored = false; // nothing is saved before what was there is read
let editSaveTimer = null;

/** What the tab held before a refresh. Once per page, and never over a picture already picked. */
async function restoreEdit() {
  if (editRestored) return;
  editRestored = true;
  const work = await loadEditWork(editUser(), editOptions?.keep_hours);
  if (!work || editCurrent >= 0) return saveEditSoon();
  editRefs = [...work.refs.map((blob) => ({ blob, url: URL.createObjectURL(blob) })), ...editRefs];
  if (!$('#edit-instruction').value) $('#edit-instruction').value = work.instruction ?? '';
  $('#edit-as-written').checked = Boolean(work.asWritten);
  if (!work.versions.length) return paintEdit();
  editVersions = work.versions.map((v) => ({ ...v, url: URL.createObjectURL(v.blob) }));
  await showEditVersion(Math.min(Math.max(0, work.current), editVersions.length - 1));
}

function saveEditSoon() {
  if (!editRestored || editSaveTimer) return;
  editSaveTimer = setTimeout(() => {
    editSaveTimer = null;
    // Signed out meanwhile: it would be saved for nobody.
    if (ME?.auth_enabled && !ME.authenticated) return;
    saveEditWork(editUser(), {
      versions: editVersions.map(({ url, ...v }) => v),
      current: editCurrent,
      refs: editRefs.map((r) => r.blob),
      instruction: $('#edit-instruction').value,
      asWritten: $('#edit-as-written').checked,
    });
  }, 300);
}

// The editor's files, remembered per viewer. Only a convenience: a file no
// longer installed falls back to the workflow's own.
const EDIT_FILE_SLOTS = [['model', '#edit-file-model'], ['text_encoder', '#edit-file-te'], ['vae', '#edit-file-vae']];
function readEditFiles() {
  try {
    return JSON.parse(localStorage.getItem('pf-edit-files') || '{}');
  } catch {
    return {};
  }
}

function paintEditFiles() {
  const saved = readEditFiles();
  let any = false;
  for (const [slot, sel] of EDIT_FILE_SLOTS) {
    const el = $(sel);
    // { file, gb }: the exact filename, which is what to search for, and its
    // size, which is about what it takes in memory - the lighter choice is plain.
    const files = editOptions.files?.[slot] ?? [];
    const names = files.map((f) => f.file);
    el.replaceChildren(...files.map(({ file, gb }) => new Option(
      `${file}${gb ? ` · ${gb} GB` : ''}${file === editOptions.defaults?.[slot] ? ' (default)' : ''}`, file)));
    el.value = names.includes(saved[slot]) ? saved[slot] : editOptions.defaults?.[slot] ?? names[0] ?? '';
    // One file is no choice: no picker at all. It appears when a second
    // matching file is put in ComfyUI's folder.
    el.closest('.field').hidden = files.length < 2;
    any ||= files.length > 1;
  }
  $('.edit-files').hidden = !any;
}

function pickedEditFiles() {
  return Object.fromEntries(EDIT_FILE_SLOTS.map(([slot, sel]) => [slot, $(sel).value || null]));
}

/** What the editor is and what it takes to run, from config — this page holds no copy. */
function paintEditAbout() {
  const a = editOptions.about;
  const box = $('#edit-about');
  box.hidden = !a;
  if (!a) return;
  const body = $('#edit-about-body');
  body.replaceChildren();
  const section = (title, content) => {
    if (!content || (Array.isArray(content) && !content.length)) return;
    const h = document.createElement('h4');
    h.textContent = title;
    body.append(h);
    if (Array.isArray(content)) {
      const ul = document.createElement('ul');
      for (const line of content) ul.append(Object.assign(document.createElement('li'), { textContent: line }));
      body.append(ul);
    } else {
      body.append(Object.assign(document.createElement('p'), { textContent: content }));
    }
  };
  section('The model', a.summary);
  section('What it needs', a.needs);
  section('Files', a.files);
  section('Measured', a.measured);
  section('Smaller options', a.smaller);
  body.append(Object.assign(document.createElement('p'), {
    className: 'field-note',
    textContent: 'Nothing is downloaded from here. Put a second matching file in ComfyUI\'s models folder and a picker for it appears above.',
  }));
  // The workflow itself, to use the editor in ComfyUI directly.
  const dl = Object.assign(document.createElement('button'), { className: 'ghost', type: 'button', textContent: 'Download the workflow (opens in ComfyUI)' });
  dl.addEventListener('click', async () => {
    try {
      const res = await fetch('/api/edit/workflow', { headers: USER_HEADER });
      if (!res.ok) throw new Error((await res.json().catch(() => ({}))).message ?? `HTTP ${res.status}`);
      saveBlob(await res.blob(), 'promptforge-qwen-image-edit.json');
    } catch (err) {
      toast(`Could not download it: ${err.message}`);
    }
  });
  body.append(dl);
}

/** The writer picker: vision models only, since the writer has to see the picture. */
export function renderEditLlm(llm) {
  const sel = $('#edit-llm');
  if (!sel || !llm) return;
  const groups = chatModelGroups(llm);
  const rows = [...groups.loaded, ...groups.available].filter((r) => r.vision);
  const signature = rows.map((r) => r.model).join(',');
  if (signature === editModelSignature) return;
  editModelSignature = signature;
  sel.replaceChildren(new Option(`Written by the default model${editOptions?.default_llm ? ` (${readableModel(editOptions.default_llm)})` : ''}`, ''));
  for (const r of rows) sel.appendChild(new Option(`Written by ${readableModel(r.model)}`, r.model));
  sel.value = rows.some((r) => r.model === editModel) ? editModel : '';
  editModel = sel.value;
}

/** A picture at no more than `edge` on its longest side. PNG stays PNG; anything else becomes JPEG. */
async function shrinkForEdit(blob, edge = EDIT_EDGE) {
  const bitmap = await createImageBitmap(blob);
  const scale = Math.min(1, edge / Math.max(bitmap.width, bitmap.height));
  if (scale === 1 && ['image/png', 'image/jpeg', 'image/webp'].includes(blob.type)) {
    bitmap.close?.();
    return blob;
  }
  const canvas = document.createElement('canvas');
  canvas.width = Math.round(bitmap.width * scale);
  canvas.height = Math.round(bitmap.height * scale);
  const ctx = canvas.getContext('2d');
  const png = blob.type === 'image/png';
  if (!png) {
    ctx.fillStyle = '#fff';
    ctx.fillRect(0, 0, canvas.width, canvas.height);
  }
  ctx.drawImage(bitmap, 0, 0, canvas.width, canvas.height);
  bitmap.close?.();
  return canvasBlob(canvas, png ? 'image/png' : 'image/jpeg');
}

/** Hand the browser a blob as a downloaded file. */
export function saveBlob(blob, name) {
  const a = document.createElement('a');
  a.href = URL.createObjectURL(blob);
  a.download = name;
  a.click();
  setTimeout(() => URL.revokeObjectURL(a.href), 1000);
}

function canvasBlob(canvas, type = 'image/png') {
  return new Promise((resolve, reject) =>
    canvas.toBlob((b) => (b ? resolve(b) : reject(new Error('could not encode'))), type, 0.92));
}

/** Start over from this picture: the strip is cleared and it becomes version 1. */
async function startEditFrom(blob) {
  let picture;
  try {
    picture = await shrinkForEdit(blob);
  } catch {
    toast('That file could not be read as a picture');
    return;
  }
  editAbort?.abort();
  for (const v of editVersions) URL.revokeObjectURL(v.url);
  editVersions = [{ blob: picture, url: URL.createObjectURL(picture) }];
  $('#edit-prompt-box').hidden = true;
  $('#edit-progress').hidden = true;
  await showEditVersion(0);
}

async function addEditVersion(v) {
  editVersions.push({ ...v, url: URL.createObjectURL(v.blob) });
  await showEditVersion(editVersions.length - 1);
}

/** Put a version on the canvas. Marks belong to the picture they were drawn on, so they go. */
async function showEditVersion(i) {
  const v = editVersions[i];
  if (!v) return;
  editCurrent = i;
  const img = new Image();
  // Not img.decode(): Chrome holds that back until the page is on screen, so an
  // edit that finished in a background tab was not put away until then.
  await new Promise((done) => {
    img.onload = img.onerror = done;
    img.src = v.url;
  });
  editImage = img;
  editMarked = false;
  const canvas = $('#edit-canvas');
  canvas.width = img.naturalWidth;
  canvas.height = img.naturalHeight;
  canvas.getContext('2d').drawImage(img, 0, 0);
  // The original was told nothing: another version's words do not stay under it.
  $('#edit-prompt').textContent = v.prompt ?? '';
  $('#edit-prompt-box').hidden = !v.prompt;
  paintEdit();
  saveEditSoon();
}

function clearEditMarks() {
  if (!editImage) return;
  const canvas = $('#edit-canvas');
  canvas.getContext('2d').drawImage(editImage, 0, 0);
  editMarked = false;
  paintEdit();
}

function paintEdit() {
  const has = editCurrent >= 0;
  $('#edit-canvas').hidden = !has;
  $('#edit-empty').hidden = has;
  $('#edit-stage').classList.toggle('has-picture', has);
  $('#edit-stage').classList.toggle('marking', has && editMarking);
  $('#edit-tools').hidden = !has;
  $('#edit-mark').setAttribute('aria-pressed', String(editMarking));
  $('#edit-clear-marks').hidden = !editMarked;
  $('#edit-pin').hidden = !editVersions[editCurrent]?.renderId;
  $('#edit-run').disabled = !has || Boolean(editAbort) || !$('#edit-instruction').value.trim();

  const strip = $('#edit-versions');
  strip.hidden = editVersions.length < 2;
  strip.replaceChildren(
    ...editVersions.map((v, i) => {
      const b = document.createElement('button');
      b.type = 'button';
      b.className = i === editCurrent ? 'current' : '';
      b.title = i === 0 ? 'The picture you started from' : `Edit ${i}${v.prompt ? `: ${v.prompt.slice(0, 120)}` : ''}`;
      const img = document.createElement('img');
      img.src = v.url;
      img.alt = i === 0 ? 'Original' : `Edit ${i}`;
      b.append(img);
      b.addEventListener('click', () => showEditVersion(i));
      return b;
    })
  );

  const refs = $('#edit-refs');
  const max = (editOptions?.max_pictures ?? 4) - 1;
  refs.replaceChildren(
    ...editRefs.map((r, i) => {
      const box = document.createElement('div');
      box.className = 'edit-ref';
      const img = document.createElement('img');
      img.src = r.url;
      img.alt = `Reference ${i + 1}`;
      const x = Object.assign(document.createElement('button'), { type: 'button', className: 'ghost', textContent: '×', title: 'Remove' });
      x.addEventListener('click', () => {
        URL.revokeObjectURL(r.url);
        editRefs.splice(i, 1);
        paintEdit();
        saveEditSoon();
      });
      box.append(img, x);
      return box;
    })
  );
  if (editRefs.length < max) {
    const add = Object.assign(document.createElement('button'), { type: 'button', className: 'ghost add', textContent: '+ Add' });
    add.addEventListener('click', () => $('#edit-ref-file').click());
    refs.append(add);
  }
}

async function addEditRefs(files) {
  const max = (editOptions?.max_pictures ?? 4) - 1;
  for (const f of files) {
    if (editRefs.length >= max) break;
    try {
      const blob = await shrinkForEdit(f);
      editRefs.push({ blob, url: URL.createObjectURL(blob) });
    } catch {
      toast(`${f.name ?? 'That file'} could not be read as a picture`);
    }
  }
  paintEdit();
  saveEditSoon();
}

const EDIT_PHASES = {
  writing: 'Looking at the picture and writing the instruction…',
  starting: 'Starting ComfyUI — it sleeps when nobody renders…',
  freeing_llm: 'Unloading the LLM to make room on the card…',
  waiting: 'Queued in ComfyUI…',
  loading: 'Loading the editor…',
  saving: 'Saving the picture…',
};

async function runEditRequest() {
  if (editAbort || editCurrent < 0) return;
  const instruction = $('#edit-instruction').value.trim();
  if (!instruction) return;
  const controller = new AbortController();
  editAbort = controller;
  const bar = $('#edit-bar');
  const status = $('#edit-status');
  $('#edit-progress').hidden = false;
  $('#edit-progress').classList.remove('ended');
  $('#edit-preview').hidden = true;
  $('#edit-preview').removeAttribute('src');
  bar.parentElement.classList.add('indeterminate');
  bar.style.width = '';
  paintEdit();
  const t0 = Date.now();
  let phase = 'Sending…';
  const say = (text) => {
    phase = text;
    status.textContent = `${phase} ${Math.round((Date.now() - t0) / 1000)} s`;
  };
  say(phase);
  const clock = setInterval(() => say(phase), 1000);
  let finished = false;
  try {
    const marked = editMarked;
    const main = marked ? await canvasBlob($('#edit-canvas')) : editVersions[editCurrent].blob;
    const pictures = [];
    for (const b of [main, ...editRefs.map((r) => r.blob)]) {
      pictures.push({ type: b.type || 'image/png', data: await blobToBase64(b) });
    }
    const res = await fetch('/api/edit', {
      method: 'POST',
      headers: { 'content-type': 'application/json', ...USER_HEADER },
      signal: controller.signal,
      body: JSON.stringify({
        instruction,
        pictures,
        marked,
        as_written: $('#edit-as-written').checked,
        ...($('#edit-preset').value ? { preset: $('#edit-preset').value } : {}),
        files: pickedEditFiles(),
        ...(editModel ? { llm_model: editModel } : {}),
      }),
    });
    if (!res.ok) {
      const err = await res.json().catch(() => ({ message: `HTTP ${res.status}` }));
      throw new Error(err.message);
    }
    for await (const [ev, data] of sseFrames(res)) {
      if (ev === 'queued') {
        say(`Waiting for the GPU — ${data.position || 0} ahead of you ·`);
      } else if (ev === 'status') {
        say(EDIT_PHASES[data.state] ?? 'Editing…');
      } else if (ev === 'prompt') {
        // What the editor will read, as soon as it is written: the person can
        // see what went wrong before the picture even arrives.
        $('#edit-prompt').textContent = data.text;
        $('#edit-prompt-box').hidden = false;
      } else if (ev === 'node') {
        say(`${data.name}…`);
      } else if (ev === 'progress') {
        bar.parentElement.classList.remove('indeterminate');
        bar.style.width = `${Math.round((100 * data.value) / Math.max(1, data.max))}%`;
        say(`${data.node ? `${data.node} · ` : ''}step ${data.value} of ${data.max} ·`);
      } else if (ev === 'preview') {
        const pv = $('#edit-preview');
        pv.src = data.image;
        pv.hidden = false;
      } else if (ev === 'done') {
        finished = true;
        clearInterval(clock);
        const blob = await fetch(data.url, { headers: USER_HEADER }).then((r) => {
          if (!r.ok) throw new Error('The picture could not be fetched back.');
          return r.blob();
        });
        await addEditVersion({ blob, prompt: data.prompt, renderId: data.id, instruction });
        $('#edit-progress').hidden = true;
        flagTab('done');
        status.textContent = `Done in ${(data.ms / 1000).toFixed(1)} s${data.llm_unloaded ? ' · the LLM was unloaded to make room' : ''}`;
      } else if (ev === 'error') {
        throw new Error(data.message);
      }
    }
    if (!finished) throw new Error('The connection closed before the picture arrived.');
  } catch (err) {
    clearInterval(clock);
    bar.parentElement.classList.remove('indeterminate');
    bar.style.width = '0';
    status.textContent = controller.signal.aborted ? 'Cancelled.' : `Edit failed: ${err.message}`;
  } finally {
    clearInterval(clock);
    if (editAbort === controller) editAbort = null;
    // Failed or cancelled: the line saying so stays, its Cancel does not.
    if (!editAbort) $('#edit-progress').classList.add('ended');
    paintEdit();
  }
}

/**
 * The frame picker's "send to a builder" buttons, from the registry: a first
 * (and last) frame for every model with `i2v_modes`, a picture card for
 * every model with `reference_roles`. Asked each time a clip opens.
 */
export function frameSends() {
  const out = [];
  for (const m of REGISTRY?.models ?? []) {
    if (m.i2v_modes?.length) {
      out.push({ label: `${m.label}: first frame`, title: `Open ${m.label} with this frame as its first image`, run: (files) => sendFramesTo(m, 'first', files) });
      if (m.i2v_modes.some((x) => /last/i.test(x))) {
        out.push({ label: `${m.label}: last frame`, title: `Open ${m.label} with this frame as its last image`, run: (files) => sendFramesTo(m, 'last', files) });
      }
    }
    if (m.reference_roles?.length) {
      out.push({ label: `${m.label}: add as picture`, title: `Add the picked frames, or this one, to ${m.label}'s pictures`, many: true, run: (files) => sendFramesTo(m, 'pictures', files) });
    }
  }
  return out;
}

/**
 * Open the builder on `model` and put `files` where `where` says: its first
 * frame, its last frame, or its pictures. Through each field's own change
 * event, so a sent frame is checked, encoded and described exactly as a
 * dropped one is.
 */
async function sendFramesTo(model, where, files) {
  $('.main-tab[data-tab="prompt"]')?.click();
  if (currentModel?.key !== model.key) {
    // The model menu lists one type at a time, so the type toggle goes first
    // - the same order loadLibraryEntry switches in.
    setCurrentType(model.type);
    $$('#type-toggle button').forEach((b) => b.classList.toggle('active', b.dataset.type === currentType));
    rebuildModelSelect();
    $('#model-select').value = model.key;
    await selectModel(model.key);
  }
  const mount = $('#builder-mount');
  // The file inputs sit hidden inside their panels, so it is the panel that
  // says whether this mode has the field at all.
  const available = (input) => input && !input.parentElement?.closest('[hidden]');
  const put = (input) => {
    const dt = new DataTransfer();
    for (const f of files) dt.items.add(f);
    input.files = dt.files;
    input.dispatchEvent(new Event('change', { bubbles: true }));
  };

  if (where === 'pictures') {
    const input = $('[data-bind="reference_upload"]', mount);
    if (!available(input)) {
      toast(`${model.label}'s current mode takes no pictures. Pick a mode that does, then send the frame again.`);
      return;
    }
    put(input);
    toast(files.length > 1 ? `${files.length} frames added to ${model.label}'s pictures` : `Frame added to ${model.label}'s pictures`);
    return;
  }

  if (where === 'last') {
    const sel = $('[data-bind="i2v_mode"]', mount);
    const pair = [...(sel?.options ?? [])].find((o) => /last/i.test(o.value));
    if (pair && sel.value !== pair.value) {
      sel.value = pair.value;
      sel.dispatchEvent(new Event('change', { bubbles: true }));
    }
  }
  const input = $(`[data-bind="${where === 'last' ? 'i2v_last_image' : 'i2v_image'}"]`, mount);
  if (!available(input)) {
    toast(`${model.label} has no ${where} frame field right now.`);
    return;
  }
  put(input);
  toast(`${files[0].name} is ${model.label}'s ${where} frame`);
}

/** A picture from somewhere else in the app (a chat edit) becomes the Edit tab's picture. */
async function openInEditTab(url) {
  try {
    const blob = await fetch(url, { headers: USER_HEADER }).then((r) => {
      if (!r.ok) throw new Error('That picture is gone from the server.');
      return r.blob();
    });
    $('.main-tab[data-tab="edit"]')?.click();
    await startEditFrom(blob);
  } catch (err) {
    toast(err.message);
  }
}

export function wireEdit() {
  const stage = $('#edit-stage');
  if (!stage) return;
  const file = $('#edit-file');
  stage.addEventListener('click', () => {
    if (editCurrent < 0) file.click();
  });
  file.addEventListener('change', async () => {
    if (file.files?.[0]) await startEditFrom(file.files[0]);
    file.value = '';
  });
  $('#edit-new').addEventListener('click', () => file.click());
  $('#edit-ref-file').addEventListener('change', async (e) => {
    await addEditRefs([...e.target.files]);
    e.target.value = '';
  });
  for (const ev of ['dragenter', 'dragover']) {
    stage.addEventListener(ev, (e) => {
      e.preventDefault();
      stage.classList.add('dragover');
    });
  }
  for (const ev of ['dragleave', 'drop']) stage.addEventListener(ev, () => stage.classList.remove('dragover'));
  stage.addEventListener('drop', async (e) => {
    e.preventDefault();
    const f = [...(e.dataTransfer?.files ?? [])].find((x) => x.type.startsWith('image/'));
    if (f) await startEditFrom(f);
  });
  // Paste: the picture when there is none yet, a reference after that.
  document.addEventListener('paste', async (e) => {
    if (!$('#panel-edit').classList.contains('active')) return;
    const f = [...(e.clipboardData?.files ?? [])].find((x) => x.type.startsWith('image/'));
    if (!f) return;
    e.preventDefault();
    if (editCurrent < 0) await startEditFrom(f);
    else await addEditRefs([f]);
  });

  // Marks: red strokes on the picture itself, at the picture's own scale.
  const canvas = $('#edit-canvas');
  let drawing = null;
  const at = (e) => {
    const r = canvas.getBoundingClientRect();
    return [((e.clientX - r.left) * canvas.width) / r.width, ((e.clientY - r.top) * canvas.height) / r.height];
  };
  canvas.addEventListener('pointerdown', (e) => {
    if (!editMarking || editAbort) return;
    canvas.setPointerCapture(e.pointerId);
    drawing = at(e);
  });
  canvas.addEventListener('pointermove', (e) => {
    if (!drawing) return;
    const next = at(e);
    const ctx = canvas.getContext('2d');
    ctx.strokeStyle = '#ff1a1a';
    ctx.lineWidth = Math.max(4, Math.round(Math.max(canvas.width, canvas.height) / 160));
    ctx.lineCap = 'round';
    ctx.lineJoin = 'round';
    ctx.beginPath();
    ctx.moveTo(...drawing);
    ctx.lineTo(...next);
    ctx.stroke();
    drawing = next;
    if (!editMarked) {
      editMarked = true;
      paintEdit();
    }
  });
  for (const ev of ['pointerup', 'pointercancel']) canvas.addEventListener(ev, () => { drawing = null; });
  $('#edit-mark').addEventListener('click', () => {
    editMarking = !editMarking;
    paintEdit();
  });
  $('#edit-clear-marks').addEventListener('click', clearEditMarks);

  $('#edit-instruction').addEventListener('input', () => { paintEdit(); saveEditSoon(); });
  $('#edit-as-written').addEventListener('change', saveEditSoon);
  $('#edit-instruction').addEventListener('keydown', (e) => {
    if (e.key === 'Enter' && (e.ctrlKey || e.metaKey)) runEditRequest();
  });
  $('#edit-run').addEventListener('click', runEditRequest);
  $('#edit-cancel').addEventListener('click', () => editAbort?.abort());
  $('#edit-preset').addEventListener('change', (e) => {
    try {
      localStorage.setItem('pf-edit-preset', e.target.value);
    } catch {
      /* remembered for this page only */
    }
  });
  $('#edit-llm').addEventListener('change', (e) => {
    editModel = e.target.value;
  });
  for (const [, sel] of EDIT_FILE_SLOTS) {
    $(sel).addEventListener('change', () => {
      try {
        localStorage.setItem('pf-edit-files', JSON.stringify(pickedEditFiles()));
      } catch {
        /* remembered for this page only */
      }
    });
  }
  $('#edit-download').addEventListener('click', () => {
    const v = editVersions[editCurrent];
    if (!v) return;
    const a = document.createElement('a');
    a.href = v.url;
    a.download = editCurrent === 0 ? 'original.png' : `edit-${editCurrent}.png`;
    a.click();
  });
  $('#edit-pin').addEventListener('click', async () => {
    const v = editVersions[editCurrent];
    if (!v?.renderId) return;
    const btn = $('#edit-pin');
    btn.disabled = true;
    try {
      const res = await fetch(`/api/render/${v.renderId}/pin`, {
        method: 'POST',
        headers: { 'content-type': 'application/json', ...USER_HEADER },
        body: JSON.stringify({ brief: v.instruction ?? '' }),
      });
      const body = await res.json();
      if (!res.ok) throw new Error(body.message ?? 'Could not pin it.');
      toast(`Pinned as ${body.name}`);
    } catch (err) {
      toast(err.message);
    } finally {
      btn.disabled = false;
    }
  });
  paintEdit();
}

/** An edit chat made, under the reply that carries its instruction. Kept as long as the conversation is. */
export function chatEditEl(edit) {
  const box = document.createElement('div');
  box.className = 'chat-edit';
  const link = Object.assign(document.createElement('a'), { href: edit.url, target: '_blank', rel: 'noopener' });
  const img = Object.assign(document.createElement('img'), { src: edit.url, alt: 'Edited picture' });
  img.onerror = () => {
    box.textContent = 'This picture is gone from the server.';
    box.classList.add('gone');
  };
  link.append(img);
  const actions = document.createElement('div');
  actions.className = 'render-actions';
  if (!$('.main-tab[data-tab="edit"]')?.hidden) {
    const open = Object.assign(document.createElement('button'), { className: 'ghost', type: 'button', textContent: 'Open in Edit' });
    open.addEventListener('click', () => openInEditTab(edit.url));
    actions.append(open);
  }
  box.append(link, actions);
  return box;
}
