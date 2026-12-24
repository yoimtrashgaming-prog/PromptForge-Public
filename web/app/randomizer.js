// The Randomizer, and the usage, requests and backend panels.
import { escHtml, rawFetch } from './account.js';
import { $, toast } from './core.js';
import { initFeatureSetup, loadFeatureSetup, openWizard } from './wizard.js';

// ─────────────────────────── Randomizer ───────────────────────────
//
// Tick categories, roll, insert into the brief. Nothing here calls a model:
// /api/randomizer/roll spawns a Python script that reads the tag database,
// and the result lands in the brief box for the person to edit. It is a
// writing aid, not a generation step.
//
// Image models only, gated on `type` from the registry rather than on a list
// of names — a seventh image model gets this for free.

let randomizerCats = null;

/**
 * One box: a parent with its pieces inside.
 *
 * The parent tick is a real control, not a label — ticking it means "all of
 * this", which is the coarse choice most people want, and opening it up to
 * tick two of nine is the fine one. That is the shape the source workflow
 * uses, where a group toggle sits above a column of individual toggles.
 *
 * `indeterminate` is set in script rather than markup because HTML has no
 * attribute for it; a parent showing plain unchecked while three children are
 * on would misreport what is about to be rolled.
 */
// Which boxes are open. Per viewer, per browser, and a convenience only —
// every read and write is wrapped, and a browser that refuses storage just
// gets everything collapsed, which is the default anyway.
const RANDOMIZER_OPEN_KEY = 'pf.randomizer.open';

function readOpenBoxes() {
  try {
    const raw = localStorage.getItem(RANDOMIZER_OPEN_KEY);
    const parsed = raw ? JSON.parse(raw) : [];
    return new Set(Array.isArray(parsed) ? parsed : []);
  } catch {
    return new Set();
  }
}

function writeOpenBoxes(set) {
  try {
    localStorage.setItem(RANDOMIZER_OPEN_KEY, JSON.stringify([...set]));
  } catch {
    // Private window, or site data blocked. The panel still works; it just
    // forgets which boxes were open.
  }
}

/**
 * One box: a header that collapses, with its pieces inside.
 *
 * Collapsed by default. Sixteen boxes fully expanded is 138 checkboxes and a
 * long scroll to reach the one you wanted; collapsed they are sixteen rows,
 * and you open the two you care about. Owner's call, 5 Sep 2026.
 *
 * The parent tick and the collapse are separate controls on purpose — ticking
 * "all of Hair" and looking inside Hair are different intentions, and one
 * gesture doing both means you cannot do either alone. The checkbox is its own
 * element and the rest of the header is a button, which is also the only way
 * to keep this keyboard-operable: a checkbox nested inside a button is invalid
 * and browsers do not agree on what it does.
 */
function randomizerBox(box, open) {
  const kids = box.children ?? [];
  const total = kids.reduce((n, k) => n + (k.options ?? 0), 0);
  const id = escHtml(box.id);
  return `
    <section class="rbox${open ? ' open' : ''}" data-box="${id}">
      <div class="rbox-head">
        <input type="checkbox" data-rparent="${id}"
               aria-label="Select everything in ${escHtml(box.label)}">
        <button type="button" class="rbox-toggle" data-toggle="${id}"
                aria-expanded="${open ? 'true' : 'false'}">
          <span class="rbox-title">${escHtml(box.label)}</span>
          <span class="rbox-count" data-count="${id}"
                >${kids.length} · ${total.toLocaleString()} options</span>
          <span class="rbox-caret" aria-hidden="true"></span>
        </button>
        <!-- How many of this box's sub-categories a roll actually uses.
             Ticking Eyes means five terms about eyes; this says "give me two
             of them", and WHICH two is random, because picking the first two
             alphabetically would make Sclera unreachable forever. Default is
             all, so this changes nothing until it is touched. -->
        <span class="rbox-limit" data-limit-for="${id}"
              title="How many of these to use in a roll">
          <button type="button" class="rlim" data-limit="${id}" data-delta="-1"
                  aria-label="Use fewer from ${escHtml(box.label)}">−</button>
          <span class="rlim-n" data-limit-n="${id}" data-max="${kids.length}">all</span>
          <button type="button" class="rlim" data-limit="${id}" data-delta="1"
                  aria-label="Use more from ${escHtml(box.label)}">+</button>
        </span>
      </div>
      <div class="rbox-kids"${open ? '' : ' hidden'}>
        ${kids
          .map(
            (k) => `
          <label class="rkid" title="${k.options} options">
            <input type="checkbox" data-rchild="${escHtml(k.id)}" data-of="${id}">
            <span>${escHtml(k.label)}</span>
          </label>`
          )
          .join('')}
      </div>
    </section>`;
}

