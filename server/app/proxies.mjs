// Grafana and TrainFlow, passed through from inside PromptForge.
import http from 'node:http';
import { auth, training } from './context.mjs';
import { SESSION_COOKIE } from '../auth.mjs';
import { getGrafanaUrl } from '../grafana.mjs';
import { mayTrain } from './access.mjs';
import { sendJSON } from './http.mjs';

// Grafana reverse proxy (PR #3) — the owner's Monitoring
// button opens the dashboard through here. Owner-only; the check is at the
// route. Follow-up 22 Sep 2026:
//   - bodies pass through as bytes. They were read as text, which corrupts
//     every font and image Grafana serves.
//   - Grafana's own cookies go through both ways, so signing in to Grafana to
//     edit a dashboard works; PromptForge's session cookie and any
//     Authorization header never reach it.
//   - an absolute redirect is turned back into a path, because Grafana's
//     root_url names localhost and the owner may not be on localhost.
export async function handleGrafanaProxy(req, res, url) {
  const grafanaUrl = getGrafanaUrl();
  if (!grafanaUrl) {
    return sendJSON(res, 503, { error: 'grafana_unconfigured', message: 'Monitoring is not set up on this server.' });
  }
  try {
    const target = new URL(`${url.pathname.replace(/^\/grafana/, '') || '/'}${url.search}`, grafanaUrl);
    const headers = { host: target.host };
    for (const h of ['accept', 'accept-language', 'content-type', 'x-grafana-org-id', 'x-grafana-device-id']) {
      if (req.headers[h]) headers[h] = req.headers[h];
    }
    const cookies = String(req.headers.cookie ?? '')
      .split(';')
      .map((c) => c.trim())
      .filter((c) => c && !c.startsWith(`${SESSION_COOKIE}=`));
    if (cookies.length) headers.cookie = cookies.join('; ');

    const hasBody = !['GET', 'HEAD'].includes(req.method);
    const upstream = await fetch(target, {
      method: req.method,
      headers,
      body: hasBody ? req : undefined,
      duplex: hasBody ? 'half' : undefined,
      redirect: 'manual',
      signal: AbortSignal.timeout(30000),
    });

    const out = {
      'content-type': upstream.headers.get('content-type') ?? 'application/octet-stream',
      'cache-control': 'no-store',
    };
    const location = upstream.headers.get('location');
    if (location) out.location = location.replace(/^https?:\/\/[^/]+(?=\/grafana\/)/, '');
    const setCookie = upstream.headers.getSetCookie?.() ?? [];
    if (setCookie.length) out['set-cookie'] = setCookie;
    res.writeHead(upstream.status, out);
    res.end(Buffer.from(await upstream.arrayBuffer()));
  } catch (err) {
    console.warn(`[grafana-proxy] ${url.pathname}: ${err.message}`);
    if (res.headersSent) return res.end();
    return sendJSON(res, 502, { error: 'grafana_unreachable', message: 'Monitoring is set up but Grafana is not answering.' });
  }
}

/**
 * TrainFlow reverse proxy — the owner's Tab 2 iframe. Owner-only; the check
 * is at the route, exactly as Grafana's is.
 *
 * Why a proxy and not our own form: the owner asked for TrainFlow's actual UI
 * inside PromptForge, not a reimplementation of its fields. TrainFlow binds to
 * 127.0.0.1 on the box, so this is the only way to it from off the machine,
 * and the owner gate here is the only thing in front of it.
 *
 * Three things make this more than a path rewrite, all of them because
 * TrainFlow's frontend addresses its server from the site root:
 *   - its one api() helper fetches "/api/...", which would otherwise hit
 *     PromptForge's own /api/ and get a PromptForge answer;
 *   - it opens a WebSocket at "/ws", which carries the training log, the
 *     running state and the sample gallery - there is no polling fallback for
 *     any of them, so without it the embedded UI reads "offline" with an
 *     empty log forever. The upgrade is relayed in attachTrainflowUpgrade().
 *   - sample images come back from the server as "/samples/<token>/<name>"
 *     (util.go), inside JSON and inside WS frames.
 * Rather than rewrite its JS - fragile, and it is the DaSiWa node pack's file - the
 * document gets a shim that prefixes those three at the source. Everything
 * else about TrainFlow's UI is untouched and unaware it is being embedded.
 */
