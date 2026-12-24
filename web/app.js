// PromptForge frontend.
//
// The hard rule this file exists to honour: nothing here names a model.
// Selectors, badges, templates, quality presets, counters and button labels
// all derive from GET /api/models. Adding a model to config/models.yaml plus
// a prompt file and a template file must require no change in this file.
//
// Translation is deliberately NOT threaded through this file. web/i18n.js
// runs a MutationObserver over the document, so every string here and in the
// templates is translated where it lands rather than at the site that writes
// it — which is why adding two languages changed four lines below and nothing
// else. See that file for what it will not translate and why.
//
// The code is in web/app/, one file per part of the page. This file starts it,
// and passes on the helpers scripts/test-app.mjs checks.
import { boot } from './app/wizard.js';

export {
  SERVER_UNREACHABLE, cardLabel, comfyLine, doingLabel, formatCountdown, gb, jobsByUser,
  lastSeenLabel, loadedLabel, offloadView, presenceRows, queueNote, reservationValue, residentLine,
  shortModel, statusView,
} from './app/status.js';
export { presetForModel } from './app/core.js';
export { promptSegments, shownSegments } from './app/references.js';
export { clampDuration } from './app/frames-and-layout.js';
export { chatModelGroups, chatModelNote, citationParts, daysUntilSwept } from './app/chat.js';
export { promptLlmState } from './app/llm-picker.js';
export { stripPrefix } from './app/library.js';
export { formatElapsed } from './app/generate.js';
export { analysisValidate, tagForModel } from './app/analysis.js';

boot().catch((err) => {
  document.body.insertAdjacentHTML(
    'afterbegin',
    `<div class="error-box" style="margin:24px">Frontend failed to start: ${err.message}</div>`
  );
});
