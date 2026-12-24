// Render models and model file uploads, for the owner.
import { $, fillSelect, toast } from './core.js';
import { USER_HEADER } from './library.js';
import { loadRenderOptions, setRenderPending } from './render.js';

// ── render models, owner only ────────────────────────────────
//
// The catalogue behind the Model dropdown and the LoRA matching. Every write
// goes to /api/admin/render, which the server refuses to anyone but the owner.

let renderCatalogue = null;

async function adminRender(method, route, body) {
  const res = await fetch(`/api/admin/render${route}`, {
    method,
    headers: { 'content-type': 'application/json', ...USER_HEADER },
    ...(body ? { body: JSON.stringify(body) } : {}),
  });
  const data = await res.json().catch(() => ({}));
  if (!res.ok) throw new Error(data.message ?? `HTTP ${res.status}`);
  return data;
}

export async function openRenderModels() {
  $('#render-models-modal').hidden = false;
  $('#render-models-note').textContent = 'Loading…';
  try {
    renderCatalogue = await adminRender('GET', '');
    $('#render-models-note').textContent = '';
    paintRenderModels();
  } catch (err) {
    $('#render-models-note').textContent = err.message;
  }
}

function paintRenderModels() {
  const c = renderCatalogue;
  // Files from the owner's PC (1 Dec 2026). Null when the server cannot see
  // ComfyUI's folders (ComfyUI set up as "already running", or in Docker),
  // and then the box says how to get there instead of vanishing. Absent
  // altogether from a server that predates uploads (web/ goes live before
  // the restart does): then there is no box.
  $('#render-upload-wrap').hidden = !('uploads' in c);
  $('#render-drop').hidden = !c.uploads;
  $('#render-upload-off').hidden = Boolean(c.uploads);
  if (c.uploads) {
    $('#render-drop-free').textContent = c.uploads.free_gb != null ? `${c.uploads.free_gb} GB free on the models drive` : '';
    paintUploads();
  }
  // Uploads waiting for the owner: who, what for, and every node type in it.
  const pend = $('#render-pending-body');
  pend.innerHTML = '';
  $('#render-pending-wrap').hidden = !c.pending?.length;
  for (const w of c.pending ?? []) {
    const row = document.createElement('div');
    row.className = 'render-pending';
    row.dataset.user = w.user;
    row.dataset.id = w.id;
    const info = document.createElement('div');
    const head = document.createElement('div');
    head.className = 'lib-title';
    const labels = w.models.map((k) => c.models.find((m) => m.key === k)?.label ?? k).join(', ');
    head.textContent = `${w.name} · ${w.user} · for ${labels}`;
    const types = document.createElement('div');
    types.className = 'types';
    types.textContent = `Nodes: ${w.node_types.join(', ')}`;
    info.append(head, types);
    const actions = document.createElement('div');
    actions.className = 'render-cat-add';
    const ok = Object.assign(document.createElement('button'), { className: 'primary', type: 'button', textContent: 'Approve' });
    ok.dataset.act = 'approve';
    const no = Object.assign(document.createElement('button'), { className: 'danger', type: 'button', textContent: 'Refuse' });
    no.dataset.act = 'refuse';
    actions.append(ok, no);
    row.append(info, actions);
    pend.append(row);
  }

  const body = $('#render-models-body');
  body.innerHTML = '';
  const strip = (f) => String(f).replace(/\.safetensors$/, '');
  const input = (attrs) => Object.assign(document.createElement('input'), attrs);
  const labelled = (text, el) => {
    const l = document.createElement('label');
    l.className = 'field';
    const s = document.createElement('span');
    s.textContent = text;
    l.append(s, el);
    return l;
  };
  for (const m of c.models) {
    const box = document.createElement('div');
    box.className = 'render-cat';
    box.dataset.model = m.key;
    const title = document.createElement('div');
    title.className = 'render-cat-title';
    title.textContent = m.label;
    box.append(title);
    for (const f of m.files) {
      const row = document.createElement('div');
      row.className = 'render-cat-file';
      row.dataset.file = f.file;
      const name = document.createElement('span');
      name.className = 'name';
      name.textContent = strip(f.file) + (f.file === m.workflow_file ? ' (workflow)' : '');
      const sampler = document.createElement('select');
      fillSelect(sampler, ['', ...c.samplers], f.sampler ?? '', (v) => v || 'sampler: preset');
      sampler.dataset.k = 'sampler';
      const scheduler = document.createElement('select');
      fillSelect(scheduler, ['', ...c.schedulers], f.scheduler ?? '', (v) => v || 'scheduler: preset');
      scheduler.dataset.k = 'scheduler';
      row.append(
        name,
        labelled('Steps', input({ type: 'number', min: 1, value: f.steps ?? '', placeholder: '–' })),
        labelled('CFG', input({ type: 'number', min: 0, step: 0.5, value: f.cfg ?? '', placeholder: '–' })),
        labelled('Sampler', sampler),
        labelled('Scheduler', scheduler)
      );
      row.querySelectorAll('input')[0].dataset.k = 'steps';
      row.querySelectorAll('input')[1].dataset.k = 'cfg';
      const text = document.createElement('div');
      text.className = 'render-cat-text';
      text.dataset.file = f.file;
      const prefix = input({ type: 'text', value: f.prefix ?? '', placeholder: 'trigger words or quality tags this file needs' });
      prefix.dataset.k = 'prefix';
      const neg = input({ type: 'text', value: f.negative ?? '', placeholder: m.has_negative ? 'blank = the model’s basic negative' : 'this model takes no negative' });
      neg.dataset.k = 'negative';
      neg.disabled = !m.has_negative;
      const actions = document.createElement('div');
      actions.className = 'render-cat-add';
      const save = Object.assign(document.createElement('button'), { className: 'primary', type: 'button', textContent: 'Save' });
      save.dataset.act = 'save-file';
      actions.append(save);
      if (f.own && f.file !== m.workflow_file) {
        const del = Object.assign(document.createElement('button'), { className: 'ghost', type: 'button', textContent: 'Remove' });
        del.dataset.act = 'remove-file';
        actions.append(del);
      }
      text.append(labelled('Prefix', prefix), labelled('Negative', neg), actions);
      box.append(row, text);
    }
    const addable = (c.installed[m.folder] ?? []).filter((f) => !m.files.some((x) => x.file === f));
    if (addable.length) {
      const add = document.createElement('div');
      add.className = 'render-cat-add render-cat-new';
      const lead = document.createElement('span');
      lead.className = 'lead';
      lead.textContent = `Add another file to ${m.label}`;
      const sel = document.createElement('select');
      fillSelect(sel, addable, addable[0], strip);
      const btn = Object.assign(document.createElement('button'), { className: 'ghost', type: 'button', textContent: 'Add file' });
      btn.dataset.act = 'add-file';
      add.append(lead, sel, btn);
      box.append(add);
    }
    body.append(box);
  }

  const lb = $('#render-loras-body');
  lb.innerHTML = '';
  if (!c.loras.length) {
    lb.innerHTML = '<div class="field-note">No LoRAs installed in ComfyUI’s loras folder.</div>';
  }
  for (const l of c.loras) {
    const row = document.createElement('div');
    row.className = 'render-cat-lora';
    row.dataset.file = l.file;
    const name = document.createElement('div');
    name.innerHTML = '<div class="name"></div><div class="arch"></div>';
    name.querySelector('.name').textContent = strip(l.file);
    name.querySelector('.arch').textContent = l.architecture ? `File says: ${l.architecture}` : 'The file does not say what it is for';
    const models = document.createElement('div');
    for (const m of c.models) {
      const lab = document.createElement('label');
      lab.className = 'render-check';
      const cb = input({ type: 'checkbox', checked: l.models.includes(m.key) });
      cb.dataset.model = m.key;
      lab.append(cb, document.createTextNode(m.label));
      models.append(lab);
    }
    const trig = input({ type: 'text', value: (l.own.triggers ?? l.file_triggers).join(', '), placeholder: 'trigger words, comma separated' });
    trig.dataset.k = 'triggers';
    const actions = document.createElement('div');
    actions.className = 'render-cat-add';
    const save = Object.assign(document.createElement('button'), { className: 'primary', type: 'button', textContent: 'Save' });
    save.dataset.act = 'save-lora';
    actions.append(save);
    if (Object.keys(l.own).length) {
      const reset = Object.assign(document.createElement('button'), { className: 'ghost', type: 'button', textContent: 'Go by the file' });
      reset.title = 'Forget your corrections and use what the file says';
      reset.dataset.act = 'reset-lora';
      actions.append(reset);
    }
    row.append(name, models, trig, actions);
    lb.append(row);
  }
}

