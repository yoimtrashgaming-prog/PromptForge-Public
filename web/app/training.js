// The LoRA Training tab: captions, training, and dataset upload.
import { makeZip, readZip } from '../zip.js';
import { chatModelGroups } from './chat.js';
import { $, $$, readableModel } from './core.js';
import { USER_HEADER } from './library.js';
import { CAN_TRAIN } from './status.js';

// ── Caption / Train switch ──
// Train is hidden, never unloaded: changing the frame's src, or taking it out
// of the page, drops TrainFlow's WebSocket and the progress view with it.
export let loraMode = 'caption';
export function setLoraMode(mode) {
  loraMode = mode;
  try { localStorage.setItem('pf.loraMode', mode); } catch {}
  $$('#lora-mode button').forEach((b) => b.classList.toggle('active', b.dataset.mode === mode));
  $('#lora-caption').hidden = mode !== 'caption';
  $('#lora-train').hidden = mode !== 'train';
  // The style picker belongs to Caption only.
  $('.lora-cap-style-field').hidden = mode !== 'caption';
  $('#lora-cap-format').hidden = mode !== 'caption';
  if (mode === 'train') loadLoraTab();
}

export function openLoraTab() {
  loadCaptionStyles();
  let saved = null;
  try { saved = localStorage.getItem('pf.loraMode'); } catch {}
  const trainHidden = $('#lora-mode button[data-mode="train"]').hidden;
  const captionHidden = $('#lora-mode button[data-mode="caption"]').hidden;
  const want = loraMode === 'train' || saved === 'train' ? 'train' : 'caption';
  setLoraMode((want === 'train' && !trainHidden) || captionHidden ? 'train' : 'caption');
}

// ── Caption view (17-18 Oct 2026) ──
// A dataset zip goes in; every picture in it is sent, downscaled, to
// /api/caption one at a time, and the same zip comes back with a .txt beside
// each picture. The owner's shape (18 Oct): no folder picking and no review
// grid, the model does the whole set. Nothing is stored on the server.
const CAP = {
  styles: [],
  style: null,
  zipName: '',
  items: [], // { path, stem, file }  every picture in the zip
  others: [], // { name, data }      everything else, passed through
  captions: new Map(), // stem -> caption written for the current style
  problems: [], // { path, message } for the list under the button
  abort: null, // the running batch
};
// Anything the browser can decode: each picture is re-encoded to JPEG here
// before it goes to the model, so the server never sees the original format.
const CAP_IMAGE_TYPE = {
  png: 'image/png', jpg: 'image/jpeg', jpeg: 'image/jpeg', jfif: 'image/jpeg', webp: 'image/webp',
  avif: 'image/avif', gif: 'image/gif', bmp: 'image/bmp',
};
const CAP_IMAGE_EXT = new RegExp(`\\.(${Object.keys(CAP_IMAGE_TYPE).join('|')})$`, 'i');

let capStylesLoaded = false;
async function loadCaptionStyles() {
  if (capStylesLoaded) return;
  const sel = $('#lora-cap-style');
  let body;
  try {
    const r = await fetch('/api/caption/styles');
    body = await r.json();
    if (!r.ok) throw new Error(body?.message ?? `HTTP ${r.status}`);
    CAP.styles = body.styles ?? [];
  } catch (err) {
    sel.innerHTML = '<option>Styles unavailable</option>';
    sel.disabled = true;
    $('#lora-cap-style-note').textContent = `Caption styles could not be loaded: ${err.message}`;
    $('#lora-cap-style-note').classList.add('warn');
    return;
  }
  capStylesLoaded = true;
  // The LoRA types ride on the same response: id, label, and the hint the
  // type puts under Don't include.
  CAP.types = body.types ?? [];
  const typeSel = $('#lora-cap-type');
  typeSel.replaceChildren(...CAP.types.map((t) => new Option(t.label, t.id)));
  let savedType = null;
  try { savedType = localStorage.getItem('pf.loraType'); } catch {}
  if (CAP.types.some((t) => t.id === savedType)) typeSel.value = savedType;
  paintLoraTypeNote();
  sel.innerHTML = '';
  for (const s of CAP.styles) sel.add(new Option(s.label, s.id));
  let saved = null;
  try { saved = localStorage.getItem('pf.captionStyle'); } catch {}
  selectCaptionStyle(CAP.styles.some((s) => s.id === saved) ? saved : CAP.styles[0]?.id);
}

function paintLoraTypeNote() {
  const t = (CAP.types ?? []).find((x) => x.id === $('#lora-cap-type').value);
  $('#lora-cap-type-note').textContent = t?.exclude ?? '';
}

function selectCaptionStyle(id) {
  const style = CAP.styles.find((s) => s.id === id) ?? null;
  CAP.style = style;
  $('#lora-cap-style').value = id ?? '';
  $('#lora-cap-format').textContent = style?.format ?? '—';
  $('#lora-cap-style-note').textContent = style?.note ?? '';
  try { if (id) localStorage.setItem('pf.captionStyle', id); } catch {}
  const lengthField = $('#lora-cap-length-field');
  lengthField.hidden = !style?.lengths;
  if (style?.lengths) {
    const sel = $('#lora-cap-length');
    sel.replaceChildren(...style.lengths.map((l) => new Option(l[0].toUpperCase() + l.slice(1), l)));
    sel.value = style.default_length ?? style.lengths[0];
  }
  // One style's captions must never go out under another style's name, and a
  // batch still running for the old style stops.
  CAP.abort?.abort();
  resetCaptions(CAP.items.length ? 'Style changed. Press Caption the dataset to start again.' : 'Drop a zip to start.');
}

