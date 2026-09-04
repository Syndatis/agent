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
 * around the persisted row).
 *
 * No title-generation endpoint here yet: workflows already get a
 * synthetic title at start time (from the config's `name` plus an
 * HH:MM timestamp). A future LLM titling pass can land alongside the
 * chat-history one.
 */
export function createWorkflowHistoryRouter(store: SessionStore): Router {
  const router = Router();
  router.use(requireAuth);

  router.get('/sessions', async (req, res, next) => {
    try {
      const raw = Number.parseInt(String(req.query.limit ?? '50'), 10);
      const limit = Number.isFinite(raw) && raw > 0 ? raw : 50;
      const sessions = await store.listRecentWorkflows(limit);
      res.status(200).json({ sessions });
    } catch (err) {
      next(err);
    }
  });

  router.get('/sessions/:id', async (req, res, next) => {
    try {
      const row = await store.getWorkflow(req.params.id);
      if (!row) {
        res.status(404).json({ error: `Workflow execution '${req.params.id}' not found.` });
        return;
      }
      // Strip the agent_snapshot (large, internal) from the public
      // view — clients that need it use the resume endpoint instead.
      const { agentSnapshot: _ignored, ...rest } = row;
      void _ignored;
      res.status(200).json({ execution: rest });
    } catch (err) {
      next(err);
    }
  });

  router.delete('/sessions/:id', async (req, res, next) => {
    try {
      await store.deleteWorkflow(req.params.id);
      res.status(204).end();
    } catch (err) {
      next(err);
    }
  });

  return router;
}
