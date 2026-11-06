import { Router } from 'express';

import { workspaceRoot } from '../services/ServerRestart.js';
import type { SessionManager } from '../sessions/SessionManager.js';

import { requireAuth } from './auth.js';

export function createSelfImprovementRouter(sessions: SessionManager): Router {
  const router = Router();
  router.use(requireAuth);
  router.get('/', (_req, res, next) => {
    try { res.json({ directory: workspaceRoot() }); } catch (err) { next(err); }
  });
  router.post('/', async (req, res) => {
    try { res.status(201).json({ sessionId: await sessions.createSelfImprovement(req.body) }); }
    catch (err) { res.status(400).json({ error: err instanceof Error ? err.message : String(err) }); }
  });
  return router;
}
