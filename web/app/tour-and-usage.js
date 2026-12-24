// The guided tour, the tag database panel, and the hardware strip.
import { startTour } from '../tour.js';
import { applyIdentity, escHtml, fillAccountPanel, PREFS, rawFetch, replacePrefs } from './account.js';
import { $, $$, EMBED, toast } from './core.js';
import { clearSessionHistory } from './generate.js';
import { forgetWork } from './keep.js';

// ── Guided tour ──────────────────────────────────────────────
//
// Offered once per account, after sign-in, in a box of its own; either answer
// is saved as the `tour` preference so it is not asked again. The account
// panel starts it any time. The tour itself is web/tour.js, its stops
// web/tour-steps.js. Owner's design, 15 Oct 2026.

function saveTourState(state) {
  replacePrefs({ ...(PREFS ?? {}), tour: state });
  rawFetch('/api/account', {
    method: 'POST',
    headers: { 'content-type': 'application/json' },
    body: JSON.stringify({ preferences: { tour: state } }),
  }).catch(() => {
    // Quiet, like the other one-click preferences: the worst case is being
    // asked again next time.
  });
}

function runTour() {
  saveTourState('taken');
  startTour();
}

/** Ask once, after anything else that opens on sign-in has been dealt with. */
export function maybeOfferTour() {
  if (EMBED || PREFS?.tour !== 'unasked') return;
  const box = $('#tour-offer');
  const open = () => { box.hidden = false; };
  $('#tour-offer-yes').addEventListener('click', () => {
    box.hidden = true;
    runTour();
  });
  $('#tour-offer-no').addEventListener('click', () => {
    box.hidden = true;
    saveTourState('declined');
    toast('No problem. It stays in your account panel: Take the tour.', 4000);
  });

  // The setup wizard opens on a first run, after a fetch, so it may not be
  // up yet when this runs. Wait until no other box has been open for two
  // checks in a row, then ask. Gives up quietly if it never gets a clear
  // moment within ten minutes; the next sign-in asks again.
  let clear = 0;
  let tries = 0;
  const timer = setInterval(() => {
    tries += 1;
    const busy = $$('.modal-backdrop').some((m) => m !== box && !m.hidden);
    clear = busy ? 0 : clear + 1;
    if (clear >= 2) { clearInterval(timer); open(); }
    else if (tries > 600) clearInterval(timer);
  }, 1000);
}

