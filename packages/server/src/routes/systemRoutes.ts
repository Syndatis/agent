import { Router } from 'express';

import { badRequest } from '../server/http-error.js';
import { RestartError, type ServerRestart } from '../services/ServerRestart.js';

import { requireAuth } from './auth.js';

export function createSystemRouter(restart: ServerRestart): Router {
  const router = Router();
  router.use(requireAuth);
  router.get('/status', (_req, res) => res.json(restart.status()));
  for (const route of ['restart', 'reload']) {
    router.post('/' + route, async (req, res) => {
      if (req.body?.buildCore !== undefined && typeof req.body.buildCore !== 'boolean') throw badRequest('buildCore must be a boolean.');
      try {
        const { commit, cancel, ...result } = await restart.prepare(route === 'reload' && req.body?.buildCore !== false);
        if (res.destroyed) { cancel(); return; }
        res.once('close', () => { if (!res.writableFinished) cancel(); });
        res.once('finish', commit);
        res.status(202).json(result);
      } catch (err) {
        // A refused restart says why, with the output of the check that
        // failed; anything else is a server fault for the last error handler.
        if (!(err instanceof RestartError)) throw err;
        res.status(err.status).json({ error: err.message, ...(err.result ?? {}) });
      }
    });
  }
  return router;
}
