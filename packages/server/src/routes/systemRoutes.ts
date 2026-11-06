import { Router } from 'express';

import { RestartError, type ServerRestart } from '../services/ServerRestart.js';

import { requireAuth } from './auth.js';

export function createSystemRouter(restart: ServerRestart): Router {
  const router = Router();
  router.use(requireAuth);
  router.get('/status', (_req, res) => res.json(restart.status()));
  for (const route of ['restart', 'reload']) {
    router.post('/' + route, async (req, res) => {
      if (req.body?.buildCore !== undefined && typeof req.body.buildCore !== 'boolean') {
        res.status(400).json({ error: 'buildCore must be a boolean.' });
        return;
      }
      try {
        const { commit, cancel, ...result } = await restart.prepare(route === 'reload' && req.body?.buildCore !== false);
        if (res.destroyed) { cancel(); return; }
        res.once('close', () => { if (!res.writableFinished) cancel(); });
        res.once('finish', commit);
        res.status(202).json(result);
      } catch (err) {
        res.status(err instanceof RestartError ? err.status : 500).json({
          error: err instanceof Error ? err.message : String(err),
          ...(err instanceof RestartError && err.result ? err.result : {}),
        });
      }
    });
  }
  return router;
}
