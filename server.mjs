// PromptForge — entry point.
//
// node:http, no framework. This runs on one box for five friends; it does not
// need a routing abstraction. The one place genuine indirection exists is the
// LLM backend, because the migration path depends on it.
//
// This file is the front door: who may ask for what, which handler answers,
// and starting and stopping. The handlers are in server/app/.
import { createReadStream, existsSync, readFileSync, rmSync, statSync, writeFileSync } from 'node:fs';
import http from 'node:http';
import https from 'node:https';
import path from 'node:path';
import { chatContextFor } from './server/app/chat-context.mjs';
import {
  auth, benchmarks, bind, comfy, config, idleOffload, inferenceQueue, keyframeCache, llm, metrics,
  modelRequests, pictureCache, port, prompts, randomizer, registry, ROOT, search, sharedImages,
  storage, sysmon, taggers, tags, tlsPort, training, traits, version, weightLinks,
} from './server/app/context.mjs';
import { loadCaptionStyles, loadLoraTypes, publicLoraTypes, publicStyles } from './server/captions.mjs';
import { loadTlsCredentials } from './server/certs.mjs';
import * as chatPictures from './server/chatpictures.mjs';
import { readComfyMetadata } from './server/comfymeta.mjs';
import { chooseModel } from './server/llm.mjs';
import { validatePreferences } from './server/preferences.mjs';
import { grantFor, isOwner, mayAdmin, mayTrain, whoIs } from './server/app/access.mjs';
import {
  handleAdminBackend, handleAdminBenchmark, handleAdminCards, handleAdminComfySetup,
  handleAdminH3Guides, handleAdminKeepAlive, handleAdminNetwork, handleAdminQueueMove,
  handleAdminRequests, handleAdminTaggers, handleAdminTagsUpdate, handleAdminTraining,
  handleAdminTrainingSetup, handleAdminUnload, handleAdminUsage, handleAdminUsers,
} from './server/app/admin.mjs';
import {
  handleAnalyze, handleAnalyzeDescribe, handleCaption, handleMossAssist, handleReferenceAnalysis,
  handleReferenceReadback,
} from './server/app/analyze.mjs';
import { handleAuth, setSessionCookie } from './server/app/auth-routes.mjs';
import { chatFailures, chatsGenerating, chatStops, handleChat } from './server/app/chat.mjs';
import { handleEdit } from './server/app/edit.mjs';
import { handleGenerate } from './server/app/generate.mjs';
import { DIRECTOR_DOC, readBody, readRawBody, sendJSON, serveStatic } from './server/app/http.mjs';
import { resolveChatModel } from './server/app/llm-helpers.mjs';
import { handleCast, handlePeople } from './server/app/people.mjs';
import { handleReferenceScan } from './server/app/pictures.mjs';
import { attachTrainflowUpgrade, handleGrafanaProxy, handleTrainflowProxy } from './server/app/proxies.mjs';
import { handleAdminRender, handleRender } from './server/app/render.mjs';
import { handleRevise } from './server/app/revise.mjs';
import { handleStoryNext, handleStoryPlan } from './server/app/story.mjs';
import { handleStatus } from './server/app/status.mjs';

const MAINTENANCE_FILE = path.resolve(config.paths?.data ?? 'data', 'maintenance.txt');

/** The notice while the app is closed, or null when it is open. */
function maintenanceNotice() {
  try {
    return readFileSync(MAINTENANCE_FILE, 'utf8').trim() || 'PromptForge is closed for maintenance.';
  } catch {
    return null;
  }
}