// ── Model files from the owner's PC (1 Dec 2026) ──
// Drag .safetensors files onto the Render models panel and they go to the
// ComfyUI folder they belong in, 32 MB at a time. A chunk that fails is sent
// again; a stopped upload carries on from the server's last whole chunk when
// the same file is dropped again, even after a reload. The server checks the
// rest (server/modelupload.mjs).

const UPLOAD_CHUNK = 32 * 1024 * 1024;
const UPLOAD_KINDS = { checkpoints: 'Checkpoint', diffusion_models: 'Diffusion model', loras: 'LoRA', vae: 'VAE', text_encoders: 'Text encoder' };
const uploadJobs = [];
const upGb = (n) => (n < 1e9 ? `${Math.max(n / 1e6, n ? 0.1 : 0).toFixed(n < 1e8 ? 1 : 0)} MB` : `${(n / 1e9).toFixed(n < 1e10 ? 2 : 1)} GB`);

/** The safetensors header of a File, or throws with a reason a person can read. */
async function safetensorsHeader(file) {
  if (!/\.safetensors$/i.test(file.name)) {
    throw new Error(/\.(ckpt|pt|pth|bin|pkl)$/i.test(file.name)
      ? 'Not sent: only .safetensors files. A .ckpt, .pt or .bin can run code when it loads.'
      : 'Not sent: only .safetensors files.');
  }
  const head = new DataView(await file.slice(0, 8).arrayBuffer());
  if (head.byteLength < 8) throw new Error('Not sent: the file is too short to be a model.');
  const n = Number(head.getBigUint64(0, true));
  if (n < 2 || n > 100 * 1024 * 1024 || n + 8 > file.size) throw new Error('Not sent: this is not really a .safetensors file.');
  try {
    return JSON.parse(await file.slice(8, 8 + n).text());
  } catch {
    throw new Error('Not sent: its header is not readable.');
  }
}

