import { saveDiskConfig } from '@syndatis-agent/core/services';
import { Router } from 'express';

import type { DiskWatch } from '../services/DiskWatch.js';

import { requireAuth } from './auth.js';

/** The disk-space alert, its settings and the cleanup (see DiskWatch). */
export function createDiskRouter(watch: DiskWatch, save: typeof saveDiskConfig = saveDiskConfig): Router {
  const router = Router();
  router.use(requireAuth);
  router.get('/', async (_req, res, next) => {
    try { res.json(await watch.status()); } catch (err) { next(err); }
  });
  router.post('/check', async (_req, res, next) => {
    try { res.json(await watch.check()); } catch (err) { next(err); }
  });
  router.put('/config', async (req, res, next) => {
    try {
      await save(req.body);
    } catch (err) {
      res.status(400).json({ error: err instanceof Error ? err.message : String(err) });
      return;
    }
    try { res.json(await watch.check()); } catch (err) { next(err); }
  });
  router.post('/cleanup', async (req, res) => {
    const device = req.body?.device;
    if (device !== undefined && typeof device !== 'string') {
      res.status(400).json({ error: 'device must be a string.' });
      return;
    }
    try {
      const run = await watch.cleanupNow(device);
      res.status(run.error ? 409 : 201).json(run.error ? { error: run.error, run } : run);
    } catch (err) {
      const message = err instanceof Error ? err.message : String(err);
      res.status(/already running/.test(message) ? 409 : 404).json({ error: message });
    }
  });
  return router;
}
