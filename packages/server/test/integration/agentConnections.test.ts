import { ConnectionService, FileService } from '@syndatis-agent/core/services';
import express from 'express';
import request from 'supertest';

import { createAgentConnectionsRouter } from '../../src/routes/agentConnectionsRoutes.js';
import { createConnectionsRouter } from '../../src/routes/connectionsRoutes.js';
import { errorHandler } from '../../src/server/errorHandler.js';
import { activeAgentLogin, cancelAgentLogin, getAgentLogin, startAgentLogin } from '../../src/services/agent/login.js';
import { getAgentAuth } from '../../src/services/agent/status.js';
import { getAgentUsage } from '../../src/services/agent/usage.js';

vi.mock('../../src/services/agent/status.js', () => ({ getAgentAuth: vi.fn(), invalidateAgentAuth: vi.fn() }));
vi.mock('../../src/services/agent/usage.js', () => ({ getAgentUsage: vi.fn() }));
vi.mock('../../src/services/agent/login.js', () => ({ startAgentLogin: vi.fn(), getAgentLogin: vi.fn(), cancelAgentLogin: vi.fn(), activeAgentLogin: vi.fn() }));
const auth = { provider: 'codex' as const, binary: { found: true }, authenticated: true, checkedAt: '2026-11-15T00:00:00Z' };
const login = { id: 'login-test', provider: 'codex' as const, state: 'waiting' as const, startedAt: auth.checkedAt };
function app(authenticated = true) {
  const app = express(); app.use(express.json());
  app.use((req, _res, next) => { (req as any).session = authenticated ? { apiKey: true } : {}; next(); });
  app.use('/api/connections', createAgentConnectionsRouter(), createConnectionsRouter());
  app.use(errorHandler);
  return app;
}
beforeEach(() => {
  vi.spyOn(ConnectionService, 'getConnection').mockImplementation(async (id) => id === 'missing' ? null : ({ id, name: id, provider: id === 'text' ? 'openai' : 'codex' }));
  vi.mocked(getAgentAuth).mockResolvedValue(auth);
  vi.mocked(getAgentUsage).mockResolvedValue({ provider: 'codex', available: false, windows: [], fetchedAt: auth.checkedAt });
  vi.mocked(startAgentLogin).mockResolvedValue(login); vi.mocked(getAgentLogin).mockReturnValue(login);
  vi.mocked(cancelAgentLogin).mockResolvedValue({ ...login, state: 'cancelled' });
});
afterEach(() => vi.restoreAllMocks());

test('all four routes require authentication and a CLI connection', async () => {
  for (const [method, suffix] of [['get', ''], ['post', '/login'], ['get', '/login/id'], ['delete', '/login/id']] as const) {
    await request(app(false))[method](`/api/connections/cli/agent${suffix}`).expect(401);
    await request(app())[method](`/api/connections/missing/agent${suffix}`).expect(404);
    await request(app())[method](`/api/connections/text/agent${suffix}`).expect(400);
  }
});
test('status, usage, start, poll and cancel return their wire shapes', async () => {
  expect((await request(app()).get('/api/connections/cli/agent?usage=1').expect(200)).body).toMatchObject({ auth, usage: { available: false } });
  expect((await request(app()).post('/api/connections/cli/agent/login').expect(202)).body).toEqual({ login });
  expect((await request(app()).get('/api/connections/cli/agent/login/id').expect(200)).body).toEqual({ login });
  expect((await request(app()).delete('/api/connections/cli/agent/login/id').expect(200)).body.login.state).toBe('cancelled');
  vi.mocked(getAgentLogin).mockReturnValue({ ...login, provider: 'claude-code' });
  await request(app()).get('/api/connections/cli/agent/login/id').expect(404);
});
test('test-connection uses CLI status without creating an executor', async () => {
  const executor = vi.spyOn(ConnectionService, 'createExecutor');
  expect((await request(app()).post('/api/connections/test').send({ provider: 'codex' }).expect(200)).body).toMatchObject({ success: true, auth, modalities: { image: false } });
  expect(executor).not.toHaveBeenCalled();
});
test('status carries the sign-in under way for that CLI, and nothing when there is none', async () => {
  expect((await request(app()).get('/api/connections/cli/agent').expect(200)).body).not.toHaveProperty('login');
  vi.mocked(activeAgentLogin).mockImplementation((provider) => provider === 'codex' ? login : undefined);
  expect((await request(app()).get('/api/connections/cli/agent').expect(200)).body).toMatchObject({ auth, login });
  expect(activeAgentLogin).toHaveBeenLastCalledWith('codex');
});
test('PUT refuses a change between a CLI and a text provider with 400, and unsets a model or effort sent as null', async () => {
  const saved: Record<string, any> = {
    cli: { id: 'cli', name: 'CLI', provider: 'codex', model: 'first', reasoningEffort: 'high' },
    text: { id: 'text', name: 'Text', provider: 'openai', apiKey: 'k', model: 'm' },
  };
  vi.mocked(ConnectionService.getConnection).mockImplementation(async (id) => saved[id] ?? null);
  const save = vi.spyOn(FileService, 'saveConnectionConfig').mockResolvedValue(undefined as never);
  const crossing = 'A connection cannot change between a CLI and a text provider; create a new connection.';
  expect((await request(app()).put('/api/connections/text').send({ provider: 'claude-code' }).expect(400)).body.error).toBe(crossing);
  expect((await request(app()).put('/api/connections/cli').send({ provider: 'openai', apiKey: 'k' }).expect(400)).body.error).toBe(crossing);
  expect(save).not.toHaveBeenCalled();
  const cleared = (await request(app()).put('/api/connections/cli').send({ provider: 'codex', model: null, reasoningEffort: null }).expect(200)).body.connection;
  expect(cleared).not.toHaveProperty('model'); expect(cleared).not.toHaveProperty('reasoningEffort');
  expect(save.mock.calls.at(-1)?.[1]).not.toHaveProperty('model');
  // A model change that names no effort drops the old one, which the new model may not take.
  const moved = (await request(app()).put('/api/connections/cli').send({ model: 'second' }).expect(200)).body.connection;
  expect(moved).toMatchObject({ model: 'second' }); expect(moved).not.toHaveProperty('reasoningEffort');
  expect((await request(app()).put('/api/connections/cli').send({ model: 'second', reasoningEffort: 'low' }).expect(200)).body.connection).toMatchObject({ model: 'second', reasoningEffort: 'low' });
  expect((await request(app()).put('/api/connections/cli').send({ name: 'Renamed' }).expect(200)).body.connection).toMatchObject({ model: 'first', reasoningEffort: 'high' });
});
