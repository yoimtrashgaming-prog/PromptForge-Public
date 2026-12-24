// Who is asking, and what they may do.
import { auth, config } from './context.mjs';
import { safeUsername } from '../storage.mjs';

/**
 * Whoever is asking.
 *
 * With auth on this is the signed session and nothing else — the router has
 * already refused anyone without one, so `req.user` is always an approved
 * account by the time a handler runs.
 *
 * With auth off it falls back to the pre-accounts header, which is what the
 * suites written before this existed still use. That path is dev-only: the
 * header is trivially forged, which is exactly why it stopped being the
 * mechanism in the first place.
 */
export const whoIs = (req) =>
  req.user?.username ??
  safeUsername(req.headers['x-promptforge-user'], config.owner_username ?? 'owner');

export const isOwner = (req) =>
  auth.enabled
    ? Boolean(req.user?.is_owner)
    : req.headers['x-promptforge-user'] === config.owner_username;

// The admin routes the owner can hand to a named account, and the grant each
// one needs. Everything under /api/admin/ that is absent from this map is the
// owner's alone — which is the correct direction for a route added later to
// fail in. See GRANTS in server/auth.mjs for why offload is the only entry.
const ADMIN_GRANTS = {
  '/api/admin/models/unload': 'offload',
};
// Whole subtrees a grant opens (26 Sep 2026): every Tab 2 route needs `train`.
const ADMIN_GRANT_PREFIXES = [['/api/admin/training/', 'train']];
export const grantFor = (pathname) =>
  ADMIN_GRANTS[pathname] ?? ADMIN_GRANT_PREFIXES.find(([p]) => pathname.startsWith(p))?.[1] ?? null;

// Tab 2's pages and its WebSocket are not under /api/admin/, so they ask this
// directly: the owner, or an account holding `train`.
export const mayTrain = (req) => isOwner(req) || auth.can(req.user, 'train');

// Render routes are under /api/render/, not /api/admin/, so they ask this:
// the owner, or an account holding `render`. Checked on every one of them.
export const mayRender = (req) => isOwner(req) || auth.can(req.user, 'render');

// LoRA captions (/api/caption): the owner, or an account holding `caption`.
export const mayCaption = (req) => isOwner(req) || auth.can(req.user, 'caption');

// With auth disabled there are no accounts to hold a grant, so this answers
// false and the isOwner header path is the whole of the check.
export const mayAdmin = (req, pathname) =>
  isOwner(req) || (grantFor(pathname) ? auth.can(req.user, grantFor(pathname)) : false);