function maintenancePage(notice) {
  const esc = (s) => s.replace(/[&<>"]/g, (c) => ({ '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;' })[c]);
  return `<!doctype html><html lang="en"><head><meta charset="utf-8">
<meta name="viewport" content="width=device-width, initial-scale=1"><title>PromptForge - closed</title>
<style>body{margin:0;min-height:100vh;display:grid;place-items:center;background:#15171c;color:#e6e6e6;
font:16px/1.5 system-ui,sans-serif;padding:16px;box-sizing:border-box}main{max-width:32rem;text-align:center}
h1{font-size:1.4rem;margin:0 0 .5rem}p{color:#a8adb8;margin:0}</style></head>
<body><main><h1>${esc(notice.split('\n')[0])}</h1><p>${esc(notice.split('\n').slice(1).join(' ') || 'Check back later.')}</p></main></body></html>`;
}

async function handleRequest(req, res) {
  // Parsed under its own guard. This sat bare above the try until 11 Sep
  // 2026, and `new URL` throws on a Host header it cannot read — so one
  // request carrying `Host: [bad` became an unhandled rejection and Node
  // exited, taking every generation in flight with it. Reproduced on a
  // throwaway server that day. The Host is only used as a base for parsing
  // the path, so a bad one is a bad request, not a reason to stop.
  let url;
  try {
    url = new URL(req.url, `http://${req.headers.host ?? 'localhost'}`);
  } catch {
    return sendJSON(res, 400, { error: 'bad_request', message: 'Unreadable request URL or Host header.' });
  }
  const { pathname } = url;

  // Count every request for Prometheus, before the route dispatch.
  metrics.incRequests(req.method, pathname);

  try {
    if (req.method === 'GET' && pathname === '/health') {
      return sendJSON(res, 200, { ok: true, service: 'promptforge', version: '2.0.0' });
    }

    // Closed for maintenance while data/maintenance.txt exists, 27 Sep 2026:
    // the owner asked for the app to be shut with a notice while the GPU is
    // busy overnight, reopening by itself when it is done, and for a
    // switch in the admin panel (POST /api/admin/maintenance). The file's text
    // is the notice; an overnight script can write and remove it too. Checked
    // per request, so neither direction needs a restart. /health stays up
    // above, so monitoring does not read this as an outage.
    //
    // The owner is let through, or there would be no way back to the switch.
    // What is closed is the page and the API: sign-in stays open, and so do
    // the static assets and /?owner, so a signed-out owner can still reach
    // the login screen. Anyone else signing in that way meets the API refusal.
    const notice = maintenanceNotice();
    const closedPath =
      (pathname.startsWith('/api/') && !pathname.startsWith('/api/auth/')) ||
      ((pathname === '/' || pathname === '/index.html') && !url.searchParams.has('owner'));
    const ownerHere = () => (auth.enabled ? Boolean(auth.identify(req)?.account?.is_owner) : isOwner(req));
    if (notice && closedPath && !ownerHere()) {
      if (pathname.startsWith('/api/')) {
        return sendJSON(res, 503, { error: 'maintenance', message: notice });
      }
      res.writeHead(503, { 'content-type': 'text/html; charset=utf-8', 'retry-after': '3600', 'cache-control': 'no-store' });
      return res.end(maintenancePage(notice));
    }

    // Sign-in, registration and "who am I" are the only API routes reachable
    // without a session — everything else below the gate needs one.
    if (pathname.startsWith('/api/auth/')) {
      return await handleAuth(req, res, pathname);
    }

    // ── the gate ──
    //
    // The owner asked for the whole app behind login, so this is a blanket
    // refusal on /api/ rather than a check bolted onto the handful of routes
    // that touch user data. A route added later is gated by default, which is
    // the correct direction for that mistake to fail in.
    //
    // Static files are deliberately NOT gated: the login screen is served by
    // the same index.html as the app, and it cannot render without its own
    // CSS and JS. The API is the boundary, not the asset list.
    if (auth.enabled && pathname.startsWith('/api/')) {
      const session = auth.identify(req);
      if (!session) {
        return sendJSON(res, 401, {
          error: 'unauthenticated',
          message: 'Sign in to use PromptForge.',
        });
      }
      req.user = session.account;
    }

    // Grafana, passed through for the OWNER only (22 Sep 2026, the owner's
    // call: monitoring is admin information). Not under /api/, so the gate
    // above does not cover it and it checks the session itself. Grafana runs
    // with anonymous view-only access, which is safe only because this is the
    // one way to it from off the machine - compose binds its own port to
    // 127.0.0.1.
    // TrainFlow, on the same terms as Grafana below: not under /api/, because
    // it serves raw HTML/CSS/JS rather than JSON, so the admin gate does not
    // cover it and the session is checked here. The owner, or an account
    // holding the `train` grant (26 Sep 2026) - see mayTrain. TrainFlow takes
    // any path on the box, so grant it only once TrainFlow runs as a user that
    // cannot reach anything else.
    if (pathname === '/trainflow' || pathname.startsWith('/trainflow/')) {
      if (auth.enabled) {
        const session = auth.identify(req);
        if (!session) return sendJSON(res, 401, { error: 'unauthenticated', message: 'Sign in to use PromptForge.' });
        req.user = session.account;
      }
      if (!mayTrain(req)) {
        return sendJSON(res, 403, { error: 'forbidden', message: 'LoRA training needs the "train" permission, which the owner grants per account.' });
      }
      // The iframe's src carries the trailing slash so that the document's
      // relative src/href resolve inside /trainflow/; a bare /trainflow typed
      // by hand would otherwise resolve them against the site root.
      if (pathname === '/trainflow') {
        res.writeHead(302, { location: '/trainflow/' });
        return res.end();
      }
      return await handleTrainflowProxy(req, res, url);
    }

    if (pathname === '/grafana' || pathname.startsWith('/grafana/')) {
      if (auth.enabled) {
        const session = auth.identify(req);
        if (!session) return sendJSON(res, 401, { error: 'unauthenticated', message: 'Sign in to use PromptForge.' });
        req.user = session.account;
      }
      if (!isOwner(req)) {
        return sendJSON(res, 403, { error: 'forbidden', message: 'Monitoring is for the owner of this server.' });
      }
      return await handleGrafanaProxy(req, res, url);
    }

    // Everything about your own account. Deliberately not under /api/auth/,
    // which is exempt from the gate above — these all require a session.
    if (pathname === '/api/account' && (req.method === 'GET' || req.method === 'POST')) {
      const who = whoIs(req);
      if (req.method === 'POST') {
        const body = await readBody(req, 64 * 1024);
        if (body.display_name !== undefined && auth.enabled) {
          auth.updateDisplayName(who, body.display_name);
        }
        if (body.preferences && typeof body.preferences === 'object') {
          storage.setPrefs(
            who,
            // Live, so a preference naming a model or tagger that has since
            // been removed from config is refused rather than stored.
            await validatePreferences(body.preferences, { registry, taggers, llm })
          );
        }
      }
      return sendJSON(res, 200, {
        user: auth.enabled ? auth.publicAccount(auth.readAccount(who)) : { username: who },
        preferences: storage.getPrefs(who),
      });
    }

    if (req.method === 'POST' && pathname === '/api/account/password') {
      if (!auth.enabled) {
        return sendJSON(res, 404, {
          error: 'auth_disabled',
          message: 'Accounts are disabled on this server.',
        });
      }
      const body = await readBody(req, 64 * 1024);
      const { user, token } = await auth.changePassword(whoIs(req), {
        current_password: body.current_password,
        new_password: body.new_password,
      });
      setSessionCookie(res, token, req);
      return sendJSON(res, 200, { user });
    }

    if (pathname.startsWith('/api/admin/')) {
      if (!mayAdmin(req, pathname)) {
        const needed = grantFor(pathname);
        return sendJSON(res, 403, {
          error: 'forbidden',
          // Naming the permission matters: "restricted to the owner" is a
          // dead end, "you have not been given this" is something the person
          // can act on by asking.
          message: needed
            ? `That needs the "${needed}" permission, which the owner grants per account.`
            : 'The admin surface is restricted to the owner.',
        });
      }
      if (pathname.startsWith('/api/admin/users')) {
        return await handleAdminUsers(req, res, pathname);
      }
      // The maintenance switch. Owner-only: absent from ADMIN_GRANTS.
      if (pathname === '/api/admin/maintenance') {
        if (req.method === 'POST') {
          const body = await readBody(req, 4 * 1024);
          if (body.on) writeFileSync(MAINTENANCE_FILE, `${String(body.message ?? '').trim() || 'Currently training model'}\n`);
          else rmSync(MAINTENANCE_FILE, { force: true });
        }
        return sendJSON(res, 200, { on: maintenanceNotice() != null, message: maintenanceNotice() });
      }
      if (pathname === '/api/admin/tags/update') {
        return await handleAdminTagsUpdate(req, res);
      }
      if (pathname === '/api/admin/queue/move') {
        return await handleAdminQueueMove(req, res);
      }
      if (pathname.startsWith('/api/admin/requests')) {
        return await handleAdminRequests(req, res, pathname);
      }
      if (pathname.startsWith('/api/admin/usage')) {
        return await handleAdminUsage(req, res, pathname, url);
      }
      if (pathname === '/api/admin/models/unload') {
        return await handleAdminUnload(req, res);
      }
      if (pathname === '/api/admin/models/keep-alive') {
        return await handleAdminKeepAlive(req, res);
      }
      // Owner only: absent from ADMIN_GRANTS, like the maintenance switch.
      if (pathname === '/api/admin/cards') {
        return await handleAdminCards(req, res);
      }
      if (pathname === '/api/admin/benchmark' || pathname.startsWith('/api/admin/benchmark/')) {
        return await handleAdminBenchmark(req, res, pathname);
      }
      if (pathname.startsWith('/api/admin/training/')) {
        return await handleAdminTraining(req, res, pathname, url);
      }
      if (pathname === '/api/admin/taggers' || pathname.startsWith('/api/admin/taggers/')) {
        return await handleAdminTaggers(req, res, pathname);
      }
      if (pathname === '/api/admin/network') {
        return await handleAdminNetwork(req, res);
      }
      if (pathname === '/api/admin/setup/comfyui') {
        return await handleAdminComfySetup(req, res);
      }
      if (pathname === '/api/admin/setup/training') {
        return await handleAdminTrainingSetup(req, res);
      }
      if (pathname === '/api/admin/setup/guides') {
        return await handleAdminH3Guides(req, res);
      }
      if (pathname === '/api/admin/models/backend') {
        return await handleAdminBackend(req, res);
      }
      if (pathname === '/api/admin/render' || pathname.startsWith('/api/admin/render/')) {
        return await handleAdminRender(req, res, pathname);
      }
      return sendJSON(res, 404, { error: 'not_found', message: `No route for ${pathname}` });
    }

    if (req.method === 'GET' && pathname === '/api/status') {
      return await handleStatus(res, req);
    }
    if (req.method === 'GET' && pathname === '/api/models') {
      return sendJSON(res, 200, registry.toPublic());
    }
    // Another client of the same llama-swap says it is using a model that is
    // already loaded (14 Nov 2026). The idle clock only sees this server's
    // queue, so a long conversation elsewhere on the shared 27B was invisible
    // and the clock could unload it mid-reply. This only restarts the clock:
    // when every client goes quiet the usual keep_alive unload still happens.
    if (req.method === 'POST' && pathname === '/api/llm/activity') {
      idleOffload?.touch();
      return sendJSON(res, 200, { ok: true, seconds_left: idleOffload?.secondsLeft() ?? null });
    }

    // Host usage for the strip across the top. Its own route rather than a
    // field on /api/status, because it wants a 2s cadence and the status poll
    // wants 10s — folding them together would mean either a sluggish readout
    // or five times the backend polling for everything else.
    if (req.method === 'GET' && pathname === '/api/system') {
      const reading = await sysmon.read();
      return sendJSON(res, 200, reading ?? { disabled: true });
    }

    // The brief randomizer. Signed-in, not owner-gated — it is a writing aid,
    // and it reads a config file and a tag database that everyone's
    // autocomplete already reads.
    if (req.method === 'GET' && pathname === '/api/randomizer/categories') {
      const out = await randomizer.categories();
      return sendJSON(res, out.ok ? 200 : 503, out);
    }
    if (req.method === 'POST' && pathname === '/api/randomizer/roll') {
      const body = await readBody(req, 8 * 1024).catch(() => ({}));
      const out = await randomizer.roll(body.categories, {
        seed: Number.isInteger(body.seed) ? body.seed : null,
        // Chosen, not drawn — see CAST_WOMEN in scripts/randomizer.py.
        women: Number(body.women) || 0,
        men: Number(body.men) || 0,
        // Picks the categories as well as the terms — see SURPRISE_PLAN.
        surprise: body.surprise === true,
        limits: body.limits && typeof body.limits === 'object' ? body.limits : null,
        howMany: Number(body.count) || 0,
      });
      // 400 on a bad ask, 503 when the script itself could not run — the panel
      // says "fix your selection" for one and "tell the owner" for the other.
      return sendJSON(res, out.ok ? 200 : /categor/i.test(out.message ?? '') ? 400 : 503, out);
    }
    // Variables in the brief, drawn from the same lists. See web/brief-vars.js.
    if (req.method === 'GET' && pathname === '/api/variables') {
      const out = await randomizer.variables();
      return sendJSON(res, out.ok ? 200 : 503, out);
    }
    if (req.method === 'POST' && pathname === '/api/variables/fill') {
      const body = await readBody(req, 64 * 1024).catch(() => ({}));
      const out = await randomizer.fill(body.brief, body.picks, body.seed);
      return sendJSON(res, out.ok ? 200 : 503, out);
    }
    // What ComfyUI wrote inside the picture - prompt, checkpoint, LoRAs,
    // seed, sampler - for Image Analysis, the same reader the pinboard uses
    // (server/comfymeta.mjs). Sent the ORIGINAL file: a crop is re-encoded,
    // and re-encoding is exactly what strips this. { found: false } for any
    // picture without it, which is most of them and not an error.
    if (req.method === 'POST' && pathname === '/api/analyze/meta') {
      const limits = taggers.info().limits;
      let buf;
      try {
        buf = await readRawBody(req, (limits.max_image_mb ?? 20) * 1024 * 1024);
      } catch {
        return sendJSON(res, 413, { error: 'too_large', message: `Over the ${limits.max_image_mb} MB limit.` });
      }
      const meta = readComfyMetadata(buf);
      return sendJSON(res, 200, meta ? { found: true, ...meta } : { found: false });
    }
    if (req.method === 'POST' && pathname === '/api/analyze/describe') {
      return await handleAnalyzeDescribe(req, res, url);
    }
    if (req.method === 'POST' && pathname === '/api/analyze') {
      return await handleAnalyze(req, res, url);
    }
    if (req.method === 'POST' && pathname === '/api/references/analyze') {
      return await handleReferenceAnalysis(req, res, url);
    }
    // The read-back. Streams prose for a person to check, and shares nothing
    // with the route above but the upload shape — that one produces tags.
    if (req.method === 'POST' && pathname === '/api/references/readback') {
      return await handleReferenceReadback(req, res, url);
    }
    // Not owner-gated: anyone about to use the app has a reason to warm it,
    // and it costs a model load that the next generate would have paid anyway.
    //
    // Resolved through chooseModel, the same three-source rule generate
    // follows, because warming anything else is worse than not warming. This
    // route used to call warmup() bare, which loaded llm.model — the
    // deployment default — no matter which model was selected. On a box whose
    // default is a 9B and whose picker is usually on a 27B, pressing Warm up
    // loaded the wrong model and took VRAM the right one then had to fight
    // for. The button reported success, so nothing said otherwise.
    //
    // context_length rides along for the same reason: num_ctx is set at load
    // time, so warming h3 at the global context would make the first real
    // request reload it anyway.
    if (req.method === 'POST' && pathname === '/api/warmup') {
      const body = await readBody(req, 4 * 1024).catch(() => ({}));
      const entry = body?.model ? registry.get(body.model) : null;
      const warmed = await llm.warmup({
        model: chooseModel(entry, storage.getPrefs(whoIs(req))),
        contextLength: entry?.context_length,
      });
      // A warm-up loads a model outside the queue, so it restarts the idle
      // clock itself; otherwise a model warmed after a long idle would be
      // unloaded on the very next tick.
      idleOffload?.touch();
      return sendJSON(res, 200, warmed);
    }
    if (req.method === 'GET' && pathname === '/api/taggers') {
      return sendJSON(res, 200, taggers.info());
    }
    // The Caption view's Style dropdown. Read per request rather than at boot:
    // it is a few lines, and an edit to the file shows without a restart.
    if (req.method === 'GET' && pathname === '/api/caption/styles') {
      try {
        return sendJSON(res, 200, { styles: publicStyles(loadCaptionStyles(ROOT)), types: publicLoraTypes(loadLoraTypes(ROOT)) });
      } catch (err) {
        return sendJSON(res, 500, { error: 'caption_styles', message: `config/captions.yaml could not be read: ${err.message}` });
      }
    }
    if (req.method === 'POST' && pathname === '/api/caption') {
      return await handleCaption(req, res, url);
    }
    if (req.method === 'POST' && pathname === '/api/moss/assist') {
      return await handleMossAssist(req, res);
    }
    if (pathname === '/api/render' || pathname.startsWith('/api/render/')) {
      return await handleRender(req, res, pathname, url);
    }
    if (pathname === '/api/edit' || pathname.startsWith('/api/edit/')) {
      return await handleEdit(req, res, pathname);
    }

    if (req.method === 'POST' && pathname === '/api/generate') {
      return await handleGenerate(req, res);
    }
    if (req.method === 'POST' && pathname === '/api/references/scan') {
      return await handleReferenceScan(req, res);
    }
    if (req.method === 'GET' && pathname === '/api/tags/search') {
      const q = url.searchParams.get('q') ?? '';
      // Variant follows the model's tag_style: Illustrious wants underscores,
      // Pony, SDXL and Anima want the spaced form. `space` is served out of
      // the underscore rows — see the note in tags.mjs for why it must not
      // come from the dash list.
      //
      // **A model with no tag_style gets `space`, not `dash`.** It used to get
      // dash, on the reasoning that "models with no tag_style are the prose
      // ones, which have no tag field to autocomplete into" — true until
      // 22 Aug 2026, when the tag builder went onto every image model. Krea2
      // and Flux declare no tag_style, so the old fallback would have served
      // them the dash list the project deliberately moved off on 20 Aug, and
      // the spelling would have disagreed with tagForModel(), which spaces
      // underscores for exactly these models. Tab 3 and the tag search
      // agreeing on spelling is a property with tests behind it.
      const modelKey = url.searchParams.get('model');
      const model = modelKey ? registry.get(modelKey) : null;
      const variant =
        url.searchParams.get('variant') ??
        (model?.tag_style === 'underscore' ? 'underscore' : model ? 'space' : undefined);
      const categoryParam = url.searchParams.get('category');
      const out = tags.search(q, {
        ...(variant ? { variant } : {}),
        category: categoryParam != null && categoryParam !== '' ? Number(categoryParam) : null,
        limit: Math.min(Number(url.searchParams.get('limit')) || 20, 100),
      });
      return sendJSON(res, out.ok ? 200 : 503, out);
    }
    // Character traits, derived from danbooru rather than from the model's
    // memory — see server/traits.mjs for why that distinction is load-bearing.
    // A miss costs one request upstream; everything after is served from cache.
    //
    // Tag style follows the model, like every other tag this app hands out:
    // Illustrious gets purple_hair, Pony and SDXL get purple hair. `raw` keeps
    // the underscore form, because that is the cache key and the danbooru
    // spelling, and the frontend needs it to de-duplicate against pills.
    if (req.method === 'GET' && pathname === '/api/traits') {
      const character = url.searchParams.get('character') ?? '';
      const modelKey = url.searchParams.get('model');
      const model = modelKey ? registry.get(modelKey) : null;
      const out = await traits.lookup(character, tags, {
        refresh: url.searchParams.get('refresh') === '1',
      });
      const underscored = model?.tag_style === 'underscore';
      return sendJSON(res, 200, {
        ...out,
        traits: out.traits.map((t) => ({
          ...t,
          tag: underscored ? t.tag : t.tag.replace(/_/g, ' '),
          raw: t.tag,
        })),
        // Candidates for a name that found nothing — `makima` against
        // `makima_(chainsaw_man)`. Spelled for the model like the traits are,
        // and carrying the raw form, because that is what a follow-up lookup
        // has to be keyed on.
        suggestions: (out.suggestions ?? []).map((s) => ({
          ...s,
          tag: underscored ? s.tag : s.tag.replace(/_/g, ' '),
          raw: s.tag,
        })),
      });
    }

    if (req.method === 'GET' && pathname === '/api/tags/info') {
      return sendJSON(res, 200, tags.info());
    }

    // ── chat ──
    if (pathname === '/api/chat' && req.method === 'POST') {
      return await handleChat(req, res);
    }
    if (pathname === '/api/chat/history' && req.method === 'GET') {
      const user = whoIs(req);
      return sendJSON(res, 200, {
        user,
        chats: storage.listChats(user),
        // The client shows the policy rather than making people find out by
        // losing something. 0 means the sweep is off.
        retention_days: config.chats?.retention_days ?? 0,
        // Whether to offer the Search button at all, and what it would use.
        search: search.info(),
      });
    }
    // ── model requests ──
    //
    // Anyone can ask; only the owner decides, on /api/admin/requests below.
    // The list here is your own requests and nobody else's — it exists so the
    // form can tell you what happened to the last thing you asked for, which
    // is the difference between a feature and a suggestion box with no lid.
    if (pathname === '/api/model-requests') {
      const user = whoIs(req);
      if (req.method === 'GET') {
        return sendJSON(res, 200, {
          requests: modelRequests.listFor(user),
          // Everything already pulled, so the form can say "you have that
          // one" instead of routing a pointless request to the owner.
          installed: (await llm.health())?.installed ?? [],
        });
      }
      if (req.method === 'POST') {
        const body = await readBody(req, 8 * 1024);
        // Throws with a statusCode for a bad tag, a bad link or a duplicate;
        // the outer handler turns those into answers rather than crashes.
        return sendJSON(res, 201, { request: modelRequests.create(user, body) });
      }
      return sendJSON(res, 405, { error: 'method_not_allowed', message: 'GET or POST.' });
    }

    // Rename and pin (26 Sep 2026), from the sidebar's right-click menu. Same
    // shape as lock below: POST, a tiny body, the person's own chats only.
    {
      const m = pathname.match(/^\/api\/chat\/([^/]+)\/(rename|pin)$/);
      if (m && req.method === 'POST') {
        const user = whoIs(req);
        try {
          const body = await readBody(req, 4 * 1024);
          const chat = m[2] === 'rename'
            ? storage.renameChat(user, m[1], body.title)
            : storage.setChatPinned(user, m[1], body.pinned !== false);
          return sendJSON(res, 200, { id: chat.id, title: chat.title, pinned: Boolean(chat.pinned) });
        } catch (err) {
          return sendJSON(res, err.statusCode ?? 400, { error: `${m[2]}_failed`, message: err.message });
        }
      }
    }

    // Lock or unlock, which is the exemption from the retention sweep.
    // POST rather than PATCH to match everything else here.
    {
      const lock = pathname.match(/^\/api\/chat\/([^/]+)\/lock$/);
      if (lock && req.method === 'POST') {
        const user = whoIs(req);
        try {
          const body = await readBody(req, 4 * 1024);
          const chat = storage.setChatLocked(user, lock[1], body.locked !== false);
          // Locking keeps the pictures (13 Nov 2026): any render of this chat
          // not yet copied beside it, and still in the renders folder, is.
          if (chat.locked) {
            const kept = storage.keepChatRenders(user, chat.id, (rid) => {
              const rec = comfy.readRender(rid);
              return rec ? readFileSync(rec.file) : null;
            });
            if (kept) console.log(`[chat] locked ${chat.id}: kept ${kept} render${kept === 1 ? '' : 's'} with it`);
          }
          return sendJSON(res, 200, { id: chat.id, locked: chat.locked });
        } catch (err) {
          return sendJSON(res, err.statusCode ?? 400, {
            error: 'lock_failed',
            message: err.message,
          });
        }
      }
    }
    // A picture a conversation made (an edit), to whoever's conversation it is.
    {
      const pic = pathname.match(/^\/api\/chat\/([^/]+)\/pictures\/(p_[a-f0-9]{24})\.png$/);
      if (pic && req.method === 'GET') {
        const file = storage.chatPicturePath(whoIs(req), pic[1], pic[2]);
        if (!file) return sendJSON(res, 404, { error: 'not_found', message: 'That picture is gone with its conversation.' });
        res.writeHead(200, { 'content-type': 'image/png', 'cache-control': 'private, max-age=86400' });
        return createReadStream(file).on('error', () => res.destroy()).pipe(res);
      }
    }
    // How full a chat's context is, for the meter by the message box (11 Nov
    // 2026). No id: a new chat, which holds only the instructions and tools.
    // The model is the one picked in the page, since that is what answers next.
    if (pathname === '/api/chat-context' && req.method === 'GET') {
      const user = whoIs(req);
      const id = url.searchParams.get('id');
      const chat = id ? storage.getChat(user, id) : null;
      if (id && !chat) return sendJSON(res, 404, { error: 'not_found', message: `No conversation ${id}` });
      const picked = await resolveChatModel(url.searchParams.get('model') || undefined);
      if (picked.error) return sendJSON(res, 400, picked.error);
      return sendJSON(res, 200, await chatContextFor(user, chat, picked.model ?? llm.model));
    }

    // Stop the reply being written in this chat (14 Nov 2026). Its own
    // request: a connection closing never stops a chat reply (13 Nov). Your
    // own chats only - the key carries the user. The reply's stream then ends
    // with a `stopped` event; nothing to stop answers { stopped: false }.
    const stopMatch = /^\/api\/chat\/([^/]+)\/stop$/.exec(pathname);
    if (stopMatch && req.method === 'POST') {
      const control = chatStops.get(`${whoIs(req)}/${stopMatch[1]}`);
      if (!control || control.signal.aborted) return sendJSON(res, 200, { stopped: false });
      control.abort();
      return sendJSON(res, 200, { stopped: true });
    }

    // Cut the chat at a message (15 Nov 2026), for Edit (cut at the message,
    // then send the new text) and Retry (cut after it, then { retry: true }).
    // Body { at, content }: content must match what is at `at`, or 409. Not
    // while the chat is answering.
    const cutMatch = /^\/api\/chat\/([^/]+)\/cut$/.exec(pathname);
    if (cutMatch && req.method === 'POST') {
      const user = whoIs(req);
      const id = cutMatch[1];
      if (chatsGenerating.has(`${user}/${id}`)) {
        return sendJSON(res, 409, { error: 'busy', message: 'This chat is still answering. Stop it first.' });
      }
      try {
        const body = await readBody(req);
        const chat = storage.cutChat(user, id, Number(body.at), body.content);
        chatPictures.dropFrom(user, chat.id, chat.messages.length);
        chatFailures.delete(`${user}/${chat.id}`);
        return sendJSON(res, 200, { ...chat, generating: false });
      } catch (err) {
        return sendJSON(res, err.statusCode ?? 400, { error: 'cut_failed', message: err.message });
      }
    }

    if (pathname.startsWith('/api/chat/')) {
      const user = whoIs(req);
      const id = pathname.slice('/api/chat/'.length);
      if (req.method === 'GET') {
        const chat = storage.getChat(user, id);
        // `generating` and `failed` for a page that lost its stream mid-reply
        // (13 Nov 2026) — see recoverChatReply in web/app.js.
        const key = `${user}/${id}`;
        return chat
          ? sendJSON(res, 200, {
            ...chat,
            generating: chatsGenerating.has(key),
            ...(chatFailures.has(key) ? { failed: chatFailures.get(key).message } : {}),
          })
          : sendJSON(res, 404, { error: 'not_found', message: `No conversation ${id}` });
      }
      if (req.method === 'DELETE') {
        try {
          chatPictures.drop(user, id);
          return storage.deleteChat(user, id)
            ? sendJSON(res, 200, { deleted: id })
            : sendJSON(res, 404, { error: 'not_found', message: `No conversation ${id}` });
        } catch (err) {
          return sendJSON(res, err.statusCode ?? 500, { error: 'delete_failed', message: err.message });
        }
      }
      return sendJSON(res, 405, { error: 'method_not_allowed' });
    }

    // ── shared notes on the installed LLMs ──
    //
    // Not per-user, unlike the library directly below. Everyone reads the
    // same board and everyone may post to it, because the point is that a
    // note about what a model is good at reaches the other four.
    //
    // Deletion is narrower than posting: your own note, or anything if you
    // are the owner. Same shape as every other destructive route here.
    // Editing (11 Sep 2026) follows the delete rule, not the posting one.
    if (pathname === '/api/llm-notes' || pathname.startsWith('/api/llm-notes/')) {
      const user = whoIs(req);

      if (req.method === 'GET' && pathname === '/api/llm-notes') {
        return sendJSON(res, 200, { notes: storage.listLlmNotes() });
      }

      if (req.method === 'POST' && pathname === '/api/llm-notes') {
        let body;
        try {
          body = await readBody(req);
        } catch (err) {
          return sendJSON(res, err.statusCode ?? 400, { error: 'bad_request', message: err.message });
        }
        try {
          const entry = storage.addLlmNote(body.model, user, body.text);
          return sendJSON(res, 200, { model: String(body.model), entry });
        } catch (err) {
          return sendJSON(res, err.statusCode ?? 400, { error: 'note_failed', message: err.message });
        }
      }

      if (req.method === 'PATCH' && pathname.startsWith('/api/llm-notes/')) {
        // Same address as DELETE below: /api/llm-notes/<note id>?model=<tag>.
        let body;
        try {
          body = await readBody(req);
        } catch (err) {
          return sendJSON(res, err.statusCode ?? 400, { error: 'bad_request', message: err.message });
        }
        const id = pathname.slice('/api/llm-notes/'.length);
        const model = url.searchParams.get('model') ?? '';
        const result = storage.editLlmNote(model, id, body.text, {
          requester: user,
          isOwner: isOwner(req),
        });
        if (result.ok) return sendJSON(res, 200, { model, entry: result.entry });
        if (result.code === 400) {
          return sendJSON(res, 400, { error: 'note_failed', message: result.message });
        }
        return result.code === 403
          ? sendJSON(res, 403, {
              error: 'not_yours',
              message: 'You can only edit your own notes.',
            })
          : sendJSON(res, 404, { error: 'not_found', message: `No note ${id}` });
      }

      if (req.method === 'DELETE' && pathname.startsWith('/api/llm-notes/')) {
        // /api/llm-notes/<note id>?model=<tag>. The model rides in the query
        // rather than the path because a tag like
        // hf.co/unsloth/Qwen3.8-27B-GGUF:UD-Q3_K_XL contains slashes, and
        // splitting a path on them would cut it in three.
        const id = pathname.slice('/api/llm-notes/'.length);
        const model = url.searchParams.get('model') ?? '';
        const result = storage.deleteLlmNote(model, id, {
          requester: user,
          isOwner: isOwner(req),
        });
        if (result.ok) return sendJSON(res, 200, { deleted: id });
        return result.code === 403
          ? sendJSON(res, 403, {
              error: 'not_yours',
              message: 'You can only delete your own notes.',
            })
          : sendJSON(res, 404, { error: 'not_found', message: `No note ${id}` });
      }

      return sendJSON(res, 405, { error: 'method_not_allowed' });
    }
    // ── prompt library, per user ──
    if (pathname === '/api/library' || pathname.startsWith('/api/library/')) {
      const user = whoIs(req);
      const id = pathname.startsWith('/api/library/') ? pathname.slice('/api/library/'.length) : null;

      if (req.method === 'GET' && !id) {
        return sendJSON(res, 200, { user, entries: storage.listLibrary(user) });
      }
      if (req.method === 'GET' && id) {
        const entry = storage.getLibraryEntry(user, id);
        return entry
          ? sendJSON(res, 200, entry)
          : sendJSON(res, 404, { error: 'not_found', message: `No library entry ${id}` });
      }
      if (req.method === 'POST' && !id) {
        try {
          return sendJSON(res, 201, storage.saveLibraryEntry(user, await readBody(req)));
        } catch (err) {
          return sendJSON(res, err.statusCode ?? 400, { error: 'save_failed', message: err.message });
        }
      }
      if (req.method === 'DELETE' && id) {
        try {
          return storage.deleteLibraryEntry(user, id)
            ? sendJSON(res, 200, { deleted: id })
            : sendJSON(res, 404, { error: 'not_found', message: `No library entry ${id}` });
        } catch (err) {
          return sendJSON(res, err.statusCode ?? 500, { error: 'delete_failed', message: err.message });
        }
      }
      return sendJSON(res, 405, { error: 'method_not_allowed' });
    }
    // ── system prompts people write themselves ──
    //
    // Readable and writable by anyone signed in: a block is visible to the
    // group as soon as it exists, which is the point of it. Editing is the
    // author's alone — the owner is deliberately not exempted, because
    // rewriting the instructions somebody is generating against is not
    // housekeeping. Deleting follows the usual author-or-owner rule.
    if (pathname === '/api/system-prompts' || pathname.startsWith('/api/system-prompts/')) {
      const user = whoIs(req);
      const rest = pathname.startsWith('/api/system-prompts/')
        ? pathname.slice('/api/system-prompts/'.length)
        : '';
      const [id, action] = rest.split('/');

      if (req.method === 'GET' && !id) {
        // ?shipped=<model> hands back the prompt this repo ships for that
        // model, composed exactly as a generation would see it. It is what
        // makes "start from the shipped prompt" possible, and it is the
        // honest way to write a replacement: read the thing you are replacing.
        const shipped = url.searchParams.get('shipped');
        if (shipped) {
          const body = prompts.get(shipped);
          return body
            ? sendJSON(res, 200, { model: shipped, body })
            : sendJSON(res, 404, { error: 'not_found', message: `No prompt for ${shipped}` });
        }
        return sendJSON(res, 200, { user, entries: storage.listSystemPrompts() });
      }
      if (req.method === 'GET' && id) {
        const found = storage.getSystemPrompt(id);
        return found
          ? sendJSON(res, 200, found)
          : sendJSON(res, 404, { error: 'not_found', message: `No system prompt ${id}` });
      }
      if (req.method === 'POST' && !id) {
        try {
          const body = await readBody(req);
          // Registry keys only, and at least one. `model` singular is still
          // accepted so an older client — or a hand-rolled request written
          // against yesterday's shape — does not silently save a block that
          // is for no model at all.
          const known = new Set(registry.keys());
          const asked = Array.isArray(body.models)
            ? body.models
            : body.model ? [body.model] : [];
          const models = [...new Set(asked.filter((k) => known.has(k)))];
          if (!models.length) {
            return sendJSON(res, 400, {
              error: 'unknown_model',
              message: `Name at least one model this prompt is for. Known: ${registry.keys().join(', ')}`,
            });
          }
          return sendJSON(res, 201, storage.saveSystemPrompt(user, { ...body, models }));
        } catch (err) {
          return sendJSON(res, err.statusCode ?? 400, { error: 'save_failed', message: err.message });
        }
      }
      // Default and archive (26 Sep 2026): housekeeping on the group's list,
      // so the owner's alone. Body: { archived?: bool } or
      // { default_for: <model key>, default: bool }.
      if (req.method === 'POST' && id && action === 'flags') {
        if (!isOwner(req)) {
          return sendJSON(res, 403, { error: 'forbidden', message: 'Only the owner sets the default or archives prompts.' });
        }
        try {
          const body = await readBody(req, 4 * 1024);
          const defaultFor = body.default_for ? String(body.default_for) : null;
          if (defaultFor && !registry.keys().includes(defaultFor)) {
            return sendJSON(res, 400, { error: 'unknown_model', message: `No model ${defaultFor}.` });
          }
          return sendJSON(res, 200, storage.setSystemPromptFlags(id, {
            archived: typeof body.archived === 'boolean' ? body.archived : undefined,
            defaultFor,
            isDefault: body.default !== false,
          }));
        } catch (err) {
          return sendJSON(res, err.statusCode ?? 400, { error: 'flags_failed', message: err.message });
        }
      }
      if (req.method === 'POST' && id && action === 'copy') {
        try {
          return sendJSON(res, 201, storage.copySystemPrompt(user, id));
        } catch (err) {
          return sendJSON(res, err.statusCode ?? 400, { error: 'copy_failed', message: err.message });
        }
      }
      if (req.method === 'DELETE' && id) {
        const out = storage.deleteSystemPrompt(id, { requester: user, isOwner: isOwner(req) });
        if (out.ok) return sendJSON(res, 200, { deleted: id });
        return out.code === 403
          ? sendJSON(res, 403, {
              error: 'forbidden',
              message: 'Only the person who wrote it, or the owner, can delete it.',
            })
          : sendJSON(res, 404, { error: 'not_found', message: `No system prompt ${id}` });
      }
      return sendJSON(res, 405, { error: 'method_not_allowed' });
    }
    if (req.method === 'POST' && pathname === '/api/prompts/reload') {
      // Owner-gated like every mutating admin route.
      if (!isOwner(req)) {
        return sendJSON(res, 403, {
          error: 'forbidden',
          message: 'Prompt reload is restricted to the owner.',
        });
      }
      // The keyframe readings go with them. They are the output of
      // director-keyframe.md, so a reload that left them in place would
      // answer the next run with readings from the instruction that was just
      // replaced — see the note on keyframeCache.
      const cleared = keyframeCache.clear() + pictureCache.clear();
      const result = prompts.reload();
      if (cleared) console.log(`[keyframe] dropped ${cleared} cached reading(s) on reload`);
      return sendJSON(res, 200, { ...result, keyframes_cleared: cleared });
    }
    // The Director documentation, read off this box.
    //
    // The h3 panel's ? button used to point at GitHub. Owner's call, 4 Sep
    // 2026: nothing in the UI should send anyone off the tailnet. This is one
    // named file, resolved from a constant rather than from the URL, so there
    // is no path to traverse.
    //
    // Absent is the normal state until someone runs `npm run fetch-h3-refs`.
    // The panel hides the button when the settings payload says it is not
    // here, so this 404 is a fallback rather than something a person can click
    // into. Third-party and gitignored, like the MiniMax guides are meant to
    // be: pulled locally to read, not redistributed.
    // The benchmark sheets. Two routes: the index, and one rendered sheet.
    //
    // The id never reaches the filesystem — server/benchmarks.mjs looks it up
    // in a constant table — which is what makes this incapable of traversal,
    // the same argument DIRECTOR_DOC makes below. A docs/ scan would have
    // served the handoffs and the security plan too.
    // ── the shared image library ──────────────────────────────────────────
    //
    // A picture and the prompt that made it, uploaded by anybody and visible
    // to everybody the moment it lands — the same no-publish-step deal as
    // system prompt blocks above. See server/sharedimages.mjs.
    //
    // The upload is JSON with a data URI rather than raw bytes like
    // /api/analyze, because an entry is a PAIR: sending the picture and its
    // prompt in one request means there is no state where the image arrived
    // and the prompt did not. The 33% base64 inflation buys that, and
    // generation already ships reference pictures this way.
    //
    // Note what is NOT here: no downscale. /api/analyze takes a 1024px JPEG
    // because every pixel past that is prefill nobody pays for twice, and
    // this is the opposite case — the library holds the picture somebody
    // actually made, and the folder is meant to be usable as a training
    // dataset directly.
    if (pathname === '/api/shared-images' || pathname.startsWith('/api/shared-images/')) {
      const user = whoIs(req);
      const rest = pathname.startsWith('/api/shared-images/')
        ? pathname.slice('/api/shared-images/'.length)
        : '';
      const [name, action] = rest.split('/');
      const limits = taggers.info().limits;
      const maxMb = limits.max_image_mb ?? 20;

      // Which model made the picture, as a registry key or nothing at all.
      //
      // Image models only — the board holds pictures, and "which model made
      // this" is not a question h3 or ltx answers. Taken from the registry
      // rather than a list written here, for the reason CLAUDE.md gives about
      // the frontend: adding a model is meant to be one registry entry and
      // one prompt file, and a second place that names them is a second place
      // to forget.
      //
      // An unknown key is dropped rather than refused. Somebody's picture
      // should not bounce because a model was renamed under them, and the
      // field is optional in the first place.
      const modelKeyOrNull = (v) => {
        const key = String(v ?? '').trim();
        return key && registry.byType('image').some((m) => m.key === key) ? key : null;
      };

      // Whether this person may change a given entry. Computed here because
      // it needs the owner gate, which the store deliberately knows nothing
      // about — and sent per row so the browser never has to work out the
      // rule for itself and get it subtly different.
      const withRights = (entry) => ({
        ...entry,
        can_edit: isOwner(req) || (entry.author !== null && entry.author === user),
      });

      if (req.method === 'GET' && !name) {
        // `dir` is deliberately not forwarded. info() reports it for the boot
        // log, and the browser has no use for an absolute path on the server
        // — this project already took one document out of its history for
        // describing the deployment.
        const { accepted_types, text_max } = sharedImages.info();
        return sendJSON(res, 200, {
          user,
          limits: { max_image_mb: maxMb, accepted_types, text_max },
          entries: sharedImages.list().map(withRights),
        });
      }

      // The picture itself. Streamed rather than base64'd into the listing:
      // a grid of thirty entries would otherwise be one enormous JSON body,
      // and <img src> is what the browser is good at.
      if (req.method === 'GET' && name && action === 'file') {
        const found = sharedImages.fileFor(name);
        if (!found) return sendJSON(res, 404, { error: 'not_found', message: `No shared image ${name}` });
        // Asked for every time, and answered "you have it" when it is the
        // same file. A name freed by deleting is used again, so an hour of
        // caching showed the deleted picture under the new pin.
        const { size, mtimeMs } = statSync(found.file);
        const etag = `W/"${size.toString(36)}-${Math.floor(mtimeMs).toString(36)}"`;
        const headers = { 'content-type': found.type, 'cache-control': 'private, no-cache', etag };
        if (req.headers['if-none-match'] === etag) {
          res.writeHead(304, headers);
          return res.end();
        }
        res.writeHead(200, headers);
        return createReadStream(found.file)
          .on('error', () => res.destroy())
          .pipe(res);
      }

      if (req.method === 'GET' && name) {
        const found = sharedImages.get(name);
        return found
          ? sendJSON(res, 200, withRights(found))
          : sendJSON(res, 404, { error: 'not_found', message: `No shared image ${name}` });
      }

      // Read a file's ComfyUI data WITHOUT storing anything, so the upload
      // form can fill itself in the way Civitai's does — pick the picture,
      // the prompt and the settings appear, you edit them and then save.
      //
      // The browser sends only the front of the file. ComfyUI's text chunks
      // sit before the pixels, so a slice is enough, and asking somebody to
      // upload 20MB twice — once to look, once to keep — for six numbers is
      // the round trip this avoids.
      if (req.method === 'POST' && name === 'inspect') {
        try {
          const body = await readBody(req, 4 * 1024 * 1024);
          const match = /^data:([a-z0-9/+.-]+);base64,(.*)$/is.exec(String(body.image ?? ''));
          if (!match) return sendJSON(res, 400, { error: 'no_image', message: 'Nothing to read.' });
          // Null for most pictures, and that is not an error — a JPEG or a
          // screenshot simply has nothing in it. 200 either way.
          return sendJSON(res, 200, {
            comfy: readComfyMetadata(Buffer.from(match[2], 'base64')),
          });
        } catch (err) {
          return sendJSON(res, err.statusCode ?? 400, { error: 'unreadable', message: err.message });
        }
      }

      if (req.method === 'POST' && !name) {
        try {
          // Headroom for base64 over the image cap, plus the prompt text.
          const body = await readBody(req, Math.ceil(maxMb * 1.4 * 1024 * 1024) + 64 * 1024);
          const match = /^data:([a-z0-9/+.-]+);base64,(.*)$/is.exec(String(body.image ?? ''));
          if (!match) {
            return sendJSON(res, 400, {
              error: 'no_image',
              message: 'Pick an image to go with it.',
            });
          }
          const bytes = Buffer.from(match[2], 'base64');
          if (bytes.length > maxMb * 1024 * 1024) {
            return sendJSON(res, 413, {
              error: 'too_large',
              message: `${(bytes.length / 1048576).toFixed(1)} MB, and the limit is ${maxMb} MB.`,
            });
          }
          return sendJSON(res, 201, withRights(sharedImages.save({
            username: user,
            name: body.name,
            text: body.text,
            brief: body.brief,
            model: modelKeyOrNull(body.model),
            contentType: match[1],
            bytes,
          })));
        } catch (err) {
          return sendJSON(res, err.statusCode ?? 400, {
            error: 'save_failed',
            message: err.statusCode === 413 ? `Over the ${maxMb} MB limit.` : err.message,
          });
        }
      }

      // Editing is gated exactly like deleting: what somebody pinned is
      // theirs. It was open to everyone when this shipped and the owner
      // reversed that on 20 Sep 2026 — see updateText in
      // server/sharedimages.mjs. Nothing is lost by it, because taking a pin
      // into the builder copies its prompt into your own brief.
      if (req.method === 'PATCH' && name) {
        try {
          const body = await readBody(req);
          return sendJSON(res, 200, sharedImages.update(
            name,
            { text: body.text, brief: body.brief, model: modelKeyOrNull(body.model) },
            { requester: user, isOwner: isOwner(req) }
          ));
        } catch (err) {
          return sendJSON(res, err.statusCode ?? 400, {
            error: err.statusCode === 403 ? 'forbidden' : 'save_failed',
            message: err.message,
          });
        }
      }

      if (req.method === 'DELETE' && name) {
        const out = sharedImages.remove(name, { requester: user, isOwner: isOwner(req) });
        if (out.ok) return sendJSON(res, 200, { deleted: name });
        return out.code === 403
          ? sendJSON(res, 403, {
              error: 'forbidden',
              message: 'Only the person who uploaded it, or the owner, can remove it.',
            })
          : sendJSON(res, 404, { error: 'not_found', message: `No shared image ${name}` });
      }
      return sendJSON(res, 405, { error: 'method_not_allowed' });
    }

    // Where the weights live. Keyed on the weight's name rather than on any
    // pin, so a link added today serves every picture that already named it.
    if (pathname === '/api/weight-links' || pathname.startsWith('/api/weight-links/')) {
      const user = whoIs(req);
      const name = pathname.startsWith('/api/weight-links/')
        ? decodeURIComponent(pathname.slice('/api/weight-links/'.length))
        : '';

      if (req.method === 'GET' && !name) {
        return sendJSON(res, 200, { user, links: weightLinks.list() });
      }
      if (req.method === 'PUT' && name) {
        try {
          const body = await readBody(req);
          return sendJSON(res, 200, weightLinks.set(name, body.url, {
            requester: user,
            isOwner: isOwner(req),
          }));
        } catch (err) {
          return sendJSON(res, err.statusCode ?? 400, {
            error: err.statusCode === 403 ? 'forbidden' : 'save_failed',
            message: err.message,
          });
        }
      }
      if (req.method === 'DELETE' && name) {
        const out = weightLinks.remove(name, { requester: user, isOwner: isOwner(req) });
        if (out.ok) return sendJSON(res, 200, { deleted: name });
        return out.code === 403
          ? sendJSON(res, 403, {
              error: 'forbidden',
              message: 'Only the person who added it, or the owner, can remove it.',
            })
          : sendJSON(res, 404, { error: 'not_found', message: `No link for ${name}` });
      }
      return sendJSON(res, 405, { error: 'method_not_allowed' });
    }

    if (req.method === 'GET' && pathname === '/api/benchmarks') {
      return sendJSON(res, 200, { sheets: benchmarks.list() });
    }
    if (req.method === 'GET' && pathname.startsWith('/api/benchmarks/')) {
      const html = benchmarks.render(pathname.slice('/api/benchmarks/'.length));
      if (!html) {
        return sendJSON(res, 404, {
          error: 'not_found',
          message: 'No benchmark sheet by that name on this box.',
        });
      }
      res.writeHead(200, {
        'content-type': 'text/html; charset=utf-8',
        'cache-control': 'no-cache',
      });
      return res.end(html);
    }
    if (req.method === 'GET' && pathname === '/api/docs/h3-director') {
      if (!existsSync(DIRECTOR_DOC)) {
        return sendJSON(res, 404, {
          error: 'not_found',
          message: 'The Director documentation is not on this box. Run: npm run fetch-h3-refs',
        });
      }
      res.writeHead(200, {
        'content-type': 'text/plain; charset=utf-8',
        'cache-control': 'no-cache',
      });
      return createReadStream(DIRECTOR_DOC).pipe(res);
    }
    if (req.method === 'POST' && pathname === '/api/people') {
      return await handlePeople(req, res);
    }
    if (req.method === 'POST' && pathname === '/api/cast') {
      return await handleCast(req, res);
    }
    if (req.method === 'POST' && pathname === '/api/story/plan') {
      return await handleStoryPlan(req, res);
    }
    if (req.method === 'POST' && pathname === '/api/story/next') {
      return await handleStoryNext(req, res);
    }
    if (req.method === 'POST' && pathname === '/api/revise') {
      // Awaited like every other handler here. A bare `return promise` inside
      // an async try hands its rejection straight past the catch below, and
      // Node exits on an unhandled rejection. This was the only one left.
      return await handleRevise(req, res);
    }
    if (pathname.startsWith('/api/')) {
      return sendJSON(res, 404, { error: 'not_found', message: `No route for ${req.method} ${pathname}` });
    }
    if (req.method === 'GET') {
      return serveStatic(req, res, pathname);
    }
    return sendJSON(res, 405, { error: 'method_not_allowed' });
  } catch (err) {
    // An error carrying a statusCode was thrown deliberately — a rejected
    // registration, a bad password, a body over the limit. Those are answers,
    // not crashes, and logging them as unhandled buries the real ones.
    if (err.statusCode && !res.headersSent) {
      return sendJSON(res, err.statusCode, {
        error: err.code ?? 'request_failed',
        message: err.message,
      });
    }
    console.error(`[server] unhandled on ${req.method} ${pathname}:`, err);
    if (!res.headersSent) sendJSON(res, 500, { error: 'internal', message: err.message });
    else res.end();
  }
}

const server = http.createServer(handleRequest);

attachTrainflowUpgrade(server);

// A rejection nobody handled is logged and survived, not fatal. Node's default
// is to exit, which on a box five people share turns one stray promise into
// every in-flight generation lost and a five-second outage. The request-level
// catch above is the real handling; this is the net under it, so a miss shows
// up in the journal as a bug to fix rather than as a restart nobody explains.
// uncaughtException is deliberately left at the default: after one of those
// the process state cannot be trusted, and systemd's restart is correct.
process.on('unhandledRejection', (err) => {
  console.error('[server] unhandled rejection (kept running):', err);
});

server.listen(port, bind, () => {
  const info = prompts.info();
  console.log(`PromptForge listening on http://${bind}:${port}`);
  const v = version.info();
  if (v.boot_commit) console.log(`  commit      : ${v.boot_commit}`);
  console.log(`  llm backend : ${llm.backend}${llm.backend === 'mock' ? ' (no model is being called)' : ` — ${llm.model}`}`);
  console.log(`  models      : ${registry.keys().length} (${registry.keys().join(', ')})`);
  console.log(`  prompts     : ${info.count} loaded, house rules ${info.shared_prefix_loaded ? 'on' : 'MISSING'}`);
  console.log(`  queue       : concurrency ${inferenceQueue.concurrency}`);
  const days = config.chats?.retention_days ?? 0;
  console.log(
    `  chats       : ${days > 0 ? `kept ${days} days after the last message, locked ones forever` : 'kept forever'}`
  );
  if (info.warnings.length) {
    console.log(`  warnings    : ${info.warnings.length}`);
    for (const w of info.warnings) console.log(`      - ${w}`);
  }
  startChatSweep();
});

// HTTPS listener on a second port, OFF unless server.tls.enabled. Shares the
// exact same request handler as HTTP, so both ports serve identical content.
// Certificates are loaded from config (server.tls.cert / server.tls.key) or
// generated self-signed EC P-256 certs in data/certs/ if none exist.
//
// Opt-in, and 8443 rather than 443, because it arrived always-on (PR #1): a
// service running as a normal user cannot open a port below 1024, and the
// unhandled EACCES took the whole app down with it. A box behind NetBird or
// Tailscale already has an encrypted link and needs none of this.
// Prometheus metrics (PR #3) on their OWN port, off unless
// PROMPTFORGE_METRICS_PORT is set. They were at /api/metrics on the app port
// with no login - model names, user counts and traffic readable by anyone who
// could reach PromptForge, friends on the mesh included. A separate port that
// compose never publishes is reachable by Prometheus on the compose network
// and by nothing else, with no token to manage.
let metricsServer = null;
const metricsPort = Number(process.env.PROMPTFORGE_METRICS_PORT || 0);
if (metricsPort) {
  metricsServer = http.createServer(async (req, res) => {
    if (req.method !== 'GET' || !/^\/metrics\/?(\?|$)/.test(req.url ?? '')) {
      res.writeHead(404, { 'content-type': 'text/plain' });
      return res.end('not found\n');
    }
    let sysData = null;
    try { sysData = await sysmon.read(); } catch { /* sysmon off */ }
    res.writeHead(200, { 'content-type': 'text/plain; version=0.0.4; charset=utf-8', 'cache-control': 'no-store' });
    res.end(metrics.render(
      () => inferenceQueue.stats().depth,
      () => llm.getBackendInfo(),
      () => sysData,
      () => auth.listAccounts().length
    ));
  });
  metricsServer.on('error', (err) => {
    console.error(`[metrics] could not listen on ${bind}:${metricsPort} — ${err.code ?? err.message}. The app is unaffected.`);
    metricsServer = null;
  });
  metricsServer.listen(metricsPort, bind, () => {
    console.log(`[metrics] Prometheus metrics on http://${bind}:${metricsPort}/metrics`);
  });
}

let httpsServer = null;
if (config.server?.tls?.enabled) {
  const tlsCreds = loadTlsCredentials(config);
  if (tlsCreds) {
    httpsServer = https.createServer(tlsCreds, handleRequest);
    attachTrainflowUpgrade(httpsServer);
    // A listener that cannot bind costs HTTPS, never the HTTP app.
    httpsServer.on('error', (err) => {
      console.error(`[certs] HTTPS could not listen on ${bind}:${tlsPort} — ${err.code ?? err.message}. HTTP is unaffected.`);
      httpsServer = null;
    });
    httpsServer.listen(tlsPort, bind, () => {
      console.log(`PromptForge HTTPS listening on https://${bind}:${tlsPort}`);
    });
  } else {
    console.log('[certs] no TLS credentials available — HTTPS disabled');
  }
}

/**
 * Delete conversations nobody has added to in `chats.retention_days`.
 *
 * Runs once at start and then on a timer, because this box is not on all the
 * time — a sweep that only ran on an interval would never fire on a machine
 * that is up for an hour a day.
 *
 * Every deletion is logged with its title and age. Silently removing someone's
 * history is the one behaviour this feature must not have: if a conversation
 * someone wanted is gone, the log is what says when and why.
 */
function startChatSweep() {
  const days = Number(config.chats?.retention_days ?? 0);
  if (!Number.isFinite(days) || days <= 0) return;

  const run = () => {
    try {
      const swept = storage.sweepAllChats(days);
      for (const c of swept) {
        const age = Math.round((Date.now() - Date.parse(c.updated_at)) / 86400000);
        console.log(`[chats] deleted ${c.user}/${c.id} after ${age} days idle — "${c.title}"`);
      }
      if (swept.length) console.log(`[chats] swept ${swept.length} conversation(s)`);
    } catch (err) {
      // A failed sweep must never take the server down with it. Worst case
      // the files stay another cycle.
      console.warn(`[chats] sweep failed: ${err.message}`);
    }
  };

  run();
  const hours = Number(config.chats?.sweep_hours ?? 24);
  const every = (Number.isFinite(hours) && hours > 0 ? hours : 24) * 3600 * 1000;
  // unref so a pending sweep never holds the process open at shutdown.
  setInterval(run, every).unref();
}

/**
 * Uploaded datasets and finished LoRA output age out on the same schedule the
 * chats do. See server/training.mjs for why age is the newest file inside
 * rather than the folder's own timestamp - an upload in progress or a run
 * still writing must not be swept out from under itself.
 */
function startTrainingSweep() {
  const run = () => {
    try {
      const removed = training.sweep();
      for (const d of removed.datasets) console.log(`[training] deleted dataset "${d}" after ${training.retentionDays} days idle`);
      for (const o of removed.outputs) console.log(`[training] emptied ${o} after ${training.retentionDays} days idle`);
    } catch (err) {
      console.warn(`[training] sweep failed: ${err.message}`);
    }
  };
  try {
    training.ensureLayout();
  } catch (err) {
    console.warn(`[training] could not create the dataset/output folders: ${err.message}`);
  }
  run();
  const hours = Number(config.chats?.sweep_hours ?? 24);
  setInterval(run, (Number.isFinite(hours) && hours > 0 ? hours : 24) * 3600 * 1000).unref();
}
startTrainingSweep();

// Windows has no SIGUSR1 or SIGHUP. SIGINT and SIGTERM only.
for (const sig of ['SIGINT', 'SIGTERM']) {
  process.on(sig, () => {
    console.log(`\n${sig} — shutting down.`);
    server.close(() => process.exit(0));
    httpsServer?.close();
    metricsServer?.close();
    setTimeout(() => process.exit(0), 3000).unref();
  });
}
