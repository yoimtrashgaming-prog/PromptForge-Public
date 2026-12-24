// Wiring every tab together once the page has loaded, and running inside ComfyUI.
import { loadAccount, PREFS, rawFetch, refreshPermissions, replacePrefs } from './account.js';
import { analysisSetFile, initAnalysis, referenceReadEl } from './analysis.js';
import { loadBenchmarks, loadSharedImages, wireSharedAdd, wireSharedDetail } from './boards.js';
import { collectControls, rebuildModelSelect, selectModel } from './builder.js';
import { addChatPictures, paintChatRenderBtn, wireRender } from './chat.js';
import {
  $, $$, copyText, currentModel, currentType, EMBED, generating, history, lastResult, modelsOfType, promptStyle,
  REGISTRY, setCurrentType, setGenerating, setHistory, setLastResult, setRegistry, story, toast,
} from './core.js';
import { wireEdit } from './edit.js';
import {
  clearOutput, clearSessionHistory, createGenProgress, flagTab, recordSessionPrompt,
  renderSessionHistory, showResult, stampElapsed, updateActionButtons,
} from './generate.js';
import {
  editingBlockId, openSysPrompt, paintSysPromptCount, refreshLibrary, refreshSystemPrompts,
  segmentEl, setupHistory, SYSPROMPT_DEFAULT_ID, USER_HEADER,
} from './library.js';
import { finishAway, loadWork, setRunning, startKeeping } from './keep.js';
import { initChat, initPromptLlm, wireLlmNotes } from './llm-picker.js';
import { analyzeReference, closeReadback, promptSegments, REFANALYSIS, shownSegments } from './references.js';
import {
  initCards, initKeepAlive, initOffload, paintOffload, refreshStatus, setGenerateEnabled, togglePeople,
} from './status.js';
import { showPart, wireStory } from './story.js';
import { maybeOfferTour, refreshSystem, SYS_POLL_MS } from './tour-and-usage.js';
import { openLoraTab, wireCaptionView } from './training.js';

function openTopMenu(open) {
  $('#topmenu').classList.toggle('open', open);
  $('#btn-topmenu').setAttribute('aria-expanded', String(open));
}