/** Which folder a file belongs in, from its tensor names. Null when it is not clear. */
function guessFolder(header) {
  const meta = header.__metadata__ ?? {};
  const keys = Object.keys(header).filter((k) => k !== '__metadata__');
  const any = (re) => keys.some((k) => re.test(k));
  if (meta.ss_network_module || any(/lora_|\.lora\.|lora_[AB]\b|lora_(down|up)|lokr_|hada_|\boft_/)) return 'loras';
  if (any(/^first_stage_model\./) && any(/^model\.diffusion_model\./)) return 'checkpoints';
  if (keys.length && keys.every((k) => /^(encoder|decoder|quant_conv|post_quant_conv|conv1|conv2)\b/.test(k))) return 'vae';
  if (any(/^(text_model|encoder\.block|model\.embed_tokens|model\.layers|shared\.weight|language_model|transformer\.h|text_projection|t5xxl|clip_[lg])\b/)) return 'text_encoders';
  if (any(/^(model\.diffusion_model|double_blocks|single_blocks|joint_blocks|transformer_blocks|blocks|layers|noise_refiner|context_refiner|img_in|x_embedder|time_in|t_embedder|patch_embedding|cap_embedder|adaln_single)\./)) return 'diffusion_models';
  return null;
}

async function addUploadFiles(files) {
  // What the server has part uploaded right now, so a file dropped again
  // offers Resume. Only the uploads part, so unsaved edits elsewhere in the
  // panel stay as they are.
  try {
    const fresh = await adminRender('GET', '');
    if (renderCatalogue) renderCatalogue.uploads = fresh.uploads;
    else renderCatalogue = fresh;
  } catch {}
  for (const file of files) {
    if (uploadJobs.some((j) => j.file.name === file.name && j.file.size === file.size && j.status !== 'done')) continue;
    const job = { file, folder: '', guess: null, status: 'ready', sent: 0, err: '' };
    try {
      job.guess = guessFolder(await safetensorsHeader(file));
      job.folder = job.guess ?? '';
      // A part already on the server for this file: start where it stopped.
      const part = (renderCatalogue?.uploads?.partial ?? []).find((p) => p.name === file.name && p.total === file.size);
      if (part) {
        job.folder = part.folder;
        job.sent = part.size;
      }
    } catch (err) {
      job.status = 'refused';
      job.err = err.message;
    }
    uploadJobs.push(job);
  }
  paintUploads();
}