/** Parent ticks follow their children, and the count line follows both. */
function syncRandomizerBoxes() {
  const modal = $('#randomizer-modal');
  let picked = 0;
  for (const box of modal.querySelectorAll('.rbox')) {
    const parent = $('input[data-rparent]', box);
    const kids = [...box.querySelectorAll('input[data-rchild]')];
    const on = kids.filter((k) => k.checked).length;
    picked += on;
    parent.checked = on === kids.length && kids.length > 0;
    parent.indeterminate = on > 0 && on < kids.length;
    box.classList.toggle('active', on > 0);

    // The header has to say what is ticked inside, because collapsed is the
    // default and a closed box otherwise hides the only thing you need to
    // know about it. Falls back to the size of the box when nothing is on.
    // The stepper reads "off" until something in the box is ticked, because
    // until then it is: a box showing "all" while contributing nothing looks
    // like a setting that is on, which is exactly how the owner read it.
    // Ticking governs whether the box is in the roll; the stepper only caps
    // how much of it gets used once it is.
    const lim = $('[data-limit-n]', box);
    if (lim) {
      const max = Number(lim.dataset.max);
      const set = Number(lim.dataset.value || 0);
      lim.textContent = on === 0 ? 'off' : set === 0 ? 'all' : String(set);
      lim.classList.toggle('off', on === 0);
      lim.classList.toggle('set', on > 0 && set !== 0);
    }

    const count = $(`[data-count="${CSS.escape(box.dataset.box)}"]`, box);
    if (count) {
      if (on === 0) {
        count.textContent = count.dataset.idle ?? count.textContent;
        count.dataset.idle ??= count.textContent;
        count.classList.remove('on');
      } else {
        count.dataset.idle ??= count.textContent;
        count.textContent = on === kids.length ? `all ${on}` : `${on} of ${kids.length}`;
        count.classList.add('on');
      }
    }
  }
  const count = $('#randomizer-count');
  if (count) {
    count.textContent = picked
      ? `${picked} selected`
      : 'Nothing selected — tick a box to roll it.';
  }
  return picked;
}

function randomizerSay(text) {
  const note = $('#randomizer-note');
  if (!note) return;
  note.hidden = !text;
  note.textContent = text ?? '';
}

async function openRandomizer() {
  const modal = $('#randomizer-modal');
  modal.hidden = false;
  randomizerSay('');
  $('#randomizer-roll').textContent = $('#randomizer-result').value.trim() ? 'Reroll' : 'Roll';
  if (randomizerCats) return;

  const host = $('#randomizer-categories');
  host.innerHTML = '<p class="field-note">Loading…</p>';
  try {
    const res = await rawFetch('/api/randomizer/categories');
    const data = await res.json().catch(() => ({}));
    if (!res.ok || !data.ok) {
      host.innerHTML = '';
      randomizerSay(data.message ?? `Could not load the categories (${res.status}).`);
      return;
    }
    randomizerCats = data.categories ?? [];
    const open = readOpenBoxes();
    host.innerHTML = randomizerCats.map((b) => randomizerBox(b, open.has(b.id))).join('');
    // Nothing preselected. Every box ticked is 138 sub-categories in one
    // brief, which is not a starting point, it is a wall.
    syncRandomizerBoxes();
  } catch (err) {
    host.innerHTML = '';
    randomizerSay(`Could not reach the server — ${err.message}`);
  }
}

/** The grouped preview: what each box contributed, under its own name. */
function renderRandomizerBreakdown(boxes) {
  const host = $('#randomizer-breakdown');
  if (!host) return;
  host.innerHTML = (boxes ?? [])
    .map(
      (b) => `
      <div class="rpick">
        <div class="rpick-box">${escHtml(b.label)}</div>
        ${(b.picks ?? [])
          .map(
            (p) => `<div class="rpick-row">
              <span class="rpick-label">${escHtml(p.label)}</span>
              <span class="rpick-text">${escHtml(p.text)}</span>
            </div>`
          )
          .join('')}
      </div>`
    )
    .join('');
}

