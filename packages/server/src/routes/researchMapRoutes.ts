import { Router } from 'express';

import { badRequest } from '../server/http-error.js';
import type { ResearchMap } from '../services/research/ResearchMap.js';

import { requireAuth } from './auth.js';

/** The research map: its areas and their subgroups, a note on each, and chats opened on several (see ResearchMap). */
export function createResearchMapRouter(map: ResearchMap): Router {
  const router = Router();
  router.use(requireAuth);
  router.get('/', async (_req, res) => {
    res.json(await map.view());
  });
  router.post('/regroup', async (_req, res) => {
    map.regroup();
    res.status(202).json(await map.view());
  });
  router.get('/areas/:id', async (req, res) => {
    res.json(await map.area(req.params.id));
  });
  router.post('/areas/:id/note', async (req, res) => {
    await map.writeNote(req.params.id);
    res.status(202).json(await map.area(req.params.id));
  });
  router.post('/areas/:id/subgroups', async (req, res) => {
    await map.split(req.params.id);
    res.status(202).json(await map.view());
  });
  router.post('/chat', async (req, res) => {
    const { areas, connectionId } = (req.body ?? {}) as { areas?: unknown; connectionId?: unknown };
    if (!Array.isArray(areas) || !areas.every((id): id is string => typeof id === 'string')) throw badRequest('areas is a list of area ids.');
    if (connectionId !== undefined && typeof connectionId !== 'string') throw badRequest('connectionId is a string.');
    res.status(201).json({ sessionId: await map.chat(areas, connectionId ? { connectionId } : {}) });
  });
  return router;
}