export async function init() {
  setRegistry(await fetch('/api/models').then((r) => r.json()));
  paintChatRenderBtn();

  $('#model-select').addEventListener('change', (e) => selectModel(e.target.value));

  wireCaptionView();

  // A type with no model on this server is a dead button: hidden rather than
  // shown and greyed out. REGISTRY is fetched at the top of init.
  for (const btn of $$('#type-toggle button')) {
    btn.hidden = !modelsOfType(btn.dataset.type).length;
  }

  for (const btn of $$('#type-toggle button')) {
    btn.addEventListener('click', async () => {
      $$('#type-toggle button').forEach((b) => b.classList.toggle('active', b === btn));
      setCurrentType(btn.dataset.type);
      const first = rebuildModelSelect();
      await selectModel(first);
    });
  }



  for (const tab of $$('.main-tab')) {
    tab.addEventListener('click', () => {
      // Loaded on first open rather than at boot: four sheets is four fetches
      // and 50 KB nobody who never opens this tab should pay for.
      if (tab.dataset.tab === 'bench') loadBenchmarks();
      // Same reasoning, and one more: the pinboard is shared, so what somebody
      // else put up since this tab was last opened matters. Re-fetched on every
      // open rather than cached like the sheets, which are files in the repo.
      if (tab.dataset.tab === 'shared') loadSharedImages({ force: true });
      if (tab.dataset.tab === 'lora') openLoraTab();
      $$('.main-tab').forEach((t) => t.classList.toggle('active', t === tab));
      $$('.tab-panel').forEach((p) =>
        p.classList.toggle('active', p.id === `panel-${tab.dataset.tab}`)
      );
    });
  }

  $('#btn-copy-all').addEventListener('click', () => {
    if (!lastResult) return;
    // What is on screen, so in Simple this is the one assembled prompt.
    const shown = shownSegments(lastResult, currentModel, promptStyle);
    const kept = promptSegments(shown, currentModel);
    copyText(
      kept.map((s) => s.body).join('\n\n'),
      shown !== lastResult.segments
        ? 'Simple prompt copied'
        : `Prompt copied — ${kept.length} of ${lastResult.segments.length} segments`
    );
  });

  $('#btn-download').addEventListener('click', () => {
    if (!lastResult) return;
    const text = lastResult.segments.map((s) => `${s.label}\n${s.body}`).join('\n\n');
    const url = URL.createObjectURL(new Blob([text], { type: 'text/plain' }));
    const a = document.createElement('a');
    a.href = url;
    a.download = `${currentModel.key}-prompt.txt`;
    a.click();
    URL.revokeObjectURL(url);
  });

  $('#btn-clear').addEventListener('click', () => {
    setHistory([]);
    clearOutput(`No prompt yet for ${currentModel.label}`);
  });

  // The read-back panel's own two controls. Wired here with the rest of the
  // static chrome rather than per card, because the panel is one shared
  // surface however many references there are.
  $('#btn-refanalysis-close')?.addEventListener('click', closeReadback);
  $('#btn-refanalysis-again')?.addEventListener('click', () => {
    if (REFANALYSIS.open) analyzeReference(REFANALYSIS.open);
  });

  $('#btn-save').addEventListener('click', async () => {
    if (!lastResult) return;
    const brief = $('[data-bind="brief"]')?.value ?? '';
    const suggested = brief.trim().slice(0, 60);
    const title = prompt('Save as:', suggested);
    if (title === null) return;   // cancelled
    const r = await fetch('/api/library', {
      method: 'POST',
      headers: { 'content-type': 'application/json', ...USER_HEADER },
      body: JSON.stringify({
        title,
        model: currentModel.key,
        brief,
        segments: lastResult.segments,
      }),
    });
    const body = await r.json().catch(() => ({}));
    toast(r.ok ? 'Saved to library' : body.message ?? 'Save failed');
    if (r.ok) refreshLibrary();
  });

  $('#btn-library-refresh').addEventListener('click', refreshLibrary);
  setupHistory();

  // ── system prompts ──
  $('#btn-sysprompt-new')?.addEventListener('click', () => openSysPrompt(null, true));
  // Manage opens the same modal on nothing, which is where the group's list
  // lives — one surface for writing and for reading everyone else's.
  $('#btn-sysprompt-manage')?.addEventListener('click', () => openSysPrompt(null, true));

  // ── dropping a .txt or .md in ──
  //
  // A prompt file usually already exists as a file. Reading it in the browser
  // rather than uploading it: nothing about this needs to reach the server
  // until Save, and a file endpoint would be a second way in for no gain.
  const drop = $('#sysprompt-drop');
  const hint = $('#sysprompt-drop-hint');
  const readIntoBox = async (file) => {
    if (!file) return;
    const ok = /\.(txt|md|markdown)$/i.test(file.name) || /^text\//.test(file.type);
    if (!ok) return toast('Drop a .txt or .md file');
    // A prompt file is text; a 40k cap server-side, so anything wildly larger
    // is a mistake worth naming before it is pasted into the box.
    if (file.size > 200000) return toast('That file is far larger than a prompt file — check it first');
    $('#sysprompt-body').value = await file.text();
    if (!$('#sysprompt-title').value) {
      $('#sysprompt-title').value = file.name.replace(/\.(txt|md|markdown)$/i, '');
    }
    paintSysPromptCount();
    toast(`Loaded ${file.name}`);
  };
  if (drop) {
    for (const ev of ['dragenter', 'dragover']) {
      drop.addEventListener(ev, (e) => {
        e.preventDefault();
        drop.classList.add('dragging');
        if (hint) hint.classList.add('show');
      });
    }
    for (const ev of ['dragleave', 'drop']) {
      drop.addEventListener(ev, (e) => {
        e.preventDefault();
        drop.classList.remove('dragging');
        if (hint) hint.classList.remove('show');
      });
    }
    drop.addEventListener('drop', (e) => readIntoBox(e.dataTransfer?.files?.[0]));
  }
  $('#sysprompt-file-pick')?.addEventListener('click', () => $('#sysprompt-file').click());
  $('#sysprompt-file')?.addEventListener('change', (e) => {
    readIntoBox(e.target.files?.[0]);
    e.target.value = '';
  });
  $('#sysprompt-close')?.addEventListener('click', () => { $('#sysprompt-modal').hidden = true; });
  $('#sysprompt-body')?.addEventListener('input', paintSysPromptCount);

  // Switching one on is a preference, saved immediately: the alternative is a
  // Save button on a panel that has one control, and a control that looks
  // applied but is not is the failure this whole file avoids elsewhere.
  $('#sysprompt-active')?.addEventListener('change', async (e) => {
    // Picking the group default stores nothing, so a later change of default
    // reaches this person too; Base is stored as "base" because it is now a
    // deliberate choice rather than the absence of one.
    // Only this model goes out: another tab may have changed the others.
    const pick = e.target.value && e.target.value !== SYSPROMPT_DEFAULT_ID ? e.target.value : null;
    const r = await rawFetch('/api/account', {
      method: 'POST',
      headers: { 'content-type': 'application/json' },
      body: JSON.stringify({ preferences: { system_prompts: { [currentModel.key]: pick } } }),
    });
    const data = await r.json().catch(() => ({}));
    if (r.ok) {
      replacePrefs(data.preferences ?? PREFS);
      toast(
        e.target.value === 'base' ? 'Back to the shipped prompt'
          : e.target.value === SYSPROMPT_DEFAULT_ID ? 'Following the group default'
            : 'Your pick is on for this model'
      );
      refreshSystemPrompts();
    } else {
      toast(data.message ?? 'Could not switch it');
    }
    refreshSystemPrompts();
  });

  $('#sysprompt-load-shipped')?.addEventListener('click', async () => {
    // The first ticked model, or the tab you are on. A block for several
    // models has to start from one of them, and the one being looked at is
    // the least surprising choice.
    const key =
      $('#sysprompt-models').querySelector('input:checked')?.value ?? currentModel?.key;
    const r = await fetch(`/api/system-prompts?shipped=${encodeURIComponent(key)}`, { headers: USER_HEADER });
    const data = await r.json().catch(() => ({}));
    if (!r.ok) return toast(data.message ?? 'Could not read the shipped prompt');
    $('#sysprompt-body').value = data.body ?? '';
    paintSysPromptCount();
  });

  $('#sysprompt-save')?.addEventListener('click', async () => {
    const out = $('#sysprompt-message');
    const r = await fetch('/api/system-prompts', {
      method: 'POST',
      headers: { 'content-type': 'application/json', ...USER_HEADER },
      body: JSON.stringify({
        id: editingBlockId ?? undefined,
        title: $('#sysprompt-title').value,
        models: [...$('#sysprompt-models').querySelectorAll('input:checked')].map((b) => b.value),
        body: $('#sysprompt-body').value,
      }),
    });
    const data = await r.json().catch(() => ({}));
    if (!r.ok) {
      out.hidden = false;
      out.textContent = data.message ?? `Something went wrong (${r.status}).`;
      return;
    }
    $('#sysprompt-modal').hidden = true;
    toast(editingBlockId ? 'Saved' : 'Written — switch it on above to use it');
    refreshSystemPrompts();
  });
  $('#btn-session-clear').addEventListener('click', () => {
    clearSessionHistory();
    toast('Session history cleared');
  });
  renderSessionHistory();
  wireRender();
  wireEdit();
  wireLlmNotes();
  // Wired at boot; the grid they feed is fetched on first open of the tab.
  // Wiring on demand would make the listeners depend on having visited the
  // tab, which is the kind of ordering bug that only shows up for whoever
  // opens the app straight onto a different one.
  wireSharedAdd();
  wireSharedDetail();

  // Refine edits the draft on screen. It used to append the request to the
  // brief and regenerate, so the model never saw what it had written and
  // "change shot 4" came back as a whole new prompt (a user, 12 Oct 2026).
  // Now it is the second pass with the person's request as the instruction.
  $('#btn-refine').addEventListener('click', () => {
    const instruction = $('#refine-input').value.trim();
    if (!instruction) return toast('Say what to change');
    reviseDraft(instruction).then((ok) => {
      if (ok) $('#refine-input').value = '';
    });
  });
  $('#refine-input').addEventListener('keydown', (e) => {
    if (e.key === 'Enter' && !$('#btn-refine').disabled) $('#btn-refine').click();
  });

  // The second pass: the draft handed back with the brief, and an edit asked
  // for. With an instruction it is Refine - one named change, the rest kept.
  // Resolves true when the output was replaced.
  async function reviseDraft(instruction = null, { storyAt = 0 } = {}) {
    // A story part is written from the part before it, whatever is on screen.
    const from = storyAt ? story?.parts[storyAt - 1] : lastResult;
    if (!from?.segments?.length || !currentModel || generating) return false;
    const target = currentModel;
    const tale = story;
    const label = storyAt ? `Part ${storyAt + 1}` : instruction ? 'The refine' : 'The second pass';
    const mount = $('#output-mount');
    const abort = new AbortController();
    const note = createGenProgress(currentModel, () => abort.abort());
    mount.appendChild(note.el);
    // Generate, Clear and Undo wait for it: each would wipe the line that
    // says it is running, and then have its own result replaced.
    setGenerating(true);
    setRunning({ key: target.key, el: note.el, revising: true });
    setGenerateEnabled(false);
    updateActionButtons();
    const doing = storyAt ? `Writing part ${storyAt + 1}…` : instruction ? 'Making that change…' : 'Re-reading and revising…';
    note.say(doing);
    try {
      const res = await fetch('/api/revise', {
        method: 'POST',
        headers: { 'content-type': 'application/json' },
        signal: abort.signal,
        body: JSON.stringify({
          model: currentModel.key,
          brief: $('[data-bind="brief"]', $('#builder-mount'))?.value ?? '',
          controls: {
            ...collectControls(),
            // The reading THIS draft was written from, so the second pass
            // gets the reference as text and the pictures stay off the wire.
            // Off lastResult and not off the live variable, for the same
            // reason `segments` is: the person may have undone back to an
            // older draft, and that draft's reading is the one to judge it
            // against. See a user's workflow — a revision pass that has lost
            // the visual evidence is the pass that replaces a described pose
            // with "the pose in the reference".
            ...(from.referenceRead
              ? { reference_analysis: from.referenceRead, reference_analysis_identity: from.referenceIdentity ?? '' }
              : {}),
          },
          // What is ON SCREEN, which is what the person is judging - they may
          // have loaded this from session history or undone back to it.
          segments: from.segments,
          ...(instruction ? { instruction } : {}),
          ...(storyAt ? {
            continue: true,
            story: { idea: story.idea, beats: story.beats, at: storyAt, open: story.open === true, first: story.parts[0]?.segments ?? [] },
          } : {}),
        }),
      });
      if (!res.ok) {
        const err = await res.json().catch(() => ({ message: `HTTP ${res.status}` }));
        note.remove();
        toast(err.message ?? `${label} failed.`);
        return false;
      }
      const reader = res.body.getReader();
      const dec = new TextDecoder();
      let buf = '';
      let done = null;
      let failed = null;
      const warnings = [];
      for (;;) {
        const { value, done: finished } = await reader.read();
        if (finished) break;
        buf += dec.decode(value, { stream: true });
        const frames = buf.split('\n\n');
        buf = frames.pop() ?? '';
        for (const frame of frames) {
          const ev = frame.match(/^event: (.+)\ndata: ([\s\S]+)$/m);
          if (!ev) continue;
          if (ev[1] === 'done') done = JSON.parse(ev[2]);
          else if (ev[1] === 'error') failed = JSON.parse(ev[2]);
          else if (ev[1] === 'warning') warnings.push(JSON.parse(ev[2]).message);
          else if (ev[1] === 'queued') note.say(`Waiting — ${JSON.parse(ev[2]).position || 0} ahead of you`);
          else if (ev[1] === 'status' && JSON.parse(ev[2]).state === 'revising') note.say(doing);
        }
      }
      const took = note.elapsed();
      note.remove();
      if (failed) {
        flagTab('error');
        toast(failed.message ?? `${label} failed.`);
        return false;
      }
      flagTab('done');
      if (!done?.segments?.length) {
        toast(`${label} returned nothing. Your prompt is unchanged.`);
        return false;
      }
      const next = {
        segments: done.segments,
        model: target.key,
        ms: took,
        // Only the reading the server verified against the CURRENT pictures.
        // Empty clears one it refused, so a later revision cannot bring a
        // removed picture's reading back.
        referenceRead: done.reference_analysis ?? '',
        referenceIdentity: done.reference_analysis_identity ?? '',
        simple: done.simple_prompt ?? null,
      };
      // Another model is on screen now: this lands under its own.
      if (currentModel !== target) {
        finishAway(target.key, next, { story: tale, at: storyAt || (tale?.at ?? 0), undo: !storyAt });
        toast(`${label} for ${target.label} is ready`, 4000);
        return false;
      }
      if (storyAt) {
        // A part, not a replacement for the one it follows. Undo belongs to a
        // part, so it starts empty on the new one.
        if (!story) return false;
        next.sessionId = recordSessionPrompt({
          model: currentModel.key,
          brief: `Part ${storyAt + 1}: ${story.beats[storyAt]}`,
          segments: next.segments,
          simple: next.simple,
        });
        story.parts[storyAt] = next;
        showPart(storyAt);
        if (warnings[0]) toast(warnings[0]);
        return true;
      }
      // Undoable, like every other thing that replaces the output. A second
      // pass is a whole extra generation, so it gets its own time rather than
      // the first pass's.
      history.push(lastResult);
      setLastResult(next);
      showResult(next);
      toast(
        done.changed
          ? `${instruction ? 'Changed' : 'Revised'} ${done.changed} segment${done.changed === 1 ? '' : 's'}`
          : 'The model read it back and left it as it was'
      );
      return true;
    } catch (err) {
      note.remove();
      toast(abort.signal.aborted
        ? 'Stopped. Your prompt is unchanged.'
        : `${label} failed (${err.message}). Your prompt is unchanged.`);
      return false;
    } finally {
      setRunning(null);
      setGenerating(false);
      setGenerateEnabled(true);
      updateActionButtons();
      refreshStatus();
    }
  }
  $('#btn-second-pass').addEventListener('click', () => reviseDraft());
  wireStory((at) => reviseDraft(null, { storyAt: at }));
  $('#btn-part-prev').addEventListener('click', () => story && showPart(story.at - 1));
  $('#btn-part-next').addEventListener('click', () => story && showPart(story.at + 1));

  $('#btn-undo').addEventListener('click', () => {
    const prev = history.pop();
    if (!prev) return;
    setLastResult(prev);
    const mount = $('#output-mount');
    mount.innerHTML = '';
    for (const seg of shownSegments(prev, currentModel, promptStyle)) {
      mount.appendChild(segmentEl(currentModel, seg));
    }
    // The reading that produced this draft comes back with it. A panel that
    // showed the wrong run's reading would be worse than showing none.
    if (prev.referenceRead) mount.prepend(referenceReadEl(prev.referenceRead));
    // Undefined on anything restored from session history, which was recorded
    // before this existed and carries no time. stampElapsed leaves the header
    // alone rather than printing "NaNs".
    stampElapsed(mount, prev.ms);
    updateActionButtons();
    toast('Reverted');
  });

  // Active users. The handle is always there; the panel opens over the app
  // rather than resizing it, so nothing reflows when it appears.
  $('#people-tab')?.addEventListener('click', () => togglePeople());
  $('#people-close')?.addEventListener('click', () => togglePeople(false));
  // Escape closes it, like the modals. Not a backdrop click — there is no
  // backdrop, and the panel is meant to be readable while you keep working.
  document.addEventListener('keydown', (e) => {
    if (e.key === 'Escape' && !$('#people-panel')?.hidden) togglePeople(false);
  });

  // The header menu. Warm up keeps it open, so its "Warming..." is seen.
  // The tour opens it for its own stops, so the tour's clicks are left alone.
  $('#btn-topmenu').addEventListener('click', () => openTopMenu(!$('#topmenu').classList.contains('open')));
  document.addEventListener('click', (e) => {
    if (e.target.closest('#btn-topmenu, #btn-warmup, .tour-bubble, .tour-shield')) return;
    openTopMenu(false);
  });
  document.addEventListener('keydown', (e) => {
    if (e.key !== 'Escape' || !$('#topmenu').classList.contains('open')) return;
    openTopMenu(false);
    $('#btn-topmenu').focus();
  });

  $('#btn-warmup').addEventListener('click', async (e) => {
    const btn = e.currentTarget;
    const label = btn.textContent;
    btn.disabled = true;
    btn.textContent = 'Warming…';
    try {
      // The model on screen, so the server can resolve the same LLM the next
      // generate will use rather than the deployment default.
      const res = await fetch('/api/warmup', {
        method: 'POST',
        headers: { 'content-type': 'application/json' },
        body: JSON.stringify({ model: currentModel?.key ?? null }),
      });
      const body = await res.json().catch(() => ({}));
      if (!res.ok || body.ok === false) {
        toast(body.detail ? `Warm up failed — ${body.detail}` : 'Warm up failed');
      } else if (body.warmed) {
        toast(`Model ready in ${body.seconds}s`);
      } else {
        // llama.cpp and vLLM load at server start, and mock loads nothing.
        toast(body.detail ?? 'Nothing to warm up');
      }
    } catch (err) {
      toast(`Warm up failed — ${err.message}`);
    } finally {
      btn.disabled = false;
      btn.textContent = label;
      refreshStatus();
    }
  });

  $('#btn-reload-prompts').addEventListener('click', async () => {
    const res = await fetch('/api/prompts/reload', {
      method: 'POST',
      headers: { 'x-promptforge-user': 'owner' },
    });
    const body = await res.json().catch(() => ({}));
    toast(res.ok ? `Reloaded ${body.count} prompts` : body.message ?? 'Reload refused');
  });

  // Before the first paint: rebuildModelSelect() reads PREFS, so loading it
  // afterwards would mean the saved default only applied on the second render.
  await loadAccount();

  // The saved default carries its own group. Opening on a video model means
  // opening on the Video tab, or the preference could only ever apply to
  // image models — currentType starts at 'image'.
  const preferred = REGISTRY.models.find((m) => m.key === PREFS?.default_model);
  // A reload lands where the last page left off; a new tab on the default.
  const back = loadWork();
  if (back ?? preferred) setCurrentType((back ?? preferred).type);
  $$('#type-toggle button').forEach((b) => b.classList.toggle('active', b.dataset.type === currentType));

  const first = rebuildModelSelect();
  // The builder draws from what the first status brings (picture limits, Auto
  // detect, Second pass), and a reload can open on H3 with a prompt already
  // there. A slow server does not hold the page up for long.
  await Promise.race([refreshStatus().catch(() => {}), new Promise((r) => setTimeout(r, 1500))]);
  await selectModel(first);
  startKeeping();

  // Tab 3 is independent of the model registry, and a tagger backend that is
  // missing must not stop Tab 1 loading — so its failure is swallowed here
  // and reported inside its own tab.
  initAnalysis().catch((err) => console.error('image analysis failed to init', err));

  // Same treatment for the same reason: chat is a whole tab, and a failure
  // in it must not stop Tab 1 from loading.
  initPromptLlm();
  initOffload();
  initKeepAlive();
  // Ctrl+Enter anywhere in the builder presses Generate, the button on screen.
  // Not Layout JSON's pair: there it would have to guess which step was meant.
  $('#builder-mount').addEventListener('keydown', (e) => {
    if (e.key !== 'Enter' || !(e.ctrlKey || e.metaKey) || e.defaultPrevented) return;
    const gen = $('#builder-mount [data-bind="generate"]');
    if (!gen || gen.disabled || !gen.offsetParent) return;
    e.preventDefault();
    gen.click();
  });
  initCards();

  try {
    initChat();
  } catch (err) {
    console.error('chat failed to init', err);
  }

  refreshLibrary();
  refreshStatus();
  setInterval(refreshStatus, 10000);
  setInterval(refreshPermissions, 10000);
  // Live enough to watch a generation land on the card.
  refreshSystem();
  setInterval(refreshSystem, SYS_POLL_MS);
  // The countdown between polls. Cheap — it reads one number and writes one
  // string — and it is what makes the topbar timer move rather than lurch
  // ten seconds at a time.
  setInterval(paintOffload, 1000);

  maybeOfferTour();
  setupEmbed();
}