export function initRandomizer() {
  const modal = $('#randomizer-modal');
  const btn = $('#btn-randomizer');
  if (!modal || !btn) return;

  const result = $('#randomizer-result');
  const insert = $('#randomizer-insert');
  const replace = $('#randomizer-replace');
  const preview = $('#randomizer-preview');
  const close = () => { modal.hidden = true; };

  // Enabled off the textarea, not off the last roll — someone can type their
  // own line in there and insert that, and a disabled button beside text they
  // just wrote would be a lie.
  const syncButtons = () => {
    const has = Boolean(result.value.trim());
    insert.disabled = !has;
    replace.disabled = !has;
  };
  result.addEventListener('input', syncButtons);

  btn.addEventListener('click', openRandomizer);
  $('#randomizer-close').addEventListener('click', close);
  modal.addEventListener('click', (e) => { if (e.target === modal) close(); });
  document.addEventListener('keydown', (e) => {
    if (e.key === 'Escape' && !modal.hidden) close();
  });

  // Delegated: the boxes are built once from the server's category list.
  $('#randomizer-categories').addEventListener('change', (e) => {
    const parent = e.target.closest('input[data-rparent]');
    if (parent) {
      const box = parent.closest('.rbox');
      for (const kid of box.querySelectorAll('input[data-rchild]')) kid.checked = parent.checked;
    }
    syncRandomizerBoxes();
  });

  // Controlled chaos: the switch that reveals the per-box steppers.
  //
  // Remembered per browser, like the open boxes, and wrapped for the same
  // reason — a browser refusing storage should get the default, not an error.
  const CHAOS_KEY = 'pf.randomizer.chaos';
  const grid = $('#randomizer-categories');
  const chaos = $('#randomizer-chaos');
  const setChaos = (on) => {
    grid.classList.toggle('chaos', on);
    chaos.checked = on;
    try {
      localStorage.setItem(CHAOS_KEY, on ? '1' : '');
    } catch {
      // Private window. The switch still works for this session.
    }
  };
  try {
    setChaos(localStorage.getItem(CHAOS_KEY) === '1');
  } catch {
    setChaos(false);
  }
  chaos.addEventListener('change', () => setChaos(chaos.checked));

  // Every box whose stepper sits below its child count. "all" sends nothing,
  // so an untouched panel behaves exactly as it did before steppers existed.
  //
  // Returns nothing at all while the switch is off, even if numbers were set
  // earlier: a hidden control must not be quietly shortening a roll. The
  // values survive, so turning it back on restores what was there.
  const readLimits = () => {
    if (!grid.classList.contains('chaos')) return {};
    const out = {};
    for (const el of modal.querySelectorAll('[data-limit-n]')) {
      const n = Number(el.dataset.value || 0);
      if (n > 0 && n < Number(el.dataset.max)) out[el.dataset.limitN] = n;
    }
    return out;
  };

  // The steppers. A cycle rather than a clamp: all, 1, 2, … , n-1, back to
  // all. "all" is the resting state and the one people want most, so it is
  // where the control starts and always one press from returning to — a
  // clamped stepper made you press minus four times to undo a curious poke.
  //
  // n itself is not a state because it IS "all". A box with a single
  // sub-category therefore has nowhere to go and simply does not move.
  //
  // stopPropagation because these sit inside the header, and a click that also
  // toggled the box open would make them unusable.
  $('#randomizer-categories').addEventListener('click', (e) => {
    const btn = e.target.closest('button[data-limit]');
    if (!btn) return;
    e.stopPropagation();
    const el = modal.querySelector(`[data-limit-n="${CSS.escape(btn.dataset.limit)}"]`);
    if (!el) return;
    const max = Number(el.dataset.max);
    if (max < 2) return;
    // 0 is "all"; the cycle is 0, 1, … , max-1.
    const cur = Number(el.dataset.value || 0);
    const next = (cur + Number(btn.dataset.delta) + max) % max;
    el.dataset.value = String(next);
    // syncRandomizerBoxes owns the text, because it also knows whether the box
    // is ticked and therefore whether this reads "off".
    syncRandomizerBoxes();
  });

  // Open and close. Delegated like the ticks, and the open set is written
  // back so the two boxes someone actually uses are still open tomorrow.
  $('#randomizer-categories').addEventListener('click', (e) => {
    const toggle = e.target.closest('button[data-toggle]');
    if (!toggle) return;
    const box = toggle.closest('.rbox');
    const kids = $('.rbox-kids', box);
    const nowOpen = kids.hidden;
    kids.hidden = !nowOpen;
    box.classList.toggle('open', nowOpen);
    toggle.setAttribute('aria-expanded', nowOpen ? 'true' : 'false');
    const open = readOpenBoxes();
    if (nowOpen) open.add(box.dataset.box);
    else open.delete(box.dataset.box);
    writeOpenBoxes(open);
  });

  $('#randomizer-collapse').addEventListener('click', () => {
    for (const box of modal.querySelectorAll('.rbox')) {
      $('.rbox-kids', box).hidden = true;
      box.classList.remove('open');
      $('button[data-toggle]', box)?.setAttribute('aria-expanded', 'false');
    }
    writeOpenBoxes(new Set());
  });

  // Clears the ticks, not the open boxes — someone tidying their selection is
  // usually about to make a different one in the same categories.
  $('#randomizer-none').addEventListener('click', () => {
    for (const el of modal.querySelectorAll('#randomizer-categories input')) el.checked = false;
    syncRandomizerBoxes();
  });

  // Both buttons run the same request; Surprise sets a flag and skips the
  // 'tick something first' check, because choosing for you is its whole job.
  const doRoll = async (surprise) => {
    // Child ids only. A parent id would work — the script expands it — but
    // sending exactly what is ticked means the request says what the person
    // sees, and a half-ticked box cannot be misread as a whole one.
    // Sent for BOTH buttons. Roll uses them as the selection; Surprise uses
    // them as the pool it draws from, so ticking Hair and Environment means
    // 'surprise me, but from these'. Nothing ticked means everything except
    // NSFW.
    const picked = [...modal.querySelectorAll('input[data-rchild]:checked')].map(
      (el) => el.dataset.rchild
    );
    const women = Number($('#randomizer-women').value) || 0;
    const men = Number($('#randomizer-men').value) || 0;
    // A cast on its own is a valid roll — the counts are a choice, not a draw.
    if (!surprise && !picked.length && !women && !men) {
      return randomizerSay('Tick at least one box, or set a character count.');
    }
    const roll = $('#randomizer-roll');
    roll.disabled = true;
    randomizerSay('');
    try {
      const res = await rawFetch('/api/randomizer/roll', {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({ categories: picked, women, men, surprise, limits: readLimits() }),
      });
      const data = await res.json().catch(() => ({}));
      if (!res.ok || !data.ok) {
        randomizerSay(data.message ?? `Roll failed (${res.status}).`);
        return;
      }
      result.value = data.text ?? '';
      renderRandomizerBreakdown(data.boxes);
      preview.hidden = false;
      syncButtons();
      // Rolling again is the point — the preview exists so a bad draw costs a
      // click rather than a generation.
      roll.textContent = 'Reroll';
    } catch (err) {
      randomizerSay(`Could not reach the server — ${err.message}`);
    } finally {
      roll.disabled = false;
    }
  };

  $('#randomizer-roll').addEventListener('click', () => doRoll(false));
  $('#randomizer-surprise').addEventListener('click', () => doRoll(true));

  // Two verbs, because both are wanted and guessing wrong is destructive one
  // way round: Add keeps what they wrote, Replace does not.
  const writeBrief = (mode) => {
    const field = $('[data-bind="brief"]', $('#builder-mount'));
    if (!field) return;
    const text = result.value.trim();
    if (!text) return;
    const existing = field.value.trim();
    field.value = mode === 'replace' || !existing ? text : `${existing}, ${text}`;
    // The word counter and the generate button both listen for this; setting
    // .value in script fires nothing on its own.
    field.dispatchEvent(new Event('input', { bubbles: true }));
    close();
    toast(mode === 'replace' ? 'Brief replaced' : 'Added to brief');
  };
  insert.addEventListener('click', () => writeBrief('add'));
  replace.addEventListener('click', () => writeBrief('replace'));
}

