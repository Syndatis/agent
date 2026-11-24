import { Router, type NextFunction, type Response } from 'express';

import { DashboardError, type TaskDashboard } from '../services/TaskDashboard.js';

import { requireAuth } from './auth.js';

/**
 * The dashboard: running and paused tasks across every project, their quick
 * status reports, pause / resume, the activity timeline, and the dashboard's
 * own chat. Mounted at /api/dashboard.
 */
export function createDashboardRouter(dashboard: TaskDashboard): Router {
  const router = Router();
  router.use(requireAuth);

  const fail = (res: Response, err: unknown, next: NextFunction) => {
    if (err instanceof DashboardError) res.status(err.status).json({ error: err.message });
    else next(err);
  };

  router.get('/', async (req, res, next) => {
    try {
      const hours = Number(req.query.hours);
      res.json(await dashboard.get(Number.isFinite(hours) && hours > 0 ? hours : 24));
    } catch (err) {
      fail(res, err, next);
    }
  });

  router.post('/chat', async (_req, res, next) => {
    try {
      res.json({ sessionId: await dashboard.chat() });
    } catch (err) {
      fail(res, err, next);
    }
  });

  router.post('/chat/restart', async (req, res, next) => {
    try {
      const sessionId = req.body?.sessionId;
      if (typeof sessionId !== 'string' || !sessionId.trim()) throw new DashboardError('A dashboard chat session ID is required.', 400);
      res.json({ sessionId: await dashboard.chat(sessionId.trim()) });
    } catch (err) {
      fail(res, err, next);
    }
  });

  router.post('/tasks/:id/pause', async (req, res, next) => {
    try {
      res.json({ pause: await dashboard.pause(req.params.id) });
    } catch (err) {
      fail(res, err, next);
    }
  });

  router.post('/tasks/:id/resume', async (req, res, next) => {
    try {
      const note = typeof req.body?.note === 'string' ? req.body.note.slice(0, 4000) : undefined;
      res.json(await dashboard.resume(req.params.id, note));
    } catch (err) {
      fail(res, err, next);
    }
  });

  router.post('/tasks/:id/status', async (req, res, next) => {
    try {
      res.json({ report: await dashboard.statusReport(req.params.id) });
    } catch (err) {
      fail(res, err, next);
    }
  });

  return router;
}