function uploadState(job) {
  if (job.status === 'refused' || job.status === 'failed') return job.err;
  if (job.status === 'done') return `Done: in ${job.folder}. ${job.folder === 'loras' ? 'It is listed under LoRAs below.' : 'Add it to a model with Add file below.'}`;
  const pct = Math.floor((job.sent / job.file.size) * 100);
  if (job.status === 'uploading') {
    const secs = (Date.now() - job.t0) / 1000;
    const rate = secs > 2 ? (job.sent - job.sent0) / secs : 0;
    const left = rate ? Math.round((job.file.size - job.sent) / rate) : null;
    const eta = left == null ? '' : left > 90 ? ` · about ${Math.round(left / 60)} min left` : ` · ${left} s left`;
    return `${pct}% · ${upGb(job.sent)} of ${upGb(job.file.size)}${rate ? ` · ${(rate / 1e6).toFixed(0)} MB/s` : ''}${eta}${job.retry ? ` · ${job.retry}` : ''}`;
  }
  if (job.sent) return `Stopped at ${pct}% (${upGb(job.sent)} of ${upGb(job.file.size)}). Resume carries on from there.`;
  return job.folder ? `${upGb(job.file.size)}. Check the folder, then Upload.` : `${upGb(job.file.size)}. Its header does not say what it is: pick a folder.`;
}

function updateUploadRow(job) {
  if (!job.row) return;
  job.row.querySelector('.bar > span').style.width = `${(job.sent / job.file.size) * 100}%`;
  const st = job.row.querySelector('.state');
  st.textContent = uploadState(job);
  st.classList.toggle('bad', job.status === 'refused' || job.status === 'failed');
}