/** Bytes as GB, because model sizes are only ever discussed in GB. */
function sizeLabel(bytes) {
  if (!bytes) return '';
  return ` · ${(bytes / 1e9).toFixed(1)} GB`;
}

/**
 * One row of the usage table.
 *
 * A bar rather than a percentage on its own: the useful reading is relative —
 * "that one is half of everything and this one is a sliver" — and a column of
 * numbers makes you do that comparison in your head.
 *
 * Zero runs is not an error state and is not styled as one. It is the answer
 * the owner came for.
 */
function usageRow(r, topRuns) {
  const pct = Math.round(r.share * 100);
  const width = topRuns ? Math.max(2, Math.round((r.runs / topRuns) * 100)) : 0;
  const when =
    r.runs === 0
      ? 'never used'
      : r.days_since === 0
        ? 'used today'
        : r.days_since === 1
          ? 'used yesterday'
          : `last used ${r.days_since} days ago`;
  // Present in the counts but not in the backend's catalogue: already deleted,
  // or served by the other backend. Said plainly rather than dropped, so a
  // count that suddenly stops rising has a visible reason.
  const gone = r.installed ? '' : ' · not installed';

  return `
    <div class="account-row">
      <div class="account-head">
        <span class="account-handle">${escHtml(r.model)}</span>
        <span class="account-status">${r.runs} run${r.runs === 1 ? '' : 's'}</span>
      </div>
      <div class="usage-bar"><span style="width:${width}%"></span></div>
      <div class="account-meta">${pct}% of all runs · ${escHtml(when)}${gone}${escHtml(sizeLabel(r.size_bytes))}</div>
      ${
        r.runs === 0
          ? ''
          : `<div class="account-actions">
               <button class="ghost" data-usage-forget="${escHtml(r.model)}">Reset count</button>
             </div>`
      }
    </div>`;
}

// Off means the table is the models the backend is actually serving. The
// hidden rows are counts under names nothing serves — mostly the test suites,
// which drive the real server as `qwen3:8b` and `stub-model` and outnumbered
// the real runs three to one. Kept as a switch rather than a permanent hide:
// a model that WAS used and has since been deleted belongs to the same set,
// and Reset count lives on those rows.
let usageShowAll = false;

async function refreshUsage() {
  const host = $('#usage-list');
  if (!host) return;
  host.innerHTML = '<p class="field-note">Loading…</p>';
  try {
    const res = await rawFetch(`/api/admin/usage${usageShowAll ? '?all=1' : ''}`);
    if (!res.ok) {
      host.innerHTML = `<p class="field-note">Could not load usage (${res.status}).</p>`;
      return;
    }
    const data = await res.json();
    const rows = data.models ?? [];
    if (!rows.length) {
      host.innerHTML = '<p class="field-note">Nothing has been generated yet.</p>';
      return;
    }
    const topRuns = rows[0]?.runs ?? 0;
    // Only offered when there is something behind it. `filtered` is the
    // server's account of what it did, so a backend that could not be polled
    // shows the whole table and no switch, rather than a switch that appears
    // to do nothing.
    const toggle = usageShowAll
      ? `<button class="ghost" data-usage-toggle>Show only what this box serves</button>`
      : data.filtered && data.hidden
        ? `<button class="ghost" data-usage-toggle>Also show ${data.hidden} name${
            data.hidden === 1 ? '' : 's'
          } this box does not serve</button>`
        : '';
    host.innerHTML =
      rows.map((r) => usageRow(r, topRuns)).join('') +
      `<p class="field-note">${data.total_runs.toLocaleString()} run${
        data.total_runs === 1 ? '' : 's'
      } counted${data.filtered && data.hidden ? ' for the models shown' : ' in total'}.</p>` +
      (toggle ? `<div class="account-actions">${toggle}</div>` : '');
  } catch (err) {
    host.innerHTML = `<p class="field-note">Could not reach the server — ${escHtml(err.message)}</p>`;
  }
}