function resetCaptions(status) {
  CAP.captions.clear();
  CAP.problems = [];
  $('#lora-cap-status').textContent = status;
  $('#lora-cap-bar').hidden = true;
  paintCaptionButtons();
  paintCaptionResult();
}

async function loadCaptionZip(file) {
  CAP.abort?.abort();
  CAP.items = [];
  CAP.others = [];
  const summary = $('#lora-cap-summary');
  summary.hidden = false;
  summary.textContent = `Reading ${file.name}…`;
  let entries;
  try {
    entries = await readZip(file);
  } catch (err) {
    summary.textContent = `Could not read ${file.name}: ${err.message}`;
    resetCaptions('Drop a zip to start.');
    return;
  }
  // Mac zips carry __MACOSX/ shadow copies of every file; they are not pictures.
  entries = entries.filter((e) => !e.name.startsWith('__MACOSX/') && !/(^|\/)\._/.test(e.name));
  const stemOf = (p) => p.replace(/\.[^./]+$/, '');
  const pictures = entries.filter((e) => CAP_IMAGE_EXT.test(e.name));
  const stems = new Set(pictures.map((e) => stemOf(e.name)));
  // A caption already in the zip for a picture is replaced, not kept beside
  // the new one; anything else in the zip goes back out untouched.
  const isOldCaption = (e) => /\.txt$/i.test(e.name) && stems.has(stemOf(e.name));
  const replaced = entries.filter(isOldCaption).length;
  CAP.others = entries.filter((e) => !CAP_IMAGE_EXT.test(e.name) && !isOldCaption(e));
  CAP.items = pictures
    .sort((a, b) => a.name.localeCompare(b.name, undefined, { numeric: true }))
    .map((e) => {
      const ext = e.name.split('.').pop().toLowerCase();
      return { path: e.name, stem: stemOf(e.name), file: new Blob([e.data], { type: CAP_IMAGE_TYPE[ext] ?? 'application/octet-stream' }) };
    });
  CAP.zipName = file.name.replace(/\.zip$/i, '');
  summary.innerHTML = '';
  const strong = document.createElement('strong');
  strong.textContent = file.name;
  summary.append(strong, document.createTextNode(
    ` · ${CAP.items.length} picture${CAP.items.length === 1 ? '' : 's'}` +
    (replaced ? ` · ${replaced} old caption${replaced === 1 ? '' : 's'} will be replaced` : '')
  ));
  resetCaptions(CAP.items.length ? 'Ready.' : 'No pictures in that zip (PNG, JPG, WEBP, AVIF, GIF or BMP).');
}

// Caption's own "Written by" (17 Oct 2026), the same shape as Describe's:
// vision models only, empty = whatever writes my prompts.
let captionModel = '';
let captionModelSignature = null;
export function renderCaptionLlm(llm) {
  const sel = $('#lora-cap-model');
  if (!sel || !llm) return;
  const groups = chatModelGroups(llm);
  const rows = [...groups.loaded, ...groups.available].filter((r) => r.vision);
  const signature = rows.map((r) => r.model).join(',');
  if (signature === captionModelSignature) return;
  captionModelSignature = signature;
  sel.replaceChildren(new Option('Same as Written by', ''));
  for (const r of rows) sel.appendChild(new Option(readableModel(r.model), r.model));
  sel.value = rows.some((r) => r.model === captionModel) ? captionModel : '';
  captionModel = sel.value;
}

/**
 * A downscaled JPEG of a dataset picture for the model and the tagger. The
 * originals can be 20 MB PNGs; the model reads at well under 1536px anyway,
 * and sending the full file 40 times over the tailnet is the slow part. The
 * picture that goes back in the zip is always the original.
 */
async function captionBytes(file) {
  try {
    const bmp = await createImageBitmap(file);
    const scale = Math.min(1, 1536 / Math.max(bmp.width, bmp.height));
    const canvas = document.createElement('canvas');
    canvas.width = Math.round(bmp.width * scale);
    canvas.height = Math.round(bmp.height * scale);
    canvas.getContext('2d').drawImage(bmp, 0, 0, canvas.width, canvas.height);
    bmp.close?.();
    return await new Promise((ok) => canvas.toBlob((b) => ok(b ?? file), 'image/jpeg', 0.92));
  } catch {
    return file;
  }
}

/** Read an SSE response, calling on(event, payload) per frame. */
async function readSSE(res, on) {
  const reader = res.body.getReader();
  const decoder = new TextDecoder();
  let buffer = '';
  for (;;) {
    const { done, value } = await reader.read();
    if (done) break;
    buffer += decoder.decode(value, { stream: true });
    const frames = buffer.split('\n\n');
    buffer = frames.pop() ?? '';
    for (const frame of frames) {
      let event = 'message';
      let data = '';
      for (const line of frame.split('\n')) {
        if (line.startsWith('event:')) event = line.slice(6).trim();
        else if (line.startsWith('data:')) data += line.slice(5).trim();
      }
      if (!data) continue;
      try { on(event, JSON.parse(data)); } catch { /* skip a bad frame */ }
    }
  }
}

