import type { Request, RequestHandler } from 'express';

import { isTrustedOrigin, secretsEqual } from '../server/securityConfig.js';

import { authorizeStreamTicket } from './streamTicketStore.js';

/**
 * Gate a route on a valid auth credential. Accepts either:
 *
 *  - an existing `req.session.apiKey` (set by POST /api/sessions
 *    after a successful key handshake) whose key is still the per-launch
 *    sidecar token or an active key in `api_keys`, OR
 *  - an `x-api-key` header matching `SIDECAR_AUTH_TOKEN` (the
 *    per-launch shared secret the Rust shell injects into the
 *    desktop sidecar). The header path keeps the local sidecar
 *    usable when cross-origin cookie storage is unreliable, e.g.
 *    Tauri webviews calling http://127.0.0.1:<port> from a
 *    `tauri://localhost` origin.
 *  - a short-lived, path-scoped stream ticket for browser EventSource
 *    connections, which cannot attach custom headers.
 *  - an `x-api-key` header naming an ACTIVE key from `api_keys`. The
 *    lookup is cached for a minute per key, so a client that cannot hold
 *    the cookie is not a DB hit per request. The Android app needs it:
 *    its requests go through Rust with no cookie store.
 *
 * A request authenticated by the cookie alone may not change state when it
 * comes from another site (`crossSiteRefusal`): every port on one host is
 * the same site, so `SameSite=Lax` still sends the cookie from any page
 * served there.
 */
export const requireAuth: RequestHandler = (req, res, next) => {
  // A failure while checking goes to the error handler rather than leaving the request unanswered.
  Promise.resolve(requireAuthAsync(req, res, next)).catch(next);
};

/** Positive lookups of presented keys, by key → expiry (ms). */
const headerKeyCache = new Map<string, number>();
const HEADER_KEY_CACHE_MS = 60_000;

/**
 * Forget cached lookups. @internal Tests only: a revoked key is refused once
 * its cached lookup expires (a minute), so revocation needs no call here.
 */
export function clearHeaderKeyCache(): void {
  headerKeyCache.clear();
}

type KeyStore = { get: (sql: string, ...params: unknown[]) => Promise<unknown> };

async function isActiveDbKey(db: KeyStore | undefined, key: string): Promise<boolean> {
  const cached = headerKeyCache.get(key);
  if (cached !== undefined && cached > Date.now()) return true;
  if (!db) return false;
  try {
    const row = (await db.get('SELECT status FROM api_keys WHERE key = ?', key)) as
      | { status?: string }
      | undefined;
    if (row?.status !== 'active') return false;
  } catch {
    return false;
  }
  headerKeyCache.set(key, Date.now() + HEADER_KEY_CACHE_MS);
  return true;
}

const SAFE_METHODS = new Set(['GET', 'HEAD', 'OPTIONS']);

function firstHeader(value: string | string[] | undefined): string | undefined {
  const first = Array.isArray(value) ? value[0] : value;
  return typeof first === 'string' && first.trim() ? first.trim() : undefined;
}

/** Whether `origin` names the host this request was sent to (directly or through a proxy). */
function isRequestOrigin(origin: string, req: Request): boolean {
  let host: string;
  try {
    host = new URL(origin).host.toLowerCase();
  } catch {
    return false;
  }
  const hosts = [firstHeader(req.headers.host), firstHeader(req.headers['x-forwarded-host'])?.split(',')[0]?.trim()];
  return hosts.some((candidate) => candidate?.toLowerCase() === host);
}

/**
 * Why a state-changing request authenticated by the cookie alone is refused,
 * or undefined when it may go ahead. A page on another site (or another port
 * of this host) can make the browser send the cookie with a form post or a
 * simple fetch, but it cannot add an `x-api-key` header without a CORS
 * preflight this server refuses, so only cookie-only requests are checked.
 *
 * `Sec-Fetch-Site` decides when the browser sends it: `same-origin` and
 * `none` (typed or bookmarked) pass. Without it, an `Origin` naming another
 * host is refused. A request with neither header is not from a browser page.
 * The trusted cross-origin callers (the Tauri shells, CORS_ALLOWED_ORIGINS)
 * always pass.
 */