export function initUsagePanel() {
  const host = $('#usage-list');
  const modal = $('#usage-modal');
  if (!host || !modal) return;

  // Its own modal, opened from its own top-bar button. Same open/close
  // contract as every other modal here — backdrop click and Escape both
  // close, because a panel that can only be dismissed by finding a button is
  // the one people stop opening.
  $('#btn-usage').addEventListener('click', () => {
    modal.hidden = false;
    refreshUsage();
  });
  $('#usage-close').addEventListener('click', () => { modal.hidden = true; });
  modal.addEventListener('click', (e) => { if (e.target === modal) modal.hidden = true; });
  document.addEventListener('keydown', (e) => {
    if (e.key === 'Escape' && !modal.hidden) modal.hidden = true;
  });

  // Delegated: the rows are rebuilt on every refresh.
  host.addEventListener('click', async (e) => {
    if (e.target.closest('button[data-usage-toggle]')) {
      usageShowAll = !usageShowAll;
      refreshUsage();
      return;
    }
    const btn = e.target.closest('button[data-usage-forget]');
    if (!btn) return;
    const model = btn.dataset.usageForget;
    if (!confirm(`Forget the run count for ${model}? The count starts again from zero.`)) return;
    btn.disabled = true;
    try {
      const res = await rawFetch('/api/admin/usage/forget', {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({ model }),
      });
      if (!res.ok) {
        const data = await res.json().catch(() => ({}));
        toast(data.message ?? 'Failed');
        return;
      }
      refreshUsage();
    } catch (err) {
      toast(err.message);
    } finally {
      btn.disabled = false;
    }
  });
}

/**
 * The owner's side of a model request.
 *
 * Same row shape as an account, because it is the same job: something arrived,
 * somebody has to say yes or no, and the answer is recorded. Approve and Deny
 * settle a pending one; Clear only ever appears on a request already decided,
 * so nothing can be made to disappear without an answer.
 */
function requestRow(r) {
  const when = r.created_at ? new Date(r.created_at).toLocaleString() : 'unknown';
  const id = escHtml(r.id);
  const btn = (act, label, cls) =>
    `<button class="${cls}" data-req="${act}" data-id="${id}">${label}</button>`;

  const actions =
    r.status === 'pending'
      ? btn('approve', 'Approve', 'primary') + btn('deny', 'Deny', 'danger')
      : btn('remove', 'Clear', 'ghost');

  const decided =
    r.status === 'pending'
      ? ''
      : ` · ${escHtml(r.status)} by ${escHtml(r.decided_by ?? 'the owner')}${
          r.decided_at ? ` on ${escHtml(new Date(r.decided_at).toLocaleString())}` : ''
        }`;

  return `
    <div class="account-row ${r.status === 'pending' ? 'pending' : ''}">
      <div class="account-head">
        <span class="account-handle">${escHtml(r.tag)}</span>
        <span class="account-status ${escHtml(r.status)}">${escHtml(r.status)}</span>
      </div>
      <div class="account-meta">Asked by ${escHtml(r.user)} on ${escHtml(when)}${decided}</div>
      ${r.reason ? `<div class="account-referral">${escHtml(r.reason)}</div>` : ''}
      ${
        r.url
          ? `<div class="account-meta"><a href="${escHtml(r.url)}" target="_blank" rel="noreferrer noopener">${escHtml(r.url)}</a></div>`
          : ''
      }
      <div class="account-actions">${actions}</div>
    </div>`;
}

export async function refreshModelRequests() {
  const host = $('#requests-list');
  if (!host) return;
  host.innerHTML = '<p class="field-note">Loading…</p>';
  try {
    const res = await rawFetch('/api/admin/requests');
    if (!res.ok) {
      host.innerHTML = `<p class="field-note">Could not load requests (${res.status}).</p>`;
      return;
    }
    const { requests } = await res.json();
    host.innerHTML = requests.length
      ? requests.map(requestRow).join('')
      : '<p class="field-note">Nobody has asked for a model.</p>';
  } catch (err) {
    host.innerHTML = `<p class="field-note">Could not reach the server — ${escHtml(err.message)}</p>`;
  }
}