/** Three short names, and the tab order the window reads left to right. */
function setupEmbed() {
  if (!EMBED) return;
  const names = { prompt: 'Prompt', chat: 'Chat', analysis: 'Analysis' };
  for (const [tab, name] of Object.entries(names)) {
    const button = $(`.main-tab[data-tab="${tab}"]`);
    if (button) button.textContent = name;
  }

  // The window's page is another origin, so the two talk by message. Only the
  // ComfyUI page that holds this window is listened to.
  const home = document.referrer ? new URL(document.referrer).origin : null;
  const tellHome = (message) => { if (home) window.parent.postMessage(message, home); };

  const send = document.createElement('button');
  send.className = 'primary';
  send.id = 'btn-send-comfy';
  send.textContent = 'Send to ComfyUI';
  send.disabled = true;
  $('#btn-copy-all').before(send);
  send.addEventListener('click', () => {
    if (!lastResult) return;
    // The same text Copy all takes, with the negative split off for its node.
    const kept = promptSegments(shownSegments(lastResult, currentModel, promptStyle), currentModel);
    const negative = kept.filter((s) => /negative/i.test(s.label));
    const positive = kept.filter((s) => !negative.includes(s));
    tellHome({
      type: 'promptforge-prompt',
      positive: positive.map((s) => s.body).join('\n\n'),
      negative: negative.map((s) => s.body).join('\n\n'),
    });
  });

  window.addEventListener('message', (e) => {
    if (e.source !== window.parent || e.origin !== home) return;
    if (e.data?.type === 'promptforge-sent') toast(e.data.text);
    if (e.data?.type === 'promptforge-image' && e.data.file instanceof File) takePictures([e.data.file]);
  });

  // A picture goes to the view that is open: Chat attaches it to the message,
  // anything else reads it in Analysis.
  const openView = () => ($('.main-tab.active')?.dataset.tab === 'chat' ? 'chat' : 'analysis');
  function takePictures(files) {
    const pictures = files.filter((f) => f.type.startsWith('image/'));
    if (!pictures.length) return;
    if (openView() === 'chat') return addChatPictures(pictures);
    $('.main-tab[data-tab="analysis"]')?.click();
    analysisSetFile(pictures[0]);
  }

  // ComfyUI's page cannot see a drag while it is over this one, so say so, and
  // which view it is for, then take a file here for the moment before its
  // drop label covers us.
  for (const type of ['dragenter', 'dragover']) {
    window.addEventListener(type, (e) => {
      e.preventDefault();
      tellHome({ type: 'promptforge-drag', view: openView() });
    });
  }
  window.addEventListener('drop', (e) => {
    // Chat's own drop handler ran first and has it already.
    if (e.defaultPrevented && openView() === 'chat') return;
    e.preventDefault();
    takePictures([...(e.dataTransfer?.files ?? [])]);
  });
  tellHome({ type: 'promptforge-ready' });
}