/** Caption one picture. Resolves to the done payload, or throws with a message. */
async function captionOne(it, signal, onWait) {
  const bytes = await captionBytes(it.file);
  let tags = '';
  let hintNote = '';
  if ($('#lora-cap-tagger').checked) {
    // The CPU tagger first, as hints. A failure here is not fatal - the model
    // can caption without them - but it is reported, because a whole dataset
    // quietly captioned without hints looks exactly like one with.
    try {
      const r = await fetch('/api/analyze', { method: 'POST', headers: { 'content-type': bytes.type }, body: bytes, signal });
      const data = await r.json().catch(() => ({}));
      if (r.ok) tags = [...(data.character ?? []), ...(data.general ?? [])].map((t) => t.tag).join(',');
      else hintNote = `no tagger hints (${data.message ?? data.error ?? `HTTP ${r.status}`})`;
    } catch (err) {
      if (signal.aborted) throw err;
      hintNote = `no tagger hints (${err.message})`;
    }
  }
  const query = new URLSearchParams({
    style: CAP.style.id,
    type: $('#lora-cap-type').value,
    trigger: $('#lora-cap-trigger').value.trim(),
    exclude: $('#lora-cap-exclude').value,
    tags,
    ...(captionModel ? { model: captionModel } : {}),
    ...(CAP.style.lengths ? { length: $('#lora-cap-length').value } : {}),
  });
  const res = await fetch(`/api/caption?${query}`, {
    method: 'POST',
    // USER_HEADER for an install with accounts off, like the other gated
    // routes; with accounts on the server ignores it.
    headers: { 'content-type': bytes.type, ...USER_HEADER },
    body: bytes,
    signal,
  });
  if (!res.ok) {
    const body = await res.json().catch(() => ({}));
    const err = new Error(body.message ?? body.error ?? `HTTP ${res.status}`);
    // Refusals that would refuse every picture end the batch, not just this one.
    err.fatal = res.status === 403 || res.status === 503 || res.status === 400;
    throw err;
  }
  let result = null;
  let failure = null;
  await readSSE(res, (event, payload) => {
    if (event === 'queued') onWait?.(payload.position);
    else if (event === 'started') onWait?.(0);
    else if (event === 'done') result = payload;
    else if (event === 'error') failure = payload.message ?? payload.error;
  });
  if (failure) throw new Error(failure);
  if (!result) throw new Error('The model returned nothing.');
  return { ...result, hintNote };
}

async function runCaptions() {
  if (CAP.abort || !CAP.style || !CAP.items.length) return;
  const abort = new AbortController();
  CAP.abort = abort;
  const styleId = CAP.style.id;
  CAP.captions.clear();
  CAP.problems = [];
  paintCaptionButtons();
  paintCaptionResult();
  const status = $('#lora-cap-status');
  const bar = $('#lora-cap-bar');
  const fill = $('#lora-cap-fill');
  bar.hidden = false;
  fill.style.width = '0%';
  const total = CAP.items.length;
  const started = Date.now();
  let n = 0;
  let stopReason = '';
  for (const it of CAP.items) {
    if (abort.signal.aborted || CAP.style?.id !== styleId) break;
    // A rough time left from the pictures done so far, once there are any.
    const each = n ? (Date.now() - started) / n : 0;
    const left = each ? ` · about ${Math.max(1, Math.round((each * (total - n)) / 60000))} min left` : '';
    status.textContent = `Captioning ${n + 1} of ${total}${left}`;
    try {
      const r = await captionOne(it, abort.signal, (pos) => {
        status.textContent = pos
          ? `Captioning ${n + 1} of ${total} · waiting for the card, ${pos} ahead`
          : `Captioning ${n + 1} of ${total}${left}`;
      });
      if (CAP.style?.id !== styleId) break;
      CAP.captions.set(it.stem, r.caption);
      const notes = [];
      if (r.watermark) notes.push('has a watermark; crop or drop it');
      if (r.replaced?.length) notes.push(`swapped for real tags: ${r.replaced.map((x) => `${x.from} → ${x.to}`).join(', ')}`);
      if (r.unknown?.length) notes.push(`not danbooru tags: ${r.unknown.join(', ')}`);
      if (r.hintNote) notes.push(r.hintNote);
      if (notes.length) CAP.problems.push({ path: it.path, message: notes.join('; ') });
    } catch (err) {
      if (abort.signal.aborted) break;
      CAP.problems.push({ path: it.path, message: `no caption: ${err.message}` });
      if (err.fatal) { stopReason = err.message; break; }
    }
    n += 1;
    fill.style.width = `${Math.round((n / total) * 100)}%`;
    paintCaptionResult();
  }
  CAP.abort = null;
  const done = CAP.captions.size;
  status.textContent = stopReason
    ? `Stopped: ${stopReason}`
    : abort.signal.aborted
      ? `Stopped after ${done} of ${total}. You can download what is done.`
      : done
        ? `Done: ${done} of ${total} captioned.`
        : 'None of the pictures could be captioned. The list below says why.';
  paintCaptionButtons();
  paintCaptionResult();
}

function paintCaptionButtons() {
  const busy = Boolean(CAP.abort);
  $('#lora-cap-run').disabled = busy || !CAP.items.length || !CAP.style;
  $('#lora-cap-stop').hidden = !busy;
  $('#lora-cap-drop').classList.toggle('disabled', busy);
}

function paintCaptionResult() {
  const n = CAP.captions.size;
  const btn = $('#lora-cap-download');
  const note = $('#lora-cap-download-note');
  btn.disabled = n === 0 || Boolean(CAP.abort);
  const missing = CAP.items.length - n;
  note.hidden = n === 0;
  note.textContent = `Your pictures with ${n} caption${n === 1 ? '' : 's'}, each a .txt named after its picture.` +
    (missing && !CAP.abort ? ` ${missing} picture${missing === 1 ? ' has' : 's have'} no caption.` : '');
  const list = $('#lora-cap-problems');
  list.hidden = CAP.problems.length === 0;
  list.replaceChildren(...CAP.problems.map((p) => {
    const li = document.createElement('li');
    const b = document.createElement('strong');
    b.textContent = p.path;
    li.append(b, document.createTextNode(`: ${p.message}`));
    return li;
  }));
}