export function crossSiteRefusal(req: Request): string | undefined {
  if (SAFE_METHODS.has(req.method)) return undefined;
  const origin = firstHeader(req.headers.origin);
  if (origin && origin !== 'null' && isTrustedOrigin(origin)) return undefined;
  const site = firstHeader(req.headers['sec-fetch-site'])?.toLowerCase();
  if (site) {
    return site === 'same-origin' || site === 'none'
      ? undefined
      : `Refused a ${site} request authenticated only by the session cookie. Send the API key in the x-api-key header.`;
  }
  if (origin && !isRequestOrigin(origin, req)) {
    return 'Refused a request from another origin authenticated only by the session cookie. Send the API key in the x-api-key header.';
  }
  return undefined;
}

/**
 * Whether the key a cookie session holds is still good: the current sidecar
 * token, or a key `api_keys` still lists as active (cached a minute, so a
 * revoked key stops working within one). Routers mounted without the key
 * store (unit tests) have nothing to check against; `main.ts` attaches it to
 * every request.
 */
async function sessionKeyIsLive(req: Request, key: unknown): Promise<boolean> {
  const db = (req as { db?: KeyStore }).db;
  if (!db) return true;
  if (typeof key !== 'string') return false;
  const sidecarToken = process.env.SIDECAR_AUTH_TOKEN;
  if (sidecarToken && secretsEqual(key, sidecarToken)) return true;
  return isActiveDbKey(db, key);
}

function dropSession(req: Request): void {
  const session = req.session as (typeof req.session & { destroy?: (cb: (err?: unknown) => void) => void }) | undefined;
  if (typeof session?.destroy === 'function') {
    session.destroy((err) => { if (err) console.warn('[auth] could not delete a revoked session:', err); });
  } else if (session) {
    delete session.apiKey;
  }
}

const requireAuthAsync: RequestHandler = async (req, res, next) => {
  const streamTicket =
    typeof req.query.stream_ticket === 'string' ? req.query.stream_ticket : undefined;
  if (streamTicket) {
    const requestPath = req.originalUrl.split('?', 1)[0];
    if (authorizeStreamTicket(streamTicket, requestPath)) {
      next();
      return;
    }
    // A presented bearer credential must stand on its own. Falling through to
    // a valid cookie would leave an unused ticket replayable in the URL.
    res.status(401).json({ error: 'Invalid or expired stream ticket.' });
    return;
  }

  const headerKey = req.headers['x-api-key'];
  const presented = typeof headerKey === 'string' ? headerKey : undefined;
  const carriesHeaderCredential = presented !== undefined || /^Bearer\s/i.test(req.headers.authorization ?? '');

  const sessionKey = req.session?.apiKey;
  if (sessionKey) {
    if (await sessionKeyIsLive(req, sessionKey)) {
      const refusal = carriesHeaderCredential ? undefined : crossSiteRefusal(req);
      if (refusal) {
        res.status(403).json({ error: refusal });
        return;
      }
      next();
      return;
    }
    // Revoked since the login: the session goes, and a key sent with this
    // request may still stand on its own below.
    dropSession(req);
  }

  // Header keys are checked on every request and not written into the
  // session: a client that sends no cookie back would leave a stored
  // session per call.
  const sidecarToken = process.env.SIDECAR_AUTH_TOKEN;
  if (sidecarToken && presented && secretsEqual(presented, sidecarToken)) {
    next();
    return;
  }

  if (presented && (await isActiveDbKey((req as { db?: KeyStore }).db, presented))) {
    next();
    return;
  }

  res.status(401).json({
    error: 'Authentication required. POST /api/sessions with a valid x-api-key header first.',
  });
};