function paintUploads() {
  const list = $('#render-upload-list');
  list.innerHTML = '';
  const button = (text, act, cls = 'ghost') => {
    const b = Object.assign(document.createElement('button'), { className: cls, type: 'button', textContent: text });
    b.dataset.up = act;
    return b;
  };
  uploadJobs.forEach((job, i) => {
    const row = document.createElement('div');
    row.className = 'render-up';
    row.dataset.job = i;
    const info = document.createElement('div');
    info.innerHTML = '<div class="name"></div><div class="sub"></div>';
    info.querySelector('.name').textContent = job.file.name;
    info.querySelector('.sub').textContent = job.guess ? `Looks like a ${UPLOAD_KINDS[job.guess]} (from its header)` : job.status === 'refused' ? '' : 'Could not tell what it is';
    const sel = document.createElement('select');
    sel.dataset.up = 'folder';
    fillSelect(sel, ['', ...Object.keys(UPLOAD_KINDS)], job.folder, (v) => (v ? `${UPLOAD_KINDS[v]} → ${v}` : 'Pick a folder…'));
    sel.disabled = job.status !== 'ready' || job.sent > 0;
    const prog = document.createElement('div');
    prog.innerHTML = '<div class="bar"><span></span></div><div class="state"></div>';
    const actions = document.createElement('div');
    actions.className = 'render-cat-add';
    if (job.status === 'ready') {
      const go = button(job.sent ? 'Resume' : 'Upload', 'start', 'primary');
      go.disabled = !job.folder;
      actions.append(go);
    }
    if (job.status === 'failed' && job.sent < job.file.size) actions.append(button('Resume', 'start', 'primary'));
    if (job.status === 'uploading') actions.append(button('Stop', 'stop'));
    if (job.status !== 'uploading') {
      actions.append(job.sent > 0 && job.status !== 'done' ? button('Delete', 'discard', 'danger') : button('Clear', 'clear'));
    }
    if (job.status === 'refused') {
      sel.hidden = true;
      prog.querySelector('.bar').hidden = true;
    }
    row.append(info, sel, prog, actions);
    list.append(row);
    job.row = row;
    updateUploadRow(job);
  });
  // Parts on the server with no file dropped for them yet.
  for (const p of renderCatalogue?.uploads?.partial ?? []) {
    if (uploadJobs.some((j) => j.file.name === p.name && j.folder === p.folder && j.status !== 'done')) continue;
    const row = document.createElement('div');
    row.className = 'render-up';
    row.dataset.folder = p.folder;
    row.dataset.name = p.name;
    const info = document.createElement('div');
    info.innerHTML = '<div class="name"></div><div class="sub"></div>';
    info.querySelector('.name').textContent = p.name;
    info.querySelector('.sub').textContent = `${UPLOAD_KINDS[p.folder] ?? p.folder} · stopped part way`;
    const where = document.createElement('div');
    where.className = 'sub';
    where.textContent = p.folder;
    const prog = document.createElement('div');
    prog.innerHTML = '<div class="bar"><span></span></div><div class="state"></div>';
    prog.querySelector('.bar > span').style.width = p.total ? `${(p.size / p.total) * 100}%` : '0';
    prog.querySelector('.state').textContent = `${upGb(p.size)}${p.total ? ` of ${upGb(p.total)}` : ''} on the server. Drop the same file to carry on.`;
    const actions = document.createElement('div');
    actions.className = 'render-cat-add';
    actions.append(button('Delete', 'discard-part', 'danger'));
    row.append(info, where, prog, actions);
    list.append(row);
  }
}

/** Send one chunk; resolves to the server's { size, done }. */
function sendChunk(job, offset, end) {
  return new Promise((resolve, reject) => {
    const q = new URLSearchParams({ folder: job.folder, name: job.file.name, offset, total: job.file.size, modified: job.file.lastModified });
    const xhr = new XMLHttpRequest();
    job.xhr = xhr;
    xhr.open('PUT', `/api/admin/render/upload?${q}`);
    xhr.setRequestHeader('content-type', 'application/octet-stream');
    for (const [k, v] of Object.entries(USER_HEADER)) xhr.setRequestHeader(k, v);
    xhr.upload.onprogress = (e) => {
      job.sent = offset + e.loaded;
      updateUploadRow(job);
    };
    xhr.onload = () => {
      let data = {};
      try {
        data = JSON.parse(xhr.responseText);
      } catch {}
      if (xhr.status === 200) return resolve(data);
      // A 413 without PromptForge's own message came from something in
      // between, most often a reverse proxy's upload limit (nginx: 1 MB).
      if (xhr.status === 413 && !data.message) {
        return reject(Object.assign(new Error('Something between your browser and PromptForge (a reverse proxy?) refused a 32 MB piece. Raise its upload limit, e.g. nginx client_max_body_size 64m.'), { code: 'proxy_limit' }));
      }
      reject(Object.assign(new Error(data.message ?? `HTTP ${xhr.status}`), { code: data.error, size: data.size, retry: xhr.status >= 502 }));
    };
    xhr.onerror = () => reject(Object.assign(new Error('The connection dropped.'), { retry: true }));
    xhr.onabort = () => reject(Object.assign(new Error('Stopped.'), { code: 'stopped' }));
    xhr.send(job.file.slice(offset, end));
  });
}