async function downloadCaptions() {
  if (!CAP.captions.size) return;
  const files = [];
  for (const it of CAP.items) {
    files.push({ name: it.path, data: new Uint8Array(await it.file.arrayBuffer()) });
    const text = CAP.captions.get(it.stem);
    if (text) files.push({ name: `${it.stem}.txt`, data: `${text}\n` });
  }
  for (const o of CAP.others) files.push(o);
  const url = URL.createObjectURL(makeZip(files));
  const a = document.createElement('a');
  a.href = url;
  a.download = `${CAP.zipName || 'dataset'}-captioned-${CAP.style?.id ?? 'captions'}.zip`;
  document.body.append(a);
  a.click();
  a.remove();
  setTimeout(() => URL.revokeObjectURL(url), 30_000);
}

export function wireCaptionView() {
  for (const btn of $$('#lora-mode button')) {
    btn.addEventListener('click', () => setLoraMode(btn.dataset.mode));
  }
  $('#lora-cap-style').addEventListener('change', (e) => selectCaptionStyle(e.target.value));
  $('#lora-cap-model').addEventListener('change', (e) => { captionModel = e.target.value; });
  // The type changes what every caption leaves out, so captions written for
  // the old one are cleared, like a style change.
  $('#lora-cap-type').addEventListener('change', () => {
    paintLoraTypeNote();
    try { localStorage.setItem('pf.loraType', $('#lora-cap-type').value); } catch {}
    CAP.abort?.abort();
    if (CAP.items.length) resetCaptions('LoRA type changed. Press Caption the dataset to start again.');
  });

  const drop = $('#lora-cap-drop');
  const input = $('#lora-cap-zip');
  const take = (file) => {
    if (CAP.abort || !file) return;
    if (!/\.zip$/i.test(file.name)) {
      $('#lora-cap-summary').hidden = false;
      $('#lora-cap-summary').textContent = `${file.name} is not a .zip. Zip the pictures and drop the zip.`;
      return;
    }
    loadCaptionZip(file);
  };
  drop.addEventListener('click', () => { if (!CAP.abort) input.click(); });
  drop.addEventListener('keydown', (e) => {
    if ((e.key === 'Enter' || e.key === ' ') && !CAP.abort) { e.preventDefault(); input.click(); }
  });
  input.addEventListener('change', () => {
    take(input.files[0]);
    input.value = '';
  });
  drop.addEventListener('dragover', (e) => { e.preventDefault(); drop.classList.add('dragover'); });
  drop.addEventListener('dragleave', () => drop.classList.remove('dragover'));
  drop.addEventListener('drop', (e) => {
    e.preventDefault();
    drop.classList.remove('dragover');
    take(e.dataTransfer.files[0]);
  });

  $('#lora-cap-run').addEventListener('click', runCaptions);
  $('#lora-cap-stop').addEventListener('click', () => CAP.abort?.abort());
  $('#lora-cap-download').addEventListener('click', downloadCaptions);
}

// ── LoRA training tab (admin test only) ──────────────────────
// Everyone else always sees the static "currently testing" panel in the
// HTML. This never runs for them - it's called from the tab click handler,
// and the admin panel it fills stays hidden without IS_OWNER.
//
// There is deliberately no form here. An earlier pass rebuilt TrainFlow's
// SDXL fields in PromptForge's own markup; the owner's answer was that he
// wants TrainFlow itself in the tab, so the panel is an iframe onto
// /trainflow/ and every field, button and log line is TrainFlow's. That also
// means this stops needing maintenance when the DaSiWa node pack changes its form.
//
// The src is set on first open rather than in the HTML so that the frame is
// never requested by the people who cannot have it - /trainflow/ answers 403
// for everyone but the owner, and an iframe showing a JSON error is a worse
// answer than no iframe.
let loraLoaded = false;

async function loadLoraTab() {
  $('#lora-admin').hidden = !CAN_TRAIN;
  if (!CAN_TRAIN || loraLoaded) return;
  loraLoaded = true;

  // Asked for before the frame is pointed at it, because an iframe reports
  // nothing useful when the document it loads is an error - onload fires just
  // the same, and same-origin or not, a 502 body is not something to render
  // inside the panel. This way the failure is a sentence in PromptForge's
  // voice instead.
  const probe = await fetch('/trainflow/', { method: 'HEAD' }).catch(() => null);
  if (!probe?.ok) {
    const body = probe ? await fetch('/trainflow/').then((r) => r.json()).catch(() => null) : null;
    const err = $('#lora-frame-error');
    err.hidden = false;
    err.textContent = body?.message ?? 'TrainFlow is not answering on this box.';
    $('#lora-frame').hidden = true;
    loraLoaded = false;
    return;
  }
  // Clear a previous failure. Without this the panel stays on the error it
  // showed last time even after TrainFlow comes back, because the retry
  // succeeds and then changes nothing visible - which reads as the retry
  // having failed too.
  $('#lora-frame-error').hidden = true;
  $('#lora-frame').hidden = false;
  $('#lora-frame').src = '/trainflow/';
  wireDatasetUpload();
  paintTrainingLayout();
}

/**
 * The folders to paste into TrainFlow, read from the server rather than
 * written out here a second time - the person picks an output slot, and a
 * path that disagreed with where the server actually writes would be worse
 * than showing nothing.
 */