// Dataset prep and training calls are long by nature; this is a ceiling for a
// genuinely wedged request, not a limit on how long work may take.
const TRAINFLOW_TIMEOUT_MS = 20 * 60 * 1000;

const TRAINFLOW_SHIM = `<script>
(() => {
  const P = '/trainflow';
  const abs = (u) => (typeof u === 'string' && u.startsWith('/') && !u.startsWith(P) ? P + u : u);
  const f = window.fetch;
  window.fetch = (input, init) => f(typeof input === 'string' ? abs(input) : input, init);
  const WS = window.WebSocket;
  window.WebSocket = function (url, protocols) {
    return new WS(String(url).replace(/^(wss?:\\/\\/[^/]+)(\\/)/, (m, host, slash) => host + P + slash), protocols);
  };
  window.WebSocket.prototype = WS.prototype;
  // CONNECTING/OPEN/CLOSING/CLOSED live on the constructor, and a wrapper
  // that loses them breaks any readyState comparison written the normal way.
  Object.assign(window.WebSocket, { CONNECTING: 0, OPEN: 1, CLOSING: 2, CLOSED: 3 });
  const d = Object.getOwnPropertyDescriptor(HTMLImageElement.prototype, 'src');
  Object.defineProperty(HTMLImageElement.prototype, 'src', {
    ...d,
    set(v) { d.set.call(this, abs(v)); },
  });
})();
</script>`;

