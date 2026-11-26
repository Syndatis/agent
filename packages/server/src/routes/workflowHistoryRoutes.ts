import { Router } from 'express';

import type { SessionStore } from '../services/SessionStore.js';

import { requireAuth } from './auth.js';

/**
 * Workflow history endpoints. Mounted at /api/workflow-history.
 *
 * Mirrors `chatHistoryRoutes` but for workflow executions: the sidebar
 * fetches recent runs from /sessions for triage, and clicking a row
 * opens it through /api/agent-sessions/:id (which routes through
 * SessionManager.getOrResumeSession and revives an in-memory session
 * around the persisted row). A run is deleted through
 * DELETE /api/agent-sessions/:id, which also stops it and releases what it
 * holds.
 *
 * Workflows get a synthetic title at start time (the config's `name` plus
 * an HH:MM timestamp), so there is no title-generation endpoint here.
 */
export function createWorkflowHistoryRouter(store: SessionStore): Router {
  const router = Router();
  router.use(requireAuth);

  router.get('/sessions', async (req, res) => {
    const raw = Number.parseInt(String(req.query.limit ?? '50'), 10);
    const limit = Number.isFinite(raw) && raw > 0 ? raw : 50;
    const sessions = await store.listRecentWorkflows(limit);
    res.status(200).json({ sessions });
  });

  router.get('/sessions/:id', async (req, res) => {
    const row = await store.getWorkflow(req.params.id);
    if (!row) {
      res.status(404).json({ error: `Workflow execution '${req.params.id}' not found.` });
      return;
    }
    // The agent snapshot is large and internal; resuming reads it server-side.
    const { agentSnapshot: _ignored, ...rest } = row;
    void _ignored;
    res.status(200).json({ execution: rest });
  });

  return router;
}
