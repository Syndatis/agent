import { Router } from 'express';

import { badRequest } from '../server/http-error.js';
import type { UpdateWatch } from '../services/UpdateWatch.js';

import { requireAuth } from './auth.js';

/** A failure of the system (a full disk, a permission) rather than a setting it refused. */
const isSystemError = (err: unknown): boolean => typeof (err as { code?: unknown } | null)?.code === 'string';

/** Updates from the upstream repository: status, settings, a check and an update (see UpdateWatch). */
export function createUpdatesRouter(watch: UpdateWatch): Router {
  const router = Router();
  router.use(requireAuth);
  router.get('/', async (_req, res) => {
    res.json(await watch.current());
  });
  router.post('/check', async (_req, res) => {
    res.json(await watch.check());
  });
  router.put('/config', async (req, res) => {
    try {
      res.json(await watch.saveConfig(req.body));
    } catch (err) {
      if (isSystemError(err)) throw err;
      throw badRequest(err instanceof Error ? err.message : String(err));
    }
  });
  // Starts the update and answers at once; the status says how it goes. 409 when there is nothing to do.
  router.post('/update', async (_req, res) => {
    res.status(202).json(await watch.updateNow());
  });
  return router;
}
