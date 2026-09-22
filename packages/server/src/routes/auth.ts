import type { RequestHandler } from 'express';

import { secretsEqual } from '../server/securityConfig.js';

import { authorizeStreamTicket } from './streamTicketStore.js';

/**
 * Gate a route on a valid auth credential. Accepts either:
 *
 *  - an existing `req.session.apiKey` (set by POST /api/sessions
 *    after a successful key handshake), OR
 *  - an `x-api-key` header matching `SIDECAR_AUTH_TOKEN` (the
 *    per-launch shared secret the Rust shell injects into the
 *    desktop sidecar). The header path keeps the local sidecar
 *    usable when cross-origin cookie storage is unreliable, e.g.
 *    Tauri webviews calling http://127.0.0.1:<port> from a
 *    `tauri://localhost` origin.
 *  - a short-lived, path-scoped stream ticket for browser EventSource
 *    connections, which cannot attach custom headers.
 *
 *  - an `x-api-key` header naming an ACTIVE key from `api_keys`. The
 *    lookup is cached for a minute per key, so a client that cannot hold
 *    the cookie is not a DB hit per request. Needed by the Android app:
 *    its webview origin is `http://tauri.localhost`, the server is on a
 *    LAN address, and a `SameSite=Lax` cookie is never sent cross-site —
 *    the login succeeded and every call after it was refused.
 */
export const requireAuth: RequestHandler = (req, res, next) => {
  void requireAuthAsync(req, res, next);
};

/** Positive lookups of header-presented keys, by key → expiry (ms). */
const headerKeyCache = new Map<string, number>();
const HEADER_KEY_CACHE_MS = 60_000;

/** Forget cached lookups (tests, key revocation). */
export function clearHeaderKeyCache(): void {
  headerKeyCache.clear();
}

async function isActiveDbKey(
  db: { get: (sql: string, ...params: unknown[]) => Promise<unknown> } | undefined,
  key: string,
): Promise<boolean> {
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

  if (req.session?.apiKey) {
    next();
    return;
  }

  const sidecarToken = process.env.SIDECAR_AUTH_TOKEN;
  const headerKey = req.headers['x-api-key'];
  const presented = typeof headerKey === 'string' ? headerKey : undefined;
  if (sidecarToken && presented && secretsEqual(presented, sidecarToken)) {
    if (req.session) req.session.apiKey = presented;
    next();
    return;
  }

  if (presented && (await isActiveDbKey((req as { db?: Parameters<typeof isActiveDbKey>[0] }).db, presented))) {
    if (req.session) req.session.apiKey = presented;
    next();
    return;
  }

  res.status(401).json({
    error: 'Authentication required. POST /api/sessions with a valid x-api-key header first.',
  });
};
