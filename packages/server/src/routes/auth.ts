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
 * DB-backed keys still require the cookie path — they go through
 * POST /api/sessions explicitly so the lookup happens once.
 */
export const requireAuth: RequestHandler = (req, res, next) => {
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

  res.status(401).json({
    error: 'Authentication required. POST /api/sessions with a valid x-api-key header first.',
  });
};