async function runUpload(job) {
  job.status = 'uploading';
  job.err = '';
  job.t0 = Date.now();
  job.sent0 = job.sent;
  paintUploads();
  let offset = job.sent;
  let tries = 0;
  while (job.status === 'uploading') {
    try {
      const r = await sendChunk(job, offset, Math.min(offset + UPLOAD_CHUNK, job.file.size));
      offset = job.sent = r.size;
      tries = 0;
      job.retry = '';
      if (r.done) {
        job.status = 'done';
        break;
      }
    } catch (err) {
      // Stopped: a chunk cut off part way is not kept, so show what the
      // server has.
      if (job.status !== 'uploading') {
        job.sent = offset;
        break;
      }
      // The server has a different amount than we thought: go by it.
      if (err.code === 'offset' && Number.isFinite(err.size)) {
        offset = job.sent = err.size;
        continue;
      }
      if (err.retry && ++tries <= 6) {
        job.sent = offset;
        job.retry = `connection dropped, trying again (${tries} of 6)`;
        updateUploadRow(job);
        await new Promise((r) => setTimeout(r, 2000 * tries));
        continue;
      }
      job.sent = offset;
      job.status = 'failed';
      job.err = err.code === 'different_file' || err.code === 'proxy_limit' || err.code === 'exists' || err.code === 'no_space' || err.code === 'broken'
        ? err.message
        : `${err.message} Resume carries on from ${upGb(offset)}.`;
      if (err.code === 'broken') job.sent = 0;
    }
  }
  job.xhr = null;
  try {
    renderCatalogue = await adminRender('GET', '');
    paintRenderModels();
  } catch {
    paintUploads();
  }
}

function wireRenderUploads() {
  const drop = $('#render-drop');
  const input = $('#render-drop-input');
  drop.addEventListener('click', () => input.click());
  drop.addEventListener('keydown', (e) => {
    if (e.key === 'Enter' || e.key === ' ') {
      e.preventDefault();
      input.click();
    }
  });
  input.addEventListener('change', () => {
    addUploadFiles([...input.files]);
    input.value = '';
  });
  drop.addEventListener('dragover', (e) => {
    e.preventDefault();
    drop.classList.add('over');
  });
  drop.addEventListener('dragleave', () => drop.classList.remove('over'));
  drop.addEventListener('drop', (e) => {
    e.preventDefault();
    drop.classList.remove('over');
    addUploadFiles([...(e.dataTransfer?.files ?? [])]);
  });
  // A file dropped anywhere else on the panel would make the browser open it
  // in place of the app, and stop every upload with it.
  const modal = $('#render-models-modal');
  modal.addEventListener('dragover', (e) => e.preventDefault());
  modal.addEventListener('drop', (e) => e.preventDefault());

  const list = $('#render-upload-list');
  list.addEventListener('change', (e) => {
    if (e.target.dataset.up !== 'folder') return;
    const job = uploadJobs[e.target.closest('.render-up').dataset.job];
    job.folder = e.target.value;
    paintUploads();
  });
  list.addEventListener('click', async (e) => {
    const act = e.target.dataset?.up;
    if (!act || act === 'folder') return;
    const row = e.target.closest('.render-up');
    const note = $('#render-models-note');
    try {
      if (act === 'discard-part') {
        if (!confirm(`Delete the part upload of ${row.dataset.name}?`)) return;
        renderCatalogue = await adminRender('DELETE', '/upload', { folder: row.dataset.folder, name: row.dataset.name });
        return paintRenderModels();
      }
      const job = uploadJobs[row.dataset.job];
      if (act === 'start') return runUpload(job);
      if (act === 'stop') {
        job.status = 'ready';
        job.xhr?.abort();
        return paintUploads();
      }
      if (act === 'clear') {
        uploadJobs.splice(uploadJobs.indexOf(job), 1);
        return paintUploads();
      }
      if (act === 'discard') {
        if (!confirm(`Delete the ${upGb(job.sent)} of ${job.file.name} already on the server?`)) return;
        renderCatalogue = await adminRender('DELETE', '/upload', { folder: job.folder, name: job.file.name });
        uploadJobs.splice(uploadJobs.indexOf(job), 1);
        return paintRenderModels();
      }
    } catch (err) {
      note.textContent = err.message;
    }
  });
  window.addEventListener('beforeunload', (e) => {
    if (uploadJobs.some((j) => j.status === 'uploading')) e.preventDefault();
  });
}

