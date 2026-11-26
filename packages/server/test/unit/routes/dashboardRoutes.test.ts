/**
 * The dashboard's routes: its own refusals go out with their status and
 * message (also a 503 or 504, whose message the last error handler would
 * hide), anything else reaches the last error handler.
 */
import express from 'express';
import request from 'supertest';

import { createDashboardRouter } from '../../../src/routes/dashboardRoutes.js';
import { errorHandler } from '../../../src/server/errorHandler.js';
import { DashboardError, type TaskDashboard } from '../../../src/services/TaskDashboard.js';

vi.mock('../../../src/routes/auth.js', () => ({ requireAuth: (_req: unknown, _res: unknown, next: () => void) => next() }));

function app(dashboard: Partial<TaskDashboard>) {
  const server = express();
  server.use(express.json());
  server.use('/api/dashboard', createDashboardRouter(dashboard as TaskDashboard));
  server.use(errorHandler);
  return server;
}

beforeEach(() => { vi.spyOn(console, 'error').mockImplementation(() => {}); });
afterEach(() => { vi.restoreAllMocks(); });

test('answers with the dashboard, and passes the hours asked for', async () => {
  const get = vi.fn(async () => ({ running: [] }));
  const response = await request(app({ get } as never)).get('/api/dashboard?hours=6');
  expect(response.body).toEqual({ running: [] });
  expect(get).toHaveBeenCalledWith(6);
});

test("the dashboard's refusals keep their status and message", async () => {
  const server = app({
    statusReport: async () => { throw new DashboardError('The status report took too long.', 504); },
    resume: async () => { throw new DashboardError("'x' is not paused.", 404); },
  });
  expect((await request(server).post('/api/dashboard/tasks/x/status')).body).toEqual({ error: 'The status report took too long.' });
  const resumed = await request(server).post('/api/dashboard/tasks/x/resume').send({});
  expect(resumed.status).toBe(404);
  expect(resumed.body).toEqual({ error: "'x' is not paused." });
  const restart = await request(server).post('/api/dashboard/chat/restart').send({});
  expect(restart.status).toBe(400);
});

test('any other failure is left to the last error handler', async () => {
  const response = await request(app({ pause: async () => { throw new Error('database is locked'); } })).post('/api/dashboard/tasks/x/pause');
  expect(response.status).toBe(500);
  expect(response.body).toEqual({ error: 'An internal server error occurred.' });
});