export async function handleTrainflowProxy(req, res, url) {
  if (!training.baseUrl) {
    return sendJSON(res, 503, { error: 'training_unconfigured', message: 'Training is not set up on this server.' });
  }
  try {
    const target = new URL(`${url.pathname.replace(/^\/trainflow/, '') || '/'}${url.search}`, training.baseUrl);
    const headers = { host: target.host };
    for (const h of ['accept', 'accept-language', 'content-type']) {
      if (req.headers[h]) headers[h] = req.headers[h];
    }

    const hasBody = !['GET', 'HEAD'].includes(req.method);
    const upstream = await fetch(target, {
      method: req.method,
      headers,
      body: hasBody ? req : undefined,
      duplex: hasBody ? 'half' : undefined,
      redirect: 'manual',
      // Not 30s. TrainFlow's own work happens behind these calls - tagging a
      // dataset, caching latents, starting a run - and a request that takes
      // minutes is normal rather than stuck. A short timeout aborted the job
      // partway and surfaced as a button that did nothing.
      signal: AbortSignal.timeout(TRAINFLOW_TIMEOUT_MS),
    });

    const type = upstream.headers.get('content-type') ?? 'application/octet-stream';
    const out = { 'content-type': type, 'cache-control': 'no-store' };
    const location = upstream.headers.get('location');
    if (location) out.location = location.replace(/^https?:\/\/[^/]+/, '/trainflow');

    // Only the document is rewritten, and only two things in it: <script src>
    // and <link href> are fetched by the browser itself, so no shim can reach
    // them - they have to resolve relative to /trainflow/ instead. Making them
    // relative is enough because the iframe's URL carries the trailing slash.
    if (type.includes('text/html')) {
      const html = (await upstream.text())
        .replace(/\b(src|href)="\/(?!\/)/g, '$1="')
        .replace(/<head([^>]*)>/i, `<head$1>${TRAINFLOW_SHIM}`);
      res.writeHead(upstream.status, out);
      return res.end(html);
    }
    res.writeHead(upstream.status, out);
    res.end(Buffer.from(await upstream.arrayBuffer()));
  } catch (err) {
    console.warn(`[trainflow-proxy] ${url.pathname}: ${err.message}`);
    if (res.headersSent) return res.end();
    return sendJSON(res, 502, { error: 'training_unreachable', message: 'Training is set up but TrainFlow is not answering.' });
  }
}

/**
 * Relay the TrainFlow WebSocket. handleTrainflowProxy covers everything
 * fetch() can carry; this covers the one thing it cannot, and the embedded UI
 * is dead without it - /ws is the only source of the training log, the
 * running state, the hardware panel and the sample gallery (routes.go:235,
 * and the message handler in TrainFlow's app.js has no polling fallback).
 *
 * Nothing here speaks the WebSocket protocol. It repeats the client's
 * handshake upstream, hands the client whatever upstream answered, and then
 * the two sockets are just pipes - so no dependency, and frame semantics stay
 * TrainFlow's business. Gated exactly like the HTTP route: an upgrade carries
 * cookies, so the session is checked the same way, and the owner check is
 * repeated rather than assumed, because this path never touches
 * handleRequest.
 */
export function attachTrainflowUpgrade(srv) {
  srv.on('upgrade', (req, socket, head) => {
    // First, before anything can go wrong. A raw socket with no 'error'
    // listener *throws* the event, and uncaughtException is deliberately left
    // at Node's default here, so one client going away at the wrong moment
    // would take the whole server down with it - every in-flight generation
    // on a box five people share. A disconnect mid-handshake is ordinary, and
    // the refusal paths below end sockets that nobody is listening to yet.
    socket.on('error', () => socket.destroy());

    // `//` is a request line anyone can send and not a URL. Thrown here it
    // would be uncaught and stop the whole server.
    if (!URL.canParse(req.url, 'http://localhost')) return socket.destroy();
    const { pathname } = new URL(req.url, 'http://localhost');
    if (pathname !== '/trainflow/ws') return socket.destroy();

    const deny = (line) => socket.end(`HTTP/1.1 ${line}\r\nConnection: close\r\n\r\n`);
    if (auth.enabled) {
      const session = auth.identify(req);
      if (!session) return deny('401 Unauthorized');
      req.user = session.account;
    }
    if (!mayTrain(req)) return deny('403 Forbidden');
    if (!training.baseUrl) return deny('503 Service Unavailable');

    const target = new URL('/ws', training.baseUrl);
    // PromptForge's own cookies are not TrainFlow's business, and it has no
    // accounts to read them with.
    const { cookie, ...rest } = req.headers;
    const upstream = http.request({
      hostname: target.hostname,
      port: target.port,
      path: target.pathname,
      method: 'GET',
      headers: { ...rest, host: target.host },
    });

    upstream.on('upgrade', (ures, usocket, uhead) => {
      // Bytes that arrived glued to the handshake on either side are pushed
      // back in front of their own stream, so the pipes carry them in order.
      if (uhead?.length) usocket.unshift(uhead);
      if (head?.length) socket.unshift(head);
      socket.setNoDelay(true);
      usocket.setNoDelay(true);
      const headerLines = [];
      for (let i = 0; i < ures.rawHeaders.length; i += 2) {
        headerLines.push(`${ures.rawHeaders[i]}: ${ures.rawHeaders[i + 1]}`);
      }
      socket.write(`HTTP/1.1 101 Switching Protocols\r\n${headerLines.join('\r\n')}\r\n\r\n`);
      // Either end going away takes the other with it; an unheard 'error' on
      // a raw socket is thrown, and the net above should not be catching
      // something this ordinary.
      usocket.on('error', () => socket.destroy());
      socket.on('error', () => usocket.destroy());
      usocket.pipe(socket).pipe(usocket);
    });

    upstream.on('error', (err) => {
      console.warn(`[trainflow-proxy] ws: ${err.message}`);
      deny('502 Bad Gateway');
    });
    // TrainFlow answered the upgrade with an ordinary response, so there is
    // no socket to pipe - pass the status on rather than hanging the client.
    upstream.on('response', (ures) => deny(`${ures.statusCode} ${ures.statusMessage ?? ''}`.trim()));
    upstream.end();
  });
}