export function wireRenderModels() {
  wireRenderUploads();
  const modal = $('#render-models-modal');
  const close = () => {
    modal.hidden = true;
    // The pop-out underneath reads the catalogue through its options.
    loadRenderOptions();
  };
  $('#render-models-close').addEventListener('click', close);
  modal.addEventListener('click', async (e) => {
    if (e.target === modal) return close();
    const act = e.target.dataset?.act;
    if (!act) return;
    const note = $('#render-models-note');
    const box = e.target.closest('.render-cat');
    try {
      if (act === 'approve' || act === 'refuse') {
        const row = e.target.closest('.render-pending');
        renderCatalogue = await adminRender('PUT', '/approve', { user: row.dataset.user, id: row.dataset.id, approve: act === 'approve' });
        // The buttons' count, now, rather than at the next status poll.
        setRenderPending(renderCatalogue.pending?.length ?? 0);
        note.textContent = act === 'approve' ? 'Approved: it can render now.' : 'Refused and deleted.';
      } else if (act === 'add-file') {
        const file = e.target.previousElementSibling.value;
        renderCatalogue = await adminRender('PUT', '/files', { file, model: box.dataset.model });
        note.textContent = `Added ${file}.`;
      } else if (act === 'save-file' || act === 'remove-file') {
        const file = e.target.closest('.render-cat-text').dataset.file;
        if (act === 'remove-file') {
          renderCatalogue = await adminRender('DELETE', '/files', { file });
          note.textContent = `Removed ${file}.`;
        } else {
          const fields = {};
          for (const el of box.querySelectorAll(`[data-file="${CSS.escape(file)}"] [data-k]`)) fields[el.dataset.k] = el.value;
          renderCatalogue = await adminRender('PUT', '/files', { file, model: box.dataset.model, ...fields });
          note.textContent = `Saved ${file}.`;
        }
      } else if (act === 'save-lora' || act === 'reset-lora') {
        const row = e.target.closest('.render-cat-lora');
        const file = row.dataset.file;
        const body = act === 'reset-lora'
          ? { file }
          : {
              file,
              models: [...row.querySelectorAll('input[data-model]')].filter((cb) => cb.checked).map((cb) => cb.dataset.model),
              triggers: row.querySelector('[data-k="triggers"]').value,
            };
        renderCatalogue = await adminRender('PUT', '/loras', body);
        note.textContent = act === 'reset-lora' ? `${file} goes by its file again.` : `Saved ${file}.`;
      }
      paintRenderModels();
    } catch (err) {
      note.textContent = err.message;
    }
    // The note is at the foot of a long window, out of sight of most of the
    // buttons that write to it.
    toast(note.textContent);
  });
  document.addEventListener('keydown', (e) => {
    if (e.key === 'Escape' && !modal.hidden) close();
  });
}