export function initPasswordPanel() {
  const modal = $('#password-modal');
  const msg = $('#pw-message');
  const close = () => {
    modal.hidden = true;
    $('#password-form').reset();
    msg.hidden = true;
    $('#acct-message').hidden = true;
  };

  $('#whoami').addEventListener('click', () => {
    msg.hidden = true;
    $('#acct-message').hidden = true;
    modal.hidden = false;
    fillAccountPanel();
  });

  $('#acct-tour').addEventListener('click', () => {
    close();
    runTour();
  });

  $('#acct-save').addEventListener('click', async () => {
    const btn = $('#acct-save');
    const out = $('#acct-message');
    const show = (text, ok = false) => {
      out.hidden = false;
      out.textContent = text;
      out.classList.toggle('ok', ok);
    };
    btn.disabled = true;
    try {
      const wanted = {
        default_model: $('#acct-model').value,
        default_tagger: $('#acct-tagger').value,
        ...($('#acct-reference-analysis')
          ? { reference_analysis: $('#acct-reference-analysis').value }
          : {}),
        prompt_llm: $('#acct-prompt-llm')?.value ?? '',
        ...($('#acct-picture-llm') ? { picture_llm: $('#acct-picture-llm').value } : {}),
        // Number, not the string the input carries: the validator checks
        // typeof and would drop a string without saying why.
        ...($('#acct-chat-temp')
          ? { chat_temperature: Number($('#acct-chat-temp').value) }
          : {}),
        // Already applied on change — this is what makes it survive to
        // the next device, rather than living only in this browser's
        // localStorage cache.
        ...($('#acct-language') ? { language: $('#acct-language').value } : {}),
        // Already applied on change — saving is what carries them to the
        // next device rather than leaving them in this browser's cache.
        ...($('#acct-theme') ? { theme: $('#acct-theme').value } : {}),
        ...($('#acct-font') ? { font: $('#acct-font').value } : {}),
        ...($('#acct-textsize') ? { text_size: $('#acct-textsize').value } : {}),
        // Free text, and the server drops it rather than truncating when
        // it is too long — the textarea's maxLength is the same number,
        // so the only way to exceed it is by not using the textarea.
        ...($('#acct-instruction') ? { custom_instruction: $('#acct-instruction').value } : {}),
      };
      // Only what differs from what this panel opened on: a setting changed
      // meanwhile in another tab must not be put back by saving this one.
      const changed = Object.fromEntries(
        Object.entries(wanted).filter(([key, value]) => value !== (PREFS?.[key] ?? ''))
      );
      const res = await rawFetch('/api/account', {
        method: 'POST',
        headers: { 'content-type': 'application/json' },
        body: JSON.stringify({ display_name: $('#acct-display').value, preferences: changed }),
      });
      const data = await res.json().catch(() => ({}));
      if (!res.ok) return show(data.message ?? `Something went wrong (${res.status}).`);
      replacePrefs(data.preferences ?? PREFS);
      // The topbar carries the display name, so it has to follow immediately
      // rather than waiting for a reload.
      if (data.user) applyIdentity(data.user);
      show('Saved.', true);
      toast('Account updated');
    } catch (err) {
      show(`Could not reach the server — ${err.message}`);
    } finally {
      btn.disabled = false;
    }
  });

  $('#acct-signout').addEventListener('click', async () => {
    await rawFetch('/api/auth/logout', { method: 'POST' });
    // Before the reload, not after: the next person to sign in on this tab
    // must not inherit the last one's prompts.
    clearSessionHistory();
    await forgetWork();
    // A full reload rather than tearing the app down by hand: it guarantees
    // no previous user's output, library or model state is left on screen.
    location.reload();
  });
  $('#password-close').addEventListener('click', close);
  modal.addEventListener('click', (e) => { if (e.target === modal) close(); });
  document.addEventListener('keydown', (e) => {
    if (e.key === 'Escape' && !modal.hidden) close();
  });

  $('#password-form').addEventListener('submit', async (e) => {
    e.preventDefault();
    const current = $('#pw-current').value;
    const next = $('#pw-new').value;
    const confirmValue = $('#pw-confirm').value;

    const show = (text, ok = false) => {
      msg.hidden = false;
      msg.textContent = text;
      msg.classList.toggle('ok', ok);
    };

    // Caught here rather than at the server, which has no way to know the
    // second box exists.
    if (next !== confirmValue) return show('The two new passwords do not match.');

    const btn = $('#pw-submit');
    btn.disabled = true;
    try {
      const res = await rawFetch('/api/account/password', {
        method: 'POST',
        headers: { 'content-type': 'application/json' },
        body: JSON.stringify({ current_password: current, new_password: next }),
      });
      const data = await res.json().catch(() => ({}));
      if (!res.ok) return show(data.message ?? `Something went wrong (${res.status}).`);
      show('Password changed.', true);
      toast('Password changed');
      setTimeout(close, 900);
    } catch (err) {
      show(`Could not reach the server — ${err.message}`);
    } finally {
      btn.disabled = false;
    }
  });
}

/**
 * The tag database section of the admin panel.
 *
 * Text goes in with textContent throughout. The log lines come from a child
 * process reading a third-party CSV index, so they are no more ours than the
 * model output the error box already refuses to render as HTML.
 */
export async function refreshTagDb() {
  const summary = $('#tagdb-summary');
  if (!summary) return;
  try {
    const info = await fetch('/api/tags/info').then((r) => r.json());
    if (!info.loaded) {
      summary.textContent = info.error ?? 'No tag database. Press Update to build one.';
      return;
    }
    const age =
      info.age_days == null
        ? 'age unknown'
        : info.age_days === 0
          ? 'updated today'
          : `${info.age_days} day${info.age_days === 1 ? '' : 's'} old`;
    const stale = info.stale ? ` · older than ${info.stale_after_days} days` : '';
    summary.textContent = `${info.total_rows.toLocaleString()} tags · ${age}${stale}`;
    // Only a hint. Nothing is broken about a stale list — danbooru moves
    // slowly — so this nudges rather than warns.
    summary.classList.toggle('stale', Boolean(info.stale));
  } catch {
    summary.textContent = 'Could not read the tag database.';
  }
}

