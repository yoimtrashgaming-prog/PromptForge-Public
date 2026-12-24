// Signing in and out.
import { auth } from './context.mjs';
import { SESSION_COOKIE } from '../auth.mjs';
import { readBody, sendJSON } from './http.mjs';

// ───────────────────────────── auth routes ─────────────────────────────

/**
 * Whether this request arrived over TLS.
 *
 * Direct http on the tailnet it is not, and a Secure cookie would simply never
 * be sent — which is why the flag was absent outright until now. Behind
 * `tailscale serve`, which is what config/server.yaml recommends for the real
 * deployment, the app is proxied on plain http from 127.0.0.1 while the
 * browser is on https, and `x-forwarded-proto` is the only thing that says so.
 *
 * Trusted because nothing but the local proxy can reach this process: `bind`
 * is 127.0.0.1 and the tailnet is the boundary. A header like this must never
 * be trusted on a socket the internet can open — the day anything is exposed
 * beyond the tailnet, this is one of the things that has to change with it.
 */
function isSecureRequest(req) {
  const proto = String(req?.headers?.['x-forwarded-proto'] ?? '').split(',')[0].trim();
  return proto === 'https' || Boolean(req?.socket?.encrypted);
}

/**
 * One cookie definition for both setting and clearing.
 *
 * Split apart, the two drifted: a clear that omits an attribute the set used
 * writes a *different* cookie rather than removing the one that exists, and
 * the session survives a sign-out. Same attributes, one place.
 */
function sessionCookie(req, value, maxAgeSeconds) {
  return (
    `${SESSION_COOKIE}=${value}; HttpOnly; SameSite=Lax; Path=/; Max-Age=${maxAgeSeconds}` +
    (isSecureRequest(req) ? '; Secure' : '')
  );
}

export function setSessionCookie(res, token, req) {
  res.setHeader('set-cookie', [sessionCookie(req, token, auth.sessionMaxAgeSeconds)]);
}

function clearSessionCookie(res, req) {
  res.setHeader('set-cookie', [sessionCookie(req, '', 0)]);
}

/** Everything under /api/auth/. Reachable without a session, by definition. */
export async function handleAuth(req, res, pathname) {
  if (req.method === 'GET' && pathname === '/api/auth/me') {
    if (!auth.enabled) {
      // With auth off there is nobody to be: the frontend uses this to know
      // it must not draw a login wall.
      return sendJSON(res, 200, { auth_enabled: false, authenticated: true, user: null });
    }
    const session = auth.identify(req);
    return sendJSON(res, 200, {
      auth_enabled: true,
      authenticated: Boolean(session),
      // Tells the very first visitor that registering the owner name claims
      // the box, rather than leaving them staring at a gate nobody can open.
      owner_registered: auth.ownerExists(),
      // The owner is the only account with a password, so the form reveals a
      // password box only when the typed name matches this. Not a secret —
      // it is already visible in config and in the admin list — and the
      // server enforces the password regardless of what the form shows.
      owner: auth.ownerName || null,
      user: session ? auth.publicAccount(session.account) : null,
    });
  }

  if (!auth.enabled) {
    return sendJSON(res, 404, {
      error: 'auth_disabled',
      message: 'Accounts are disabled on this server.',
    });
  }

  if (req.method === 'POST' && pathname === '/api/auth/register') {
    const body = await readBody(req, 64 * 1024);
    const account = await auth.register({
      username: body.username,
      password: body.password,
      display_name: body.display_name,
      referral: body.referral,
    });
    // Approved only in the bootstrap case where this call claimed the owner
    // account; everyone else is pending and gets no session.
    if (account.status === 'approved') {
      const { token } = await auth.login({ username: body.username, password: body.password });
      setSessionCookie(res, token, req);
    }
    return sendJSON(res, 201, { user: account });
  }

  if (req.method === 'POST' && pathname === '/api/auth/login') {
    const body = await readBody(req, 64 * 1024);
    const { account, token } = await auth.login({
      username: body.username,
      password: body.password,
    });
    setSessionCookie(res, token, req);
    return sendJSON(res, 200, { user: account });
  }

  if (req.method === 'POST' && pathname === '/api/auth/logout') {
    const session = auth.identify(req);
    if (session) auth.logout(session.token);
    clearSessionCookie(res, req);
    return sendJSON(res, 200, { ok: true });
  }

  return sendJSON(res, 404, { error: 'not_found', message: `No route for ${pathname}` });
}
