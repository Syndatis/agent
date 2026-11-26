import { Router } from 'express';

import { workspaceRoot } from '../server/paths.js';
import type { SessionManager } from '../sessions/SessionManager.js';

import { requireAuth } from './auth.js';

export function createSelfImprovementRouter(sessions: SessionManager): Router {
  const router = Router();
  router.use(requireAuth);
  router.get('/', (_req, res) => {
    res.json({ directory: workspaceRoot() });
  });
  // A request the validation refuses is a 400 with its reason; anything else is a server fault.
  router.post('/', async (req, res) => {
    res.status(201).json({ sessionId: await sessions.createSelfImprovement(req.body) });
  });
  return router;
}