let trainingLayout = null;

/**
 * Where the picked folder will land, shown BEFORE anything is sent and
 * updated as the name is typed. The name field is the destination - it
 * becomes a folder inside the dataset root - and saying so only after the
 * upload finished meant the one moment it was useful had already passed.
 */
function updateDestination() {
  const el = $('#lora-ds-dest');
  if (!el || !trainingLayout) return;
  const name = $('#lora-ds-name').value.trim();
  if (!name) {
    el.hidden = false;
    el.textContent = 'Name it, or pick a folder and its own name is used.';
    return;
  }
  const bad = !/^[A-Za-z0-9][A-Za-z0-9._-]{0,63}$/.test(name);
  el.hidden = false;
  el.textContent = bad
    ? 'Letters, numbers, dot, dash and underscore only.'
    : `Uploads to: ${trainingLayout.datasets_root}/${name}` +
      (trainingLayout.existing?.includes(name) ? '  (adding to the folder already there)' : '');
}

// Set while a path is being written into TrainFlow. Repainting the slot list
// replaces those buttons wholesale, so a repaint arriving mid-click destroyed
// the button under the pointer and the click went nowhere.
let fillBusy = false;

async function paintTrainingLayout() {
  if (fillBusy) return;
  const box = $('#lora-ds-layout');
  const data = await fetch('/api/admin/training/layout').then((r) => (r.ok ? r.json() : null)).catch(() => null);
  if (!data || fillBusy) return;
  trainingLayout = data;
  await fetch('/api/admin/training/datasets')
    .then((r) => (r.ok ? r.json() : null))
    .then((d) => { if (d) trainingLayout.existing = d.datasets.map((x) => x.name); })
    .catch(() => {});
  updateDestination();
  box.hidden = false;
  const days = data.retention_days;
  const slots = data.slots.map(
    (s) => `<div class="lora-slot-row">` +
           `<button type="button" class="lora-slot" data-path="${s.path}" data-field="output_path">` +
           `<span>${s.name}</span><code>${s.path}</code>` +
           `<em>${s.files ? `${s.files} file${s.files === 1 ? '' : 's'}` : 'empty'}</em>` +
           `<strong>Use</strong></button>` +
           // Only offered where there is something to fetch; an empty slot
           // with a Files button is a dead end.
           (s.files
             ? `<button type="button" class="topbar-btn lora-files" data-slot="${s.name}">Files</button>`
             : '') +
           `<div class="lora-files-list" id="files-${s.name}" hidden></div></div>`
  ).join('');
  box.innerHTML =
    `<div class="lora-slot-head">Uploads go to <code>${data.datasets_root}</code></div>` +
    `<div class="lora-slot-head">Click one to set it as TrainFlow's Output Path:</div>${slots}` +
    (days > 0
      ? `<div class="lora-slot-note">Datasets and output are deleted ${days} days after the last file is written to them.</div>`
      : '') +
    // A build marker, so "did the page actually pick up the fix" is something
    // that can be read off the screen instead of guessed at from behaviour.
    `<div class="lora-slot-note">upload build ${UPLOAD_BUILD}</div>`;
  for (const b of box.querySelectorAll('.lora-slot')) {
    b.addEventListener('click', () => fillTrainflowField(b.dataset.field, b.dataset.path, b));
  }
  for (const b of box.querySelectorAll('.lora-files')) {
    b.addEventListener('click', () => toggleOutputFiles(b.dataset.slot, b));
  }
  markActiveSlots();
  // Reflects TrainFlow's own fields, including changes made inside the frame,
  // so what is highlighted is always what TrainFlow will actually use.
  clearInterval(slotWatch);
  slotWatch = setInterval(markActiveSlots, 2000);
}

let slotWatch = null;

/**
 * What a slot produced, with a download link per file.
 *
 * The LoRA is the point of the whole exercise and it lived only on the box -
 * TrainFlow's own Output button opens a folder on the SERVER, which is no use
 * from a browser on another machine. Sample images land here too, so previews
 * become something that can be looked at rather than something that exists
 * somewhere you cannot reach.
 */
async function toggleOutputFiles(slot, button) {
  const box = document.getElementById(`files-${slot}`);
  if (!box) return;
  if (!box.hidden) {
    box.hidden = true;
    button.textContent = 'Files';
    return;
  }
  button.textContent = 'Loading…';
  const data = await fetch(`/api/admin/training/output?slot=${encodeURIComponent(slot)}`)
    .then((r) => (r.ok ? r.json() : null))
    .catch(() => null);
  button.textContent = 'Hide';
  box.hidden = false;
  if (!data?.files?.length) {
    box.textContent = 'Nothing in this slot yet.';
    return;
  }
  const size = (b) =>
    b >= 1073741824 ? `${(b / 1073741824).toFixed(2)} GB`
    : b >= 1048576 ? `${(b / 1048576).toFixed(0)} MB`
    : `${(b / 1024).toFixed(0)} KB`;
  box.innerHTML = data.files
    .map((f) => {
      const href = `/api/admin/training/download?slot=${encodeURIComponent(slot)}&file=${encodeURIComponent(f.name)}`;
      const img = /\.(png|jpe?g|webp)$/i.test(f.name)
        ? `<a href="${href}" target="_blank" rel="noopener" class="lora-file-view">view</a>`
        : '';
      return `<div class="lora-file"><code>${f.name}</code><em>${size(f.size)}</em>` +
             `${img}<a href="${href}" download>download</a></div>`;
    })
    .join('');
}