export function initRequestsPanel() {
  const host = $('#requests-list');
  if (!host) return;
  // Delegated: the rows are rebuilt on every refresh.
  host.addEventListener('click', async (e) => {
    const btn = e.target.closest('button[data-req]');
    if (!btn) return;
    const { req: act, id } = btn.dataset;
    btn.disabled = true;
    try {
      const res = await rawFetch(`/api/admin/requests/${encodeURIComponent(id)}/${act}`, {
        method: 'POST',
      });
      const data = await res.json().catch(() => ({}));
      if (!res.ok) {
        toast(data.message ?? 'Failed');
        return;
      }
      // Approving records the decision; the pull is a command the owner runs,
      // because a modal that starts a 17GB download onto a shared box is not
      // the smaller version of Tab 6's model management. It goes in its own
      // element above the list, which the refresh below does not touch — a
      // command that vanished as the row repainted would be worse than none.
      const cmd = $('#requests-command');
      if (cmd) {
        cmd.innerHTML = data.pull_command
          ? `<code class="request-command">${escHtml(data.pull_command)}</code>`
          : '';
      }
      toast(
        act === 'remove'
          ? 'Cleared'
          : data.pull_command
            ? 'Approved — run the command shown above the list'
            : `Request ${data.request?.status ?? act}`
      );
    } finally {
      // The button goes with the row the refresh replaces, so there is nothing
      // to re-enable.
      refreshModelRequests();
    }
  });
}

// Opened once per page load at most, and only for an owner whose install has
// never been told where its LLM server is (server says setup_needed). A box
// configured through server.local.yaml - the P40 - never sees it.
let setupChecked = false;
export async function maybeOpenSetup() {
  if (setupChecked) return;
  setupChecked = true;
  try {
    const res = await fetch('/api/admin/models/backend');
    if (!res.ok) return;
    const info = await res.json();
    if (info.setup_needed) openWizard();
  } catch { /* the Backend button still works */ }
}

function backendMessage(text, kind = 'error') {
  const msg = $('#backend-message');
  msg.hidden = !text;
  msg.className = `auth-message ${kind}`;
  msg.textContent = text || '';
}

/** Fill the default-model picker from a Test connection, keeping `current` selected when it is served. */
function fillBackendModels(models, current) {
  const field = $('#backend-model-field');
  const select = $('#backend-model');
  select.replaceChildren();
  for (const name of models) {
    const opt = document.createElement('option');
    opt.value = name;
    opt.textContent = name;
    select.append(opt);
  }
  if (current && models.includes(current)) select.value = current;
  field.hidden = models.length === 0;
}

export async function openBackendPanel(info, { welcome = false } = {}) {
  const modal = $('#backend-modal');
  modal.hidden = false;
  $('#backend-welcome').hidden = !welcome;
  $('#backend-intro').hidden = welcome;
  backendMessage('');
  $('#backend-model-field').hidden = true;
  loadNetwork();
  loadMaintenance();
  loadTaggers();
  loadFeatureSetup();
  try {
    if (!info) {
      const res = await fetch('/api/admin/models/backend');
      if (res.ok) info = await res.json();
    }
  } catch (e) {
    console.error('Failed to load backend config:', e);
  }
  if (!info) return;
  $('#backend-select').value = info.backend || 'ollama';
  $('#backend-url').value = info.base_url || '';
  modal.dataset.currentModel = info.model || '';
  // Test straight away, so the model list is there without an extra click
  // whenever the saved address already works.
  if (info.backend !== 'mock') testBackend();
}

export async function testBackend() {
  const backend = $('#backend-select').value;
  const base_url = $('#backend-url').value.trim();
  if (backend === 'mock') {
    fillBackendModels([], null);
    backendMessage('Mock needs no server — it answers with canned text.', 'ok');
    return true;
  }
  if (!base_url) {
    backendMessage('Enter the address of your LLM server first.');
    return false;
  }
  const btn = $('#backend-test');
  btn.disabled = true;
  backendMessage('Connecting…', 'ok');
  try {
    const res = await fetch('/api/admin/models/backend', {
      method: 'POST',
      headers: { 'content-type': 'application/json' },
      body: JSON.stringify({ backend, base_url, test: true }),
    });
    const body = await res.json().catch(() => ({}));
    if (!res.ok || !body.ok) {
      fillBackendModels([], null);
      backendMessage(body.message || `Failed (${res.status})`);
      return false;
    }
    fillBackendModels(body.models, $('#backend-modal').dataset.currentModel);
    backendMessage(
      body.models.length
        ? `Connected — ${body.models.length} model${body.models.length === 1 ? '' : 's'} available.`
        : 'Connected, but the server lists no models. Pull or load one, then test again.',
      body.models.length ? 'ok' : 'error'
    );
    return true;
  } catch (e) {
    backendMessage(`Failed — ${e.message}`);
    return false;
  } finally {
    btn.disabled = false;
  }
}

// "Let other devices connect" (22 Sep 2026). Saved for the next start - a
// running server cannot change the address it listens on - so the panel
// always says whether a restart is still owed.
function paintNetwork(info) {
  const box = $('#network-remote');
  const msg = $('#network-message');
  const list = $('#network-addresses');
  box.checked = Boolean(info.saved);
  const managed = info.source === 'environment' || info.source === 'local_config';
  box.disabled = managed;

  list.replaceChildren();
  for (const a of info.addresses ?? []) {
    const row = document.createElement('p');
    row.className = 'field-note';
    const code = document.createElement('code');
    code.textContent = a.url;
    row.append(`${a.label}: `, code);
    list.append(row);
  }

  let text = '';
  let kind = 'ok';
  if (info.source === 'environment') {
    text = info.in_container
      ? 'Running in a container: who can connect is set by the ports line in compose.yaml. "8090:8090" lets other devices in; "127.0.0.1:8090:8090" keeps it to this PC.'
      : 'Set by PROMPTFORGE_BIND when PromptForge was started, not here.';
  } else if (info.source === 'local_config') {
    text = 'Set in config/server.local.yaml on this machine (server.bind), not here.';
  } else if (info.restart_needed) {
    text = `Saved. Restart PromptForge for this to take effect — right now ${info.allow_remote ? 'other devices can still connect' : 'only this PC can connect'}.`;
    kind = 'error';
  } else if (info.allow_remote && !(info.addresses ?? []).length) {
    text = 'Other devices may connect, but no network address was found on this PC.';
    kind = 'error';
  }
  msg.hidden = !text;
  msg.className = `auth-message ${kind}`;
  msg.textContent = text;
}

