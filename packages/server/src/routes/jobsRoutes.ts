import type { JobInput } from '@syndatis-agent/core/services';
import { Router } from 'express';

import { badRequest } from '../server/http-error.js';
import type { JobScheduler } from '../services/JobScheduler.js';

import { requireAuth } from './auth.js';

const isRecord = (value: unknown): value is Record<string, unknown> => typeof value === 'object' && value !== null && !Array.isArray(value);

/** Scheduled jobs as the user manages them: every project's, with nothing to authorize. */
export function createJobsRouter(jobs: JobScheduler): Router {
  const router = Router();
  router.use(requireAuth);
  router.get('/', (_req, res) => {
    res.json({ jobs: jobs.all(), running: jobs.running() });
  });
  router.post('/', async (req, res) => {
    const body: unknown = req.body;
    if (!isRecord(body) || !isRecord(body.trigger) || !isRecord(body.action)) throw badRequest('A job needs a name, a trigger and an action.');
    const text = (key: string) => (typeof body[key] === 'string' && body[key] ? { [key]: body[key] } : {});
    res.status(201).json(await jobs.createForUser({
      name: typeof body.name === 'string' ? body.name : '',
      trigger: body.trigger as JobInput['trigger'], action: body.action as JobInput['action'],
      ...(body.repeat === true ? { repeat: true } : {}), ...(body.maxRuns !== undefined ? { maxRuns: Number(body.maxRuns) } : {}),
      ...text('projectId'), ...text('taskId'),
    }));
  });
  router.patch('/:id', (req, res) => {
    const { name, prompt, status } = (req.body ?? {}) as Record<string, unknown>;
    if (status !== undefined && status !== 'active' && status !== 'paused') throw badRequest('status is active or paused.');
    if ((name !== undefined && typeof name !== 'string') || (prompt !== undefined && typeof prompt !== 'string')) throw badRequest('name and prompt are strings.');
    res.json(jobs.edit(req.params.id, { name, prompt, status }));
  });
  router.delete('/:id', (req, res) => {
    jobs.delete(req.params.id);
    res.json({ ok: true });
  });
  router.post('/:id/run', async (req, res) => {
    res.json(await jobs.fireNow(req.params.id));
  });
  return router;
}