/**
 * Highlight the slot TrainFlow is actually pointed at, read from its own
 * field rather than remembered from a click.
 *
 * A momentary "Set" was the wrong shape for this: the output path is a
 * standing choice among five, so the question being asked is "which one am I
 * using", and an acknowledgement that vanishes cannot answer it. Reading the
 * frame also means a path typed inside TrainFlow shows up here correctly.
 */
function markActiveSlots() {
  let out = null;
  let ds = null;
  try {
    const doc = $('#lora-frame')?.contentDocument;
    out = doc?.getElementById('output_path')?.value || null;
    ds = doc?.getElementById('dataset_path')?.value || null;
  } catch {
    return; // frame not ready; leave whatever is shown alone
  }
  for (const b of document.querySelectorAll('.lora-slot')) {
    const want = b.dataset.field === 'dataset_path' ? ds : out;
    const active = Boolean(want) && b.dataset.path === want;
    b.classList.toggle('is-active', active);
    const strong = b.querySelector('strong');
    if (!strong) continue;
    const label = active ? 'In use' : 'Use';
    strong.dataset.label = label;
    // Do not stamp over a confirmation that is still showing; the stored
    // label above is what it will restore to.
    if (!strong.dataset.timer || Date.now() > Number(strong.dataset.until || 0)) strong.textContent = label;
  }
}

/**
 * Put a path into one of TrainFlow's own fields.
 *
 * The frame is same-origin - it is served through our own /trainflow/ proxy,
 * not from TrainFlow's port - so its document is reachable and this can fill
 * the field directly instead of asking someone to retype a long path. Both
 * events are dispatched because TrainFlow saves on either, and a value set
 * from script raises neither on its own.
 *
 * Falls back to the clipboard if the frame is not there yet, so the button is
 * never a dead end.
 */
async function fillTrainflowField(fieldId, value, button) {
  fillBusy = true;
  try {
    await fillTrainflowFieldInner(fieldId, value, button);
  } finally {
    fillBusy = false;
  }
}

async function fillTrainflowFieldInner(fieldId, value, button) {
  // The label is restored from a stored original, not from whatever it says
  // now, and each button owns its timer. Reading the current text meant a
  // second click during the confirmation captured "Set" as the original and
  // the button kept that word for good.
  const say = (text) => {
    if (!button) return;
    const strong = button.querySelector('strong');
    if (!strong) return;
    if (!strong.dataset.label) strong.dataset.label = strong.textContent;
    clearTimeout(Number(strong.dataset.timer || 0));
    strong.textContent = text;
    strong.dataset.until = String(Date.now() + 1600);
    strong.dataset.timer = String(setTimeout(() => {
      strong.textContent = strong.dataset.label;
      strong.dataset.timer = '';
    }, 1600));
  };

  const fieldNow = () => {
    try { return $('#lora-frame')?.contentDocument?.getElementById(fieldId) ?? null; } catch { return null; }
  };

  // The frame may still be loading, or mid-reload, in which case the field
  // does not exist yet and the old code gave up instantly and copied to the
  // clipboard instead - which is why this worked only some of the time.
  let field = fieldNow();
  for (let i = 0; !field && i < 15; i++) {
    await new Promise((r) => setTimeout(r, 200));
    field = fieldNow();
  }

  if (!field) {
    try {
      await navigator.clipboard.writeText(value);
      say('Copied');
    } catch {
      say('Select it');
    }
    return;
  }

  // Read, change one key, write back - through TrainFlow's own settings API.
  //
  // The obvious approach, setting .value and dispatching 'input', is what the
  // first version did, and it is destructive: that event triggers TrainFlow's
  // queueSave(), which serialises EVERY field straight from the DOM. Click it
  // before the frame has finished loading its settings and the form is still
  // blank, so the save writes an empty settings file over the real one. That
  // happened - it erased a dataset path, an output path and a precision
  // setting in one click. Setting one field must not be able to lose the
  // others, so the whole object is round-tripped instead.
  let saved = false;
  try {
    const cur = await fetch('/trainflow/api/settings').then((r) => (r.ok ? r.json() : null));
    if (cur && typeof cur === 'object') {
      cur[fieldId] = value;
      const res = await fetch('/trainflow/api/settings', {
        method: 'POST',
        headers: { 'content-type': 'application/json' },
        body: JSON.stringify(cur),
      });
      saved = res.ok;
    }
  } catch {
    saved = false;
  }

  // The visible field is updated too, so the frame shows what was saved - but
  // WITHOUT dispatching anything, because a save has already happened and a
  // second one from a half-loaded form is the bug above.
  const f = fieldNow();
  if (f) {
    f.value = value;
    f.scrollIntoView({ block: 'center' });
  }
  say(saved ? 'Set' : 'Retry');
  markActiveSlots();
}

// ── Tab 2 dataset upload ─────────────────────────────────────────────
// One request per file, raw bytes, a few at a time. Not one giant multipart
// POST: a training set is thousands of files and several gigabytes, and a
// single request that size is one dropped connection away from having to
// start over - which is exactly what went wrong pushing a checkpoint over
// ssh. Per-file requests make the work resumable, because the server can be
// asked what it already has.
let datasetWired = false;

const DATASET_OK = /\.(png|jpe?g|webp|bmp|txt|caption)$/i;

// Bumped whenever the upload path changes, and shown in the panel. Browser
// caching made "is the fix live for you" unanswerable from behaviour alone.
const UPLOAD_BUILD = '0924-01';

function setDatasetStatus(text) {
  $('#lora-ds-status').textContent = text;
}

