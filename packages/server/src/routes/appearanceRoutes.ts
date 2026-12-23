import { addColorProfile, deleteColorProfile, getAppearance, updateAppearance, updateColorProfile } from '@syndatis-agent/core/services';
import { Router } from 'express';

import { proposePalettes } from '../services/palette-proposals.js';

import { requireAuth } from './auth.js';

/**
 * The instance's title and color profiles, mounted at /api/appearance.
 * Clients derive the design tokens from a profile's seed colors themselves
 * (core `lib/palette`), so no CSS crosses this API.
 */
export function createAppearanceRouter(propose: typeof proposePalettes = proposePalettes): Router {
  const router = Router();
  router.use(requireAuth);

  router.get('/', (_req, res) => {
    res.json(getAppearance());
  });
  router.put('/', (req, res) => {
    res.json(updateAppearance(req.body));
  });
  router.post('/profiles', (req, res) => {
    res.status(201).json(addColorProfile(req.body));
  });
  router.put('/profiles/:id', (req, res) => {
    res.json(updateColorProfile(req.params.id, req.body));
  });
  router.delete('/profiles/:id', (req, res) => {
    res.json(deleteColorProfile(req.params.id));
  });
  router.post('/propose', async (req, res) => {
    const abort = new AbortController();
    res.on('close', () => { if (!res.writableFinished) abort.abort(); });
    try {
      res.json(await propose(req.body, abort.signal));
    } catch (error) {
      // The user cancelled: nobody is left to answer.
      if (!abort.signal.aborted) throw error;
    }
  });
  return router;
}
