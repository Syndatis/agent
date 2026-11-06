import { basename } from 'node:path';

import { Router } from 'express';

import type { ChatHistoryStore } from '../services/ChatHistoryStore.js';
import type { SessionStore } from '../services/SessionStore.js';
import { MAINTENANCE_WORKFLOWS } from '../services/TaskDashboard.js';

import { requireAuth } from './auth.js';

export function createCompletionRouter(chats: ChatHistoryStore, workflows: SessionStore): Router {
  const router = Router();
  router.use(requireAuth);
  router.get('/', async (req, res, next) => {
    const since = typeof req.query.since === 'string' ? req.query.since : '1970-01-01T00:00:00.000Z';
    if (!Number.isFinite(Date.parse(since))) { res.status(400).json({ error: 'Invalid since timestamp.' }); return; }
    try {
      const generatedAt = new Date().toISOString();
      const timestamp = new Date(since).toISOString();
      const [chatRows, workflowRows] = await Promise.all([chats.listCompletions(timestamp), workflows.listCompletions(timestamp)]);
      const completions = [
        ...chatRows,
        ...workflowRows.map((row) => ({ ...row, kind: 'workflow', maintenance: MAINTENANCE_WORKFLOWS.has(basename(row.workflowPath, '.json')) })),
      ].filter((row) => !row.parentSessionId);
      res.json({ generatedAt, completions });
    } catch (err) { next(err); }
  });
  return router;
}
