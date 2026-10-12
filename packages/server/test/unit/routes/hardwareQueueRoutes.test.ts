/**
 * Who holds the GPU, without asking an agent to: the queue per resource, each
 * holder and waiter named by its session's title.
 */
import { RoundRobinHardwareQueue, setHardwareQueueProvider } from '@syndatis-agent/core/services';
import express, { type RequestHandler } from 'express';
import request from 'supertest';

import { createHardwareQueueRouter } from '../../../src/routes/hardwareQueueRoutes.js';

const sessions = {
  getSession: (id: string) =>
    id === 'sess_xdna' ? { getSnapshot: () => ({ title: 'XDNA NPU decode' }) } : undefined,
} as never;

function buildApp(authenticated = true): express.Application {
  const app = express();
  const stubSession: RequestHandler = (req, _res, next) => {
    (req as unknown as { session: unknown }).session = authenticated ? { apiKey: 'k' } : {};
    next();
  };
  app.use(stubSession);
  app.use('/api/hardware-queue', createHardwareQueueRouter(sessions));
  return app;
}

afterEach(() => setHardwareQueueProvider(undefined));

test('names who holds and who waits, with how long it has been held', async () => {
  const queue = new RoundRobinHardwareQueue();
  setHardwareQueueProvider(queue);
  await queue.acquire('sess_xdna', 'gpu', { label: 'device tests' });
  const waiting = queue.acquire('sess_bench', 'gpu', { label: 'llama-bench', timeoutMs: 60_000 }).catch(() => undefined);

  const res = await request(buildApp()).get('/api/hardware-queue');
  expect(res.status).toBe(200);
  const gpu = res.body.queues.find((q: { resource: string }) => q.resource === 'gpu');
  expect(gpu.holders).toEqual([
    expect.objectContaining({ sessionId: 'sess_xdna', title: 'XDNA NPU decode', label: 'device tests', heldMs: expect.any(Number) }),
  ]);
  expect(gpu.waiters).toEqual([expect.objectContaining({ sessionId: 'sess_bench', label: 'llama-bench' })]);
  expect(gpu.waiters[0].title).toBeUndefined();

  queue.releaseSession('sess_xdna');
  queue.releaseSession('sess_bench');
  await waiting;
});

test('requires auth, and says so when no queue is registered', async () => {
  expect((await request(buildApp(false)).get('/api/hardware-queue')).status).toBe(401);
  expect((await request(buildApp()).get('/api/hardware-queue')).status).toBe(503);
});
