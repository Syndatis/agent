import { getHardwareQueueProvider } from '@syndatis-agent/core/services/hardware-queue';
import { Router } from 'express';

import type { SessionManager } from '../sessions/SessionManager.js';

import { requireAuth } from './auth.js';

/**
 * Read-only view of the shared hardware queue: per resource, who holds it,
 * since when, and who waits — each named by its session's title. A chat sat
 * silent for an hour behind a GPU grant, and "who holds the GPU" could only be
 * asked through an agent's own tool call. Mounted at /api/hardware-queue.
 */
export function createHardwareQueueRouter(sessions: SessionManager): Router {
  const router = Router();
  router.use(requireAuth);

  router.get('/', (_req, res) => {
    const queue = getHardwareQueueProvider();
    if (!queue) {
      res.status(503).json({ error: 'No hardware queue is registered in this process.' });
      return;
    }
    const title = (sessionId: string): string | undefined => {
      try {
        return sessions.getSession(sessionId)?.getSnapshot().title ?? undefined;
      } catch {
        return undefined;
      }
    };
    const now = Date.now();
    res.json({
      queues: queue.status().map((q) => ({
        ...q,
        holders: q.holders.map((h) => ({ ...h, title: title(h.sessionId), heldMs: now - Date.parse(h.acquiredAt) })),
        waiters: q.waiters.map((w) => ({ ...w, title: title(w.sessionId) })),
      })),
    });
  });

  return router;
}
