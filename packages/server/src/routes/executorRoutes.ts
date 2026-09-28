import type { TaskExecutor } from '@syndatis-agent/session-view';
import { Router } from 'express';

import { getExecutorModels } from '../services/ExecutorModels.js';

import { requireAuth } from './auth.js';

export function createExecutorRouter(): Router {
  const router = Router();
  router.use(requireAuth);
  router.get('/:executor/models', async (req, res, next) => {
    const executor = req.params.executor as TaskExecutor;
    if (!['syndatis', 'claude-code', 'codex'].includes(executor)) { res.status(400).json({ error: 'Unknown executor.' }); return; }
    try {
      res.json(await getExecutorModels(executor, typeof req.query.connectionId === 'string' ? req.query.connectionId : undefined));
    } catch (error) { next(error); }
  });
  return router;
}