export async function loadNetwork() {
  try {
    const res = await fetch('/api/admin/network');
    if (res.ok) paintNetwork(await res.json());
  } catch { /* the rest of the panel still works */ }
}

async function saveNetwork() {
  const box = $('#network-remote');
  box.disabled = true;
  try {
    const res = await fetch('/api/admin/network', {
      method: 'POST',
      headers: { 'content-type': 'application/json' },
      body: JSON.stringify({ allow_remote: box.checked }),
    });
    const body = await res.json().catch(() => ({}));
    if (!res.ok) {
      const msg = $('#network-message');
      msg.hidden = false;
      msg.className = 'auth-message error';
      msg.textContent = body.message || `Failed (${res.status})`;
      box.checked = !box.checked;
      box.disabled = false;
      return;
    }
    paintNetwork(body);
  } catch (e) {
    box.checked = !box.checked;
    box.disabled = false;
  }
}

// The Close PromptForge switch (27 Sep 2026). Owner-only on the server; the
// owner is let past the notice, which is why this panel can still turn it off.
async function loadMaintenance() {
  try {
    const res = await fetch('/api/admin/maintenance');
    if (res.ok) $('#maintenance-on').checked = (await res.json()).on;
  } catch { /* the rest of the panel still works */ }
}

async function saveMaintenance() {
  const box = $('#maintenance-on');
  const msg = $('#maintenance-message');
  box.disabled = true;
  try {
    const res = await fetch('/api/admin/maintenance', {
      method: 'POST',
      headers: { 'content-type': 'application/json' },
      body: JSON.stringify({ on: box.checked }),
    });
    const body = await res.json().catch(() => ({}));
    if (!res.ok) throw new Error(body.message || `Failed (${res.status})`);
    box.checked = body.on;
    msg.hidden = true;
  } catch (e) {
    box.checked = !box.checked;
    msg.hidden = false;
    msg.className = 'auth-message error';
    msg.textContent = e.message;
  } finally {
    box.disabled = false;
  }
}

// Image taggers in the Setup panel (22 Sep 2026): one row per tagger saying
// found or missing, a Download button for the two public WD ones, and a
// folder box that is searched for all of them. Polls only while a download
// is running.
let taggerPoll = null;

function mb(bytes) {
  return `${Math.round(bytes / 1e6).toLocaleString()} MB`;
}

function paintTaggers(info) {
  const rows = $('#tagger-rows');
  rows.replaceChildren();
  let busy = false;
  for (const t of info.taggers ?? []) {
    const row = document.createElement('p');
    row.className = 'field-note';
    const name = document.createElement('strong');
    name.textContent = t.name;
    row.append(name, ' — ');
    const dl = t.download;
    if (dl?.state === 'downloading') {
      busy = true;
      row.append(`downloading… ${mb(dl.received)} of ${mb(dl.total)}`);
    } else if (t.found) {
      row.append('✓ ready');
      if (t.source === 'local_config') row.append(' (set in config/taggers.local.yaml)');
    } else {
      row.append(`missing ${t.missing.join(', ')}`);
      if (dl?.state === 'failed') row.append(` — download failed: ${dl.error}`);
      if (t.downloadable && t.source !== 'local_config') {
        const btn = document.createElement('button');
        btn.className = 'ghost';
        btn.type = 'button';
        btn.style.marginLeft = '8px';
        btn.textContent = 'Download';
        btn.title = 'Free, no login — from Hugging Face into the taggers folder';
        btn.addEventListener('click', () => downloadTagger(t.key));
        row.append(btn);
      } else if (/animetimm/i.test(t.key)) {
        row.append(' — needs a one-time conversion: see docs/taggers-setup.md in the PromptForge folder');
      }
    }
    rows.append(row);
  }
  $('#tagger-dir-note').textContent = info.taggers_dir
    ? `Or put the files in ${info.taggers_dir} yourself — that folder is where PromptForge looks first.`
    : '';
  clearTimeout(taggerPoll);
  if (busy && !($('#backend-modal').hidden && $('#wizard-modal').hidden)) taggerPoll = setTimeout(loadTaggers, 2000);
}

export async function loadTaggers() {
  try {
    const res = await fetch('/api/admin/taggers');
    if (res.ok) paintTaggers(await res.json());
  } catch { /* the rest of the panel still works */ }
}

