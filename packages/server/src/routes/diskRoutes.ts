import { saveDiskConfig } from '@syndatis-agent/core/services';
import { Router } from 'express';

import { badRequest } from '../server/http-error.js';
import type { DiskWatch } from '../services/DiskWatch.js';

import { requireAuth } from './auth.js';

/** A failure of the system (a full disk, a permission) rather than a setting it refused. */
const isSystemError = (err: unknown): boolean => typeof (err as { code?: unknown } | null)?.code === 'string';

/** The disk-space alert, its settings and the cleanup (see DiskWatch). */
export function createDiskRouter(watch: DiskWatch, save: typeof saveDiskConfig = saveDiskConfig): Router {
  const router = Router();
  router.use(requireAuth);
  router.get('/', async (_req, res) => {
    res.json(await watch.status());
  });
  router.post('/check', async (_req, res) => {
    res.json(await watch.check());
  });
  router.put('/config', async (req, res) => {
    try {
      await save(req.body);
    } catch (err) {
      if (isSystemError(err)) throw err;
      throw badRequest(err instanceof Error ? err.message : String(err));
    }
    res.json(await watch.check());
  });
  router.post('/cleanup', async (req, res) => {
    const device = req.body?.device;
    if (device !== undefined && typeof device !== 'string') throw badRequest('device must be a string.');
    // DiskWatch refuses a second cleanup (409) and an unknown disk (404) itself.
    const run = await watch.cleanupNow(device);
    res.status(run.error ? 409 : 201).json(run.error ? { error: run.error, run } : run);
  });
  return router;
}