/** Server messages sometimes end in a full stop and sometimes do not. */
function sentence(text) {
  const t = String(text).trim();
  return /[.!?]$/.test(t) ? t : `${t}.`;
}

export function initTagDbPanel() {
  const btn = $('#btn-tagdb-update');
  const out = $('#tagdb-result');
  if (!btn) return;

  btn.addEventListener('click', async () => {
    // Two downloads, ~180,000 inserts and an index build. Measured at about
    // two seconds on this box, but it is a network call, so say something
    // immediately rather than leaving a dead button.
    btn.disabled = true;
    const label = btn.textContent;
    btn.textContent = 'Updating…';
    out.hidden = false;
    out.textContent = 'Downloading the tag lists… autocomplete is unavailable until this finishes.';
    try {
      const res = await fetch('/api/admin/tags/update', { method: 'POST' });
      const data = await res.json();
      if (res.ok && data.ok) {
        out.textContent = `Updated — ${data.tags.total_rows.toLocaleString()} tags in ${(data.took_ms / 1000).toFixed(1)}s.`;
      } else {
        out.textContent = `Update failed: ${sentence(data.message ?? res.status)} The previous tag database is still in place.`;
      }
    } catch (err) {
      out.textContent = `Update failed: ${sentence(err.message)} The previous tag database is still in place.`;
    } finally {
      btn.disabled = false;
      btn.textContent = label;
      refreshTagDb();
    }
  });
}
// ─────────────────────── Live host usage strip ───────────────────────
//
// CPU, RAM and VRAM across the top. On a box five people share and one GPU
// everybody queues for, "is something already hammering it" was answered by
// sshing in and running nvidia-smi; the queue panel says who holds the GPU,
// this says what the machine is doing — including the half PromptForge does
// not own, since ComfyUI shares the card.
//
// Its own 2s poll. The 10s /api/status one is right for backend health and
// wrong for something meant to read as live: a bar that steps once every ten
// seconds reads as broken rather than as calm.

export const SYS_POLL_MS = 2000;

/**
 * Bytes to a short human size, in BINARY units labelled the ordinary way.
 *
 * Decimal until 5 Sep 2026, which rendered a 32GB machine as "33.6GB" and had
 * the owner asking whether he had more RAM than he thought. Both sources here
 * report in binary — /proc/meminfo in kB that are really KiB, nvidia-smi in
 * MiB — so dividing by 1e9 inflated every figure by 7%.
 *
 * Labelled GB rather than GiB because that is what every OS tool calls it,
 * and a strip that said GiB would trade one confusing number for one
 * confusing unit. The remaining gap from the number on the box is real and
 * worth seeing: the kernel reserves some, and 31.3 of 32 is the truth.
 */
function shortBytes(n) {
  if (!Number.isFinite(n)) return '—';
  const K = 1024;
  if (n >= K ** 4) return `${(n / K ** 4).toFixed(1)}TB`;
  if (n >= K ** 3) return `${(n / K ** 3).toFixed(1)}GB`;
  if (n >= K ** 2) return `${Math.round(n / K ** 2)}MB`;
  return `${Math.round(n / K)}kB`;
}

/**
 * "Tesla P40" -> "P40", "Tesla V100-PCIE-32GB" -> "V100", "NVIDIA RTX A6000"
 * -> "A6000".
 *
 * nvidia-smi reports a full marketing name and there is no room for it in a
 * strip gauge. The model number is the part that identifies the card to
 * somebody standing in front of the machine; the vendor and the bus are not.
 * Falls back to the index when nothing recognisable is in there, so an
 * unfamiliar card still gets a distinct label rather than a blank one.
 */
function shortGpuName(g) {
  // Two digits minimum, not three: the card this box actually has is a P40.
  const m = String(g.name ?? '').match(/\b([A-Z]?\d{2,4}[A-Za-z]*)\b/);
  return m ? m[1] : `VRAM ${g.index}`;
}