async function uploadDataset(fileList) {
  // The name defaults to the picked folder's own name. Requiring it to be
  // typed first meant picking a folder and being refused by a one-line
  // message, which reads as the upload silently not working - the exact
  // doubt this panel exists to remove.
  let name = $('#lora-ds-name').value.trim();
  if (!name) {
    const first = fileList[0]?.webkitRelativePath?.split('/')[0] ?? '';
    name = first.replace(/[^A-Za-z0-9._-]/g, '-').replace(/^[^A-Za-z0-9]+/, '').slice(0, 64);
    if (name) $('#lora-ds-name').value = name;
  }
  if (!/^[A-Za-z0-9][A-Za-z0-9._-]{0,63}$/.test(name)) {
    setDatasetStatus('Type a dataset name first (letters, numbers, dot, dash, underscore), then pick the files.');
    return;
  }

  // A picked folder carries everything in it, including whatever else lives
  // there. Only images and captions are sent.
  // The path each file keeps inside the dataset. webkitRelativePath is set
  // when a folder was picked, and its first segment is the folder's own name,
  // which is dropped - the dataset name replaces it. Sub-folders below that
  // are preserved, because a training folder can hold both `2.txt` and
  // `input/2.txt` and flattening silently overwrites one with the other.
  const relOf = (f) => {
    const rp = f.webkitRelativePath;
    if (!rp) return f.name;
    const segs = rp.split('/');
    return segs.length > 1 ? segs.slice(1).join('/') : f.name;
  };

  const files = Array.from(fileList).filter((f) => DATASET_OK.test(f.name));
  const skipped = fileList.length - files.length;
  if (!files.length) {
    setDatasetStatus('Nothing to upload - no images or caption files in that selection.');
    return;
  }

  // Ask what is already there, so a re-run after a drop or a closed tab only
  // sends what is missing. Size is compared as well as name: a file cut off
  // by a killed upload has the right name and the wrong length, and trusting
  // the name alone would leave it broken forever.
  // The bar appears the moment a folder is picked, not when the first byte
  // moves. Reading a 2,000-file folder and asking the server what it already
  // has both take a moment, and silence during them reads as nothing working.
  $('#lora-ds-bar').hidden = false;
  $('#lora-ds-fill').style.width = '0%';
  setDatasetStatus(`Found ${files.length} files. Checking what is already uploaded…`);
  const existing = await fetch(`/api/admin/training/dataset?name=${encodeURIComponent(name)}`)
    .then((r) => (r.ok ? r.json() : null))
    .catch(() => null);
  const have = existing?.files ?? {};
  const todo = files.filter((f) => have[relOf(f)] !== f.size);
  const already = files.length - todo.length;

  if (!todo.length) {
    setDatasetStatus(`All ${files.length} files are already uploaded.`);
    showDatasetPath(existing?.path);
    return;
  }

  const bar = $('#lora-ds-bar');
  const fill = $('#lora-ds-fill');
  bar.hidden = false;
  let done = 0;
  let failed = 0;
  let firstError = '';
  const total = todo.length;

  // Progress is measured in BYTES, not files. A file count jumps in sixes and
  // sits still in between, which on a slow link is indistinguishable from
  // nothing happening - which is exactly the doubt this is here to remove.
  const totalBytes = todo.reduce((n, f) => n + f.size, 0);
  let sentBytes = 0;
  const inFlight = new Map();
  const started = Date.now();

  const fmt = (b) =>
    b >= 1073741824 ? `${(b / 1073741824).toFixed(2)} GB`
    : b >= 1048576 ? `${(b / 1048576).toFixed(0)} MB`
    : `${(b / 1024).toFixed(0)} KB`;

  function paint() {
    const live = sentBytes + [...inFlight.values()].reduce((a, b) => a + b, 0);
    const pct = totalBytes ? Math.min(100, (live / totalBytes) * 100) : 0;
    fill.style.width = `${pct.toFixed(1)}%`;
    const secs = (Date.now() - started) / 1000;
    const rate = secs > 0.5 ? live / secs : 0;
    const left = rate > 0 ? (totalBytes - live) / rate : 0;
    const eta =
      !rate ? '' :
      left > 90 ? ` · ~${Math.ceil(left / 60)} min left` :
      ` · ~${Math.max(1, Math.round(left))}s left`;
    setDatasetStatus(
      `${pct.toFixed(1)}% · ${fmt(live)} of ${fmt(totalBytes)} · ${done}/${total} files` +
      (rate ? ` · ${(rate / 1048576).toFixed(1)} MB/s` : '') + eta +
      (failed ? ` · ${failed} failed` : '')
    );
  }
  paint();
  const ticker = setInterval(paint, 250);

  // XMLHttpRequest rather than fetch: only XHR reports bytes as they leave the
  // browser (upload.onprogress). fetch resolves when a file is done and says
  // nothing in between, so a single large file looks frozen.
  function put(file) {
    return new Promise((resolve) => {
      const xhr = new XMLHttpRequest();
      xhr.open(
        'PUT',
        `/api/admin/training/dataset?name=${encodeURIComponent(name)}&file=${encodeURIComponent(relOf(file))}`
      );
      xhr.upload.addEventListener('progress', (e) => inFlight.set(file, e.loaded));
      const finish = (ok, why) => {
        inFlight.delete(file);
        if (ok) sentBytes += file.size;
        else if (!firstError) firstError = why;
        if (!ok) failed += 1;
        done += 1;
        resolve();
      };
      xhr.addEventListener('load', () => {
        if (xhr.status >= 200 && xhr.status < 300) return finish(true);
        // A 404 here means the running server predates these routes, which is
        // a restart away from working and worth saying rather than counting.
        if (xhr.status === 404) return finish(false, 'The server has not been restarted since this was added.');
        let msg = `HTTP ${xhr.status}`;
        try { msg = JSON.parse(xhr.responseText).message || msg; } catch { /* not json */ }
        finish(false, msg);
      });
      xhr.addEventListener('error', () => finish(false, 'The connection dropped.'));
      xhr.addEventListener('abort', () => finish(false, 'Cancelled.'));
      xhr.send(file);
    });
  }

  // Six at a time. Enough to keep the link busy, few enough that a stalled
  // request does not hold up everything behind it.
  const queue = todo.slice();
  async function worker() {
    for (;;) {
      const file = queue.shift();
      if (!file) return;
      await put(file);
    }
  }
  await Promise.all(Array.from({ length: 6 }, worker));
  clearInterval(ticker);
  fill.style.width = '100%';

  const parts = [`${total - failed} of ${total} uploaded`];
  if (firstError) parts.push(firstError);
  if (already) parts.push(`${already} already there`);
  if (skipped) parts.push(`${skipped} skipped (not an image or caption)`);
  if (failed) parts.push(`${failed} failed - pick the same folder again to retry just those`);
  setDatasetStatus(parts.join(', ') + '.');

  const after = await fetch(`/api/admin/training/dataset?name=${encodeURIComponent(name)}`)
    .then((r) => (r.ok ? r.json() : null))
    .catch(() => null);
  showDatasetPath(after?.path);
}