function taggerMessage(text, kind = 'error') {
  const msg = $('#tagger-message');
  msg.hidden = !text;
  msg.className = `auth-message ${kind}`;
  msg.textContent = text || '';
}

async function downloadTagger(key) {
  taggerMessage('');
  const res = await fetch('/api/admin/taggers/download', {
    method: 'POST',
    headers: { 'content-type': 'application/json' },
    body: JSON.stringify({ key }),
  }).catch(() => null);
  const body = await res?.json().catch(() => ({}));
  if (!res?.ok) return taggerMessage(body?.message || 'Could not start the download.');
  paintTaggers(body);
}

async function scanTaggerFolder() {
  const folder = $('#tagger-folder').value.trim();
  if (!folder) return taggerMessage('Paste a folder first.');
  const btn = $('#tagger-scan');
  btn.disabled = true;
  taggerMessage('Searching…', 'ok');
  try {
    const res = await fetch('/api/admin/taggers/scan', {
      method: 'POST',
      headers: { 'content-type': 'application/json' },
      body: JSON.stringify({ folder }),
    });
    const body = await res.json().catch(() => ({}));
    if (!res.ok) return taggerMessage(body.message || `Failed (${res.status})`);
    paintTaggers(body);
    const n = body.scan?.found?.length ?? 0;
    taggerMessage(
      n
        ? `Found ${n} tagger${n === 1 ? '' : 's'} and switched to ${n === 1 ? 'it' : 'them'} — no restart needed.`
        : `No tagger files in that folder${body.scan?.capped ? ' (it is very large — try a folder closer to them)' : ''}.`,
      n ? 'ok' : 'error'
    );
  } catch (e) {
    taggerMessage(`Failed — ${e.message}`);
  } finally {
    btn.disabled = false;
  }
}

export function initBackendPanel() {
  const modal = $('#backend-modal');
  if (!modal) return;
  $('#network-remote').addEventListener('change', saveNetwork);
  $('#maintenance-on').addEventListener('change', saveMaintenance);
  $('#tagger-scan').addEventListener('click', scanTaggerFolder);
  $('#backend-llamacpp-local').addEventListener('click', () => {
    $('#backend-select').value = 'llamacpp';
    $('#backend-url').value = 'http://127.0.0.1:8080/v1';
    $('#backend-model-field').hidden = true;
  });

  $('#btn-backend').addEventListener('click', () => openBackendPanel(null));
  $('#backend-test').addEventListener('click', testBackend);
  // A shortcut from PR #3: fill in Ollama on this same machine.
  $('#backend-localhost')?.addEventListener('click', () => {
    $('#backend-select').value = 'ollama';
    $('#backend-url').value = 'http://127.0.0.1:11434/v1';
    $('#backend-model-field').hidden = true;
  });
  // A different server means a different model list; the old one is stale.
  $('#backend-select').addEventListener('change', () => { $('#backend-model-field').hidden = true; });
  $('#backend-url').addEventListener('input', () => { $('#backend-model-field').hidden = true; });

  $('#backend-close').addEventListener('click', () => { modal.hidden = true; });
  modal.addEventListener('click', (e) => { if (e.target === modal) modal.hidden = true; });
  document.addEventListener('keydown', (e) => {
    if (e.key === 'Escape' && !modal.hidden) modal.hidden = true;
  });

  $('#backend-save').addEventListener('click', async () => {
    const saved = await saveBackend();
    // In the wizard, Next moves on instead; only the panel closes itself.
    if (saved === 'saved' && !$('#backend-modal').hidden) setTimeout(() => { modal.hidden = true; }, 1500);
  });

  initFeatureSetup();
}

/**
 * Save the LLM server choice. Returns 'saved', 'restart' (saved, restart
 * recommended) or null when nothing was saved. Shared by the panel's Save
 * button and the wizard's Next.
 */
export async function saveBackend() {
  const backend = $('#backend-select').value;
  const base_url = $('#backend-url').value.trim();

  if (!base_url && backend !== 'mock') {
    backendMessage('Enter the address of your LLM server.');
    return null;
  }
  // Saving an address nobody has tested would take generation down for
  // everyone on a typo, so Save tests first when the list is not showing.
  if ($('#backend-model-field').hidden && !(await testBackend())) return null;
  const model = $('#backend-model-field').hidden ? null : $('#backend-model').value;

  try {
    const res = await fetch('/api/admin/models/backend', {
      method: 'POST',
      headers: { 'content-type': 'application/json' },
      body: JSON.stringify({ backend, base_url, model }),
    });
    const body = await res.json().catch(() => ({}));
    if (!res.ok) {
      backendMessage(body.message || `Failed (${res.status})`);
      return null;
    }
    $('#backend-modal').dataset.currentModel = body.model || '';
    backendMessage(
      body.restart_recommended
        ? `Saved. Generation now uses ${backend}. Restart PromptForge once so idle offload and picture reading follow too.`
        : `Saved${model ? ` — default model ${model}` : ''}.`,
      'ok'
    );
    return body.restart_recommended ? 'restart' : 'saved';
  } catch (e) {
    backendMessage(`Failed — ${e.message}`);
    return null;
  }
}