/**
 * One gauge: a label, a reading, and a bar.
 *
 * The bar takes a `hot` class past 85% rather than a colour scale, because a
 * gradient invites reading precision into it that is not there — what matters
 * is "there is room" versus "there is not".
 */
function sysGauge(label, percent, detail, title, kind = '') {
  const p = Number.isFinite(percent) ? Math.max(0, Math.min(100, percent)) : null;
  return `
    <div class="sysgauge${p != null && p >= 85 ? ' hot' : ''}${kind ? ` ${kind}` : ''}"${title ? ` title="${escHtml(title)}"` : ''}>
      <span class="sysgauge-label">${escHtml(label)}</span>
      <span class="sysgauge-bar"><span style="width:${p ?? 0}%"></span></span>
      <span class="sysgauge-value">${p == null ? '—' : `${Math.round(p)}%`}</span>
      ${detail ? `<span class="sysgauge-detail">${escHtml(detail)}</span>` : ''}
    </div>`;
}

/** Where the gauges go. Built once, with the fold button beside it, so a repaint every 2s never takes the button away. */
function sysbarGauges(bar) {
  if (bar.firstElementChild) return bar.firstElementChild;
  const gauges = document.createElement('div');
  gauges.className = 'sysbar-gauges';
  const toggle = document.createElement('button');
  toggle.type = 'button';
  toggle.className = 'sysbar-toggle';
  const paint = (open) => {
    bar.classList.toggle('folded', !open);
    toggle.textContent = open ? 'Less ▴' : 'More ▾';
    toggle.setAttribute('aria-expanded', String(open));
  };
  toggle.addEventListener('click', () => {
    const open = bar.classList.contains('folded');
    localStorage.setItem('pf-sysbar-open', open ? '1' : '');
    paint(open);
  });
  paint(Boolean(localStorage.getItem('pf-sysbar-open')));
  bar.append(gauges, toggle);
  return gauges;
}

function paintSystem(data) {
  const bar = $('#sysbar');
  if (!bar) return;
  if (!data || data.disabled) {
    bar.hidden = true;
    return;
  }
  const parts = [];
  if (data.cpu) {
    parts.push(sysGauge('CPU', data.cpu.percent, `${data.cpu.cores} cores`, 'Host CPU across all cores'));
  }
  if (data.memory) {
    parts.push(
      sysGauge(
        'RAM',
        data.memory.percent,
        `${shortBytes(data.memory.used)} / ${shortBytes(data.memory.total)}`,
        'System memory in use. Read from MemAvailable, so the page cache is not counted against you.'
      )
    );
  }
  // One gauge per card, and NAMED when there is more than one.
  //
  // The plan is a P40 alongside a V100 for a while — not the matched pair the
  // old spec assumed — and with two different cards "VRAM 0" and "VRAM 1" make
  // you remember which is which. "P40" and "V100" do not. Single card stays
  // plain "VRAM", because naming it tells you nothing you did not know.
  for (const g of data.gpu ?? []) {
    const name = data.gpu.length > 1 ? shortGpuName(g) : 'VRAM';
    parts.push(
      sysGauge(
        name,
        g.percent,
        `${shortBytes(g.used)} / ${shortBytes(g.total)}`,
        `${g.name} — ${g.utilization}% busy${g.temperature != null ? `, ${g.temperature}°C` : ''}`,
        g.utilization >= 5 ? 'working' : ''
      )
    );
    parts.push(
      sysGauge(
        data.gpu.length > 1 ? `${shortGpuName(g)} busy` : 'GPU',
        g.utilization,
        g.temperature != null ? `${g.temperature}°C` : '',
        // Worth saying: the P40 is passively cooled and throttles, so a slow
        // generation and a hot card are the same story.
        `${g.name} compute utilisation`,
        'load'
      )
    );
  }
  if (!parts.length) {
    bar.hidden = true;
    return;
  }
  sysbarGauges(bar).innerHTML = parts.join('');
  bar.hidden = false;
}

export async function refreshSystem() {
  try {
    const res = await fetch('/api/system');
    if (!res.ok) return;
    paintSystem(await res.json());
  } catch {
    // A dropped poll is not worth a message. The strip holds its last reading
    // and the next tick corrects it.
  }
}