function showDatasetPath(p) {
  if (!p) return;
  const el = $('#lora-ds-path');
  el.hidden = false;
  el.innerHTML =
    `<button type="button" class="lora-slot" data-field="dataset_path" data-path="${p}">` +
    `<span>Dataset Path</span><code>${p}</code><strong>Use</strong></button>`;
  const b = el.querySelector('.lora-slot');
  b.addEventListener('click', () => fillTrainflowField('dataset_path', p, b));
  // The slot list shows file counts, and one of them may have just changed.
  paintTrainingLayout();
}

function wireDatasetUpload() {
  if (datasetWired) return;
  datasetWired = true;
  $('#lora-ds-pick').addEventListener('click', () => $('#lora-ds-dir').click());
  $('#lora-ds-pickfiles').addEventListener('click', () => $('#lora-ds-files').click());
  $('#lora-ds-name').addEventListener('input', updateDestination);
  for (const id of ['#lora-ds-dir', '#lora-ds-files']) {
    $(id).addEventListener('change', (e) => {
      if (e.target.files?.length) stageDataset(e.target.files);
      // Cleared so picking the same folder again re-fires change, which is
      // how a retry of the failed files is started.
      e.target.value = '';
    });
  }
  $('#lora-ds-go').addEventListener('click', () => {
    const files = pendingFiles;
    // Every early return here used to be silent, which is indistinguishable
    // from a dead button. Say which one happened.
    if (!files || !files.length) {
      setDatasetStatus('The picked files were lost - choose the folder again.');
      showStaged(false);
      return;
    }
    showStaged(false);
    setDatasetStatus(`Starting upload of ${files.length} files…`);
    uploadDataset(files).catch((err) => {
      console.error('[upload]', err);
      setDatasetStatus(`Upload failed to start: ${err?.message ?? err}`);
    });
  });
  $('#lora-ds-cancel').addEventListener('click', () => {
    pendingFiles = null;
    showStaged(false);
    setDatasetStatus('');
  });
}

// Files picked but not yet sent. Held so the destination can be read and
// changed first - see stageDataset.
let pendingFiles = null;

function showStaged(on) {
  $('#lora-ds-go').hidden = !on;
  $('#lora-ds-cancel').hidden = !on;
}

/**
 * A pick does not upload. It works out the destination, shows it, and waits.
 * Uploading straight from the file dialog gave no opportunity to see where
 * the folder was going, let alone send it somewhere else.
 */
function stageDataset(fileList) {
  const usable = Array.from(fileList).filter((f) => DATASET_OK.test(f.name));
  if (!usable.length) {
    setDatasetStatus('Nothing to upload - no images or caption files in that selection.');
    showStaged(false);
    return;
  }
  // A materialised array, NOT the input's FileList. That object is live: the
  // `input.value = ''` in the change handler - there so re-picking the same
  // folder fires change again - empties it, and a staged reference to it went
  // from 34 files to zero before Upload was ever pressed. No request, no
  // error, nothing on screen.
  pendingFiles = Array.from(fileList);

  // The folder's own name is only a default. It is put in the box so it can
  // be edited before anything is sent.
  if (!$('#lora-ds-name').value.trim()) {
    const first = usable[0]?.webkitRelativePath?.split('/')[0] ?? '';
    const derived = first.replace(/[^A-Za-z0-9._-]/g, '-').replace(/^[^A-Za-z0-9]+/, '').slice(0, 64);
    if (derived) $('#lora-ds-name').value = derived;
  }

  const bytes = usable.reduce((n, f) => n + f.size, 0);
  const mb = bytes >= 1073741824 ? `${(bytes / 1073741824).toFixed(2)} GB` : `${(bytes / 1048576).toFixed(0)} MB`;
  const skipped = fileList.length - usable.length;
  setDatasetStatus(`${usable.length} files (${mb}) ready${skipped ? `, ${skipped} skipped` : ''}. Check the name, then press Upload.`);
  updateDestination();
  showStaged(true);
}
