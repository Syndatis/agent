import { Router } from 'express';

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

  router.get('/', async (req, res) => {
    const hours = Number(req.query.hours);
    res.json(await dashboard.get(Number.isFinite(hours) && hours > 0 ? hours : 24));
  });

  router.post('/chat', async (_req, res) => {
    res.json({ sessionId: await dashboard.chat() });
  });

  router.post('/chat/restart', async (req, res) => {
    const sessionId = req.body?.sessionId;
    if (typeof sessionId !== 'string' || !sessionId.trim()) throw new DashboardError('A dashboard chat session ID is required.', 400);
    res.json({ sessionId: await dashboard.chat(sessionId.trim()) });
  });

  router.post('/tasks/:id/pause', async (req, res) => {
    res.json({ pause: await dashboard.pause(req.params.id) });
  });

  router.post('/tasks/:id/resume', async (req, res) => {
    const note = typeof req.body?.note === 'string' ? req.body.note.slice(0, 4000) : undefined;
    res.json(await dashboard.resume(req.params.id, note));
  });

  router.post('/tasks/:id/status', async (req, res) => {
    res.json({ report: await dashboard.statusReport(req.params.id) });
  });

  return router;
}
