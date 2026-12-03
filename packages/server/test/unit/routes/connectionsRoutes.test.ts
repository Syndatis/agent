import { mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';

import { ConnectionService } from '@syndatis-agent/core/services';
import express, { type RequestHandler } from 'express';
import request from 'supertest';


import { createConnectionsRouter } from '../../../src/routes/connectionsRoutes.js';
import { invalidateAgentAuth } from '../../../src/services/agent/status.js';
import { storedKeyPlaceholder } from '../../../src/services/connection-keys.js';

vi.mock('@syndatis-agent/core/services', () => ({
  ConnectionService: {
    listConnections: vi.fn(),
    getConnection: vi.fn(),
    createConnection: vi.fn(),
    updateConnection: vi.fn(),
    deleteConnection: vi.fn(),
    duplicateConnection: vi.fn(),
    testConnection: vi.fn(),
    exportConnection: vi.fn(),
    importConnection: vi.fn(),
    setConnectionActive: vi.fn(),
    resolveDefaultNative: vi.fn(),
    setDefaultNativeConnectionId: vi.fn(),
    probeModalities: vi.fn(),
  },
}));

const Mocked = ConnectionService as unknown as Record<string, ReturnType<typeof vi.fn>>;

function buildApp(authenticated = true): express.Application {
  const app = express();
  app.use(express.json());
  const stubSession: RequestHandler = (req, _res, next) => {
    (req as any).session = authenticated ? { apiKey: 'k' } : {};
    next();
  };
  app.use(stubSession);
  app.use('/api/connections', createConnectionsRouter());
  return app;
}

describe('connectionsRoutes', () => {
  beforeEach(() => vi.clearAllMocks());

  test('unauthenticated requests get 401', async () => {
    const res = await request(buildApp(false)).get('/api/connections');
    expect(res.status).toBe(401);
  });

  describe('GET /', () => {
    test('returns list', async () => {
      Mocked.listConnections.mockResolvedValue([{ id: 'a' }]);
      const res = await request(buildApp()).get('/api/connections');
      expect(res.status).toBe(200);
      expect(res.body).toEqual({ connections: [{ id: 'a' }] });
    });
  });

  describe('/default-native', () => {
    test('reports the chosen native default and what is used in its place', async () => {
      Mocked.resolveDefaultNative.mockResolvedValue({ chosenId: null, effectiveId: 'mistral', source: 'first-active' });
      const res = await request(buildApp()).get('/api/connections/default-native');
      expect(res.status).toBe(200);
      expect(res.body).toEqual({ id: null, effectiveId: 'mistral', source: 'first-active' });
    });
    test('sets it, and answers a refusal as 400 with its reason', async () => {
      Mocked.resolveDefaultNative.mockResolvedValue({ chosenId: 'go', effectiveId: 'go', source: 'native' });
      const res = await request(buildApp()).put('/api/connections/default-native').send({ id: 'go' });
      expect(res.status).toBe(200);
      expect(Mocked.setDefaultNativeConnectionId).toHaveBeenCalledWith('go');
      expect(res.body).toEqual({ id: 'go', effectiveId: 'go', source: 'native' });

      expect((await request(buildApp()).put('/api/connections/default-native').send({ id: 3 })).status).toBe(400);

      Mocked.setDefaultNativeConnectionId.mockRejectedValue(Object.assign(new Error('pick a text connection'), { status: 400 }));
      const app = buildApp();
      app.use(((err, _req, r, _next) => { r.status(err.status ?? 500).json({ error: err.message }); }) as express.ErrorRequestHandler);
      const refused = await request(app).put('/api/connections/default-native').send({ id: 'cli' });
      expect(refused.status).toBe(400);
      expect(refused.body.error).toBe('pick a text connection');
    });
  });

  describe('PUT /:id/active', () => {
    test('deactivates and activates a connection without touching the rest of it', async () => {
      Mocked.setConnectionActive.mockResolvedValue({ id: 'go', active: false });
      const res = await request(buildApp()).put('/api/connections/go/active').send({ active: false });
      expect(res.status).toBe(200);
      expect(Mocked.setConnectionActive).toHaveBeenCalledWith('go', false);
      expect(res.body.connection).toEqual({ id: 'go', active: false });
    });
    test('needs a boolean, and a connection that exists', async () => {
      expect((await request(buildApp()).put('/api/connections/go/active').send({ active: 'no' })).status).toBe(400);
      Mocked.setConnectionActive.mockResolvedValue(null);
      expect((await request(buildApp()).put('/api/connections/gone/active').send({ active: true })).status).toBe(404);
    });
  });

  describe('GET /:id', () => {
    test('returns 404 when missing', async () => {
      Mocked.getConnection.mockResolvedValue(null);
      const res = await request(buildApp()).get('/api/connections/x');
      expect(res.status).toBe(404);
    });
    test('returns connection', async () => {
      Mocked.getConnection.mockResolvedValue({ id: 'x' });
      const res = await request(buildApp()).get('/api/connections/x');
      expect(res.status).toBe(200);
      expect(res.body.connection).toEqual({ id: 'x' });
    });
  });

  describe('POST /', () => {
    test('creates a connection', async () => {
      Mocked.createConnection.mockResolvedValue({ id: 'new' });
      const res = await request(buildApp())
        .post('/api/connections')
        .send({ id: 'new', name: 'N', provider: 'openai' });
      expect(res.status).toBe(201);
      expect(Mocked.createConnection).toHaveBeenCalledWith({ id: 'new', name: 'N', provider: 'openai' });
      expect(res.body.connection).toEqual({ id: 'new' });
    });
    test('rejects non-object body', async () => {
      const res = await request(buildApp()).post('/api/connections').send('not-an-object');
      expect(res.status).toBe(400);
    });
    test('propagates service error via 500', async () => {
      Mocked.createConnection.mockRejectedValue(new Error('dup'));
      const res = await request(buildApp()).post('/api/connections').send({ id: 'a' });
      expect(res.status).toBe(500);
    });
  });

  describe('PUT /:id', () => {
    test('updates and returns connection', async () => {
      Mocked.updateConnection.mockResolvedValue({ id: 'x', name: 'new' });
      const res = await request(buildApp()).put('/api/connections/x').send({ name: 'new' });
      expect(res.status).toBe(200);
      expect(Mocked.updateConnection).toHaveBeenCalledWith('x', { name: 'new' });
    });
    test('404 when missing', async () => {
      Mocked.updateConnection.mockResolvedValue(null);
      const res = await request(buildApp()).put('/api/connections/x').send({ name: 'x' });
      expect(res.status).toBe(404);
    });
  });

  describe('DELETE /:id', () => {
    test('204 on success', async () => {
      Mocked.deleteConnection.mockResolvedValue(true);
      const res = await request(buildApp()).delete('/api/connections/x');
      expect(res.status).toBe(204);
    });
    test('404 when missing', async () => {
      Mocked.deleteConnection.mockResolvedValue(false);
      const res = await request(buildApp()).delete('/api/connections/x');
      expect(res.status).toBe(404);
    });
  });

  describe('POST /:id/duplicate', () => {
    test('201 with copy', async () => {
      Mocked.duplicateConnection.mockResolvedValue({ id: 'x-copy' });
      const res = await request(buildApp())
        .post('/api/connections/x/duplicate')
        .send({ newName: 'Copy of X' });
      expect(res.status).toBe(201);
      expect(Mocked.duplicateConnection).toHaveBeenCalledWith('x', 'Copy of X');
      expect(res.body.connection.id).toBe('x-copy');
    });
    test('404 when source missing', async () => {
      Mocked.duplicateConnection.mockResolvedValue(null);
      const res = await request(buildApp()).post('/api/connections/x/duplicate').send({});
      expect(res.status).toBe(404);
    });
  });

  describe('POST /test', () => {
    test('passes config through and returns result', async () => {
      Mocked.testConnection.mockResolvedValue({ success: true });
      const res = await request(buildApp())
        .post('/api/connections/test')
        .send({ id: 'a', name: 'A', provider: 'openai' });
      expect(res.status).toBe(200);
      expect(res.body).toEqual({ success: true });
      expect(Mocked.testConnection).toHaveBeenCalledWith({ id: 'a', name: 'A', provider: 'openai' });
    });
    describe('a Mistral Agents connection', () => {
      let dir: string;
      beforeEach(() => {
        dir = mkdtempSync(join(tmpdir(), 'connections-test-route-'));
        const bridge = join(dir, 'bridge.sh');
        writeFileSync(bridge, '#!/bin/sh\n', { mode: 0o755 });
        vi.stubEnv('SYNDATIS_MISTRAL_AGENTS_CMD', bridge);
        vi.stubEnv('MISTRAL_API_KEY', '');
        Mocked.listConnections.mockResolvedValue([]);
        Mocked.probeModalities.mockResolvedValue({ image: false, audio: false });
        invalidateAgentAuth('mistral-agents');
      });
      afterEach(() => {
        vi.unstubAllEnvs();
        invalidateAgentAuth('mistral-agents');
        rmSync(dir, { recursive: true, force: true });
      });

      test('the first check of a new connection reads the key typed in the form, which is not on file yet', async () => {
        const res = await request(buildApp()).post('/api/connections/test').send({ id: '', name: 'Studio', provider: 'mistral-agents', apiKey: 'sk-typed-0009' });
        expect(res.status).toBe(200);
        expect(res.body).toMatchObject({ success: true, response: expect.stringContaining('key is set'), auth: { authenticated: true } });
        expect(JSON.stringify(res.body)).not.toContain('sk-typed');
      });

      test('says why there is no key, and is not answered from an earlier check', async () => {
        const body = { id: '', name: 'Studio', provider: 'mistral-agents' };
        const none = await request(buildApp()).post('/api/connections/test').send(body);
        expect(none.body).toMatchObject({ success: false, response: expect.stringContaining('No Mistral API key') });
        Mocked.listConnections.mockResolvedValue([{ id: 'saved', provider: 'mistral-agents', apiKey: 'sk-saved-0001' }]);
        const saved = await request(buildApp()).post('/api/connections/test').send(body);
        expect(saved.body).toMatchObject({ success: true });
      });

      test('saving a connection drops the status page\'s remembered answer', async () => {
        const { getAgentAuth } = await import('../../../src/services/agent/status.js');
        expect(await getAgentAuth('mistral-agents')).toMatchObject({ authenticated: false });
        Mocked.listConnections.mockResolvedValue([{ id: 'saved', provider: 'mistral-agents', apiKey: 'sk-saved-0001' }]);
        Mocked.createConnection.mockResolvedValue({ id: 'saved', provider: 'mistral-agents' });
        expect((await request(buildApp()).post('/api/connections').send({ name: 'Studio', provider: 'mistral-agents', apiKey: 'sk-saved-0001' })).status).toBe(201);
        expect(await getAgentAuth('mistral-agents')).toMatchObject({ authenticated: true });
      });
    });

    test('route resolves before /:id/* — test is not treated as an id', async () => {
      Mocked.testConnection.mockResolvedValue({ success: true });
      const res = await request(buildApp()).post('/api/connections/test').send({ id: 'a' });
      expect(res.status).toBe(200);
      expect(Mocked.duplicateConnection).not.toHaveBeenCalled();
    });
  });

  describe('GET /:id/export', () => {
    test('returns exported JSON string', async () => {
      Mocked.exportConnection.mockResolvedValue('{"id":"x"}');
      const res = await request(buildApp()).get('/api/connections/x/export');
      expect(res.status).toBe(200);
      expect(res.body).toEqual({ json: '{"id":"x"}' });
    });
  });

  describe('POST /import', () => {
    test('imports from JSON body', async () => {
      Mocked.importConnection.mockResolvedValue({ id: 'imp' });
      const res = await request(buildApp())
        .post('/api/connections/import')
        .send({ json: '{"id":"imp","name":"I","provider":"openai"}' });
      expect(res.status).toBe(201);
      expect(Mocked.importConnection).toHaveBeenCalledWith('{"id":"imp","name":"I","provider":"openai"}');
    });
    test('rejects missing json field', async () => {
      const res = await request(buildApp()).post('/api/connections/import').send({});
      expect(res.status).toBe(400);
    });
  });

  describe('saved API keys', () => {
    const saved = { id: 'openai-main', name: 'Main', provider: 'openai', apiKey: 'sk-secret' };
    const placeholder = storedKeyPlaceholder('openai-main');

    test('never go out in a list or a read; a connection without one is unchanged', async () => {
      Mocked.listConnections.mockResolvedValue([saved, { id: 'local', provider: 'ollama' }]);
      const list = await request(buildApp()).get('/api/connections');
      expect(list.body.connections).toEqual([{ ...saved, apiKey: placeholder }, { id: 'local', provider: 'ollama' }]);
      expect(JSON.stringify(list.body)).not.toContain('sk-secret');

      Mocked.getConnection.mockResolvedValue(saved);
      expect((await request(buildApp()).get('/api/connections/openai-main')).body.connection.apiKey).toBe(placeholder);

      Mocked.updateConnection.mockResolvedValue(saved);
      expect((await request(buildApp()).put('/api/connections/openai-main').send({ name: 'Main' })).body.connection.apiKey).toBe(placeholder);
    });

    test('a form sending the placeholder back keeps the key; null and a new key pass through', async () => {
      Mocked.updateConnection.mockResolvedValue(saved);
      await request(buildApp()).put('/api/connections/openai-main').send({ name: 'Renamed', apiKey: placeholder });
      expect(Mocked.updateConnection).toHaveBeenLastCalledWith('openai-main', { name: 'Renamed' });

      await request(buildApp()).put('/api/connections/openai-main').send({ apiKey: null, model: null });
      expect(Mocked.updateConnection).toHaveBeenLastCalledWith('openai-main', { apiKey: null, model: null });

      await request(buildApp()).put('/api/connections/openai-main').send({ apiKey: 'sk-new' });
      expect(Mocked.updateConnection).toHaveBeenLastCalledWith('openai-main', { apiKey: 'sk-new' });
    });

    test('testing or creating with a placeholder uses the key it stands for', async () => {
      Mocked.getConnection.mockImplementation(async (id: string) => (id === 'openai-main' ? saved : null));
      Mocked.testConnection.mockResolvedValue({ success: true });
      await request(buildApp()).post('/api/connections/test').send({ ...saved, apiKey: placeholder });
      expect(Mocked.testConnection).toHaveBeenCalledWith(saved);

      Mocked.createConnection.mockImplementation(async (config: unknown) => config);
      const created = await request(buildApp()).post('/api/connections').send({ id: 'copy', name: 'Copy', provider: 'openai', apiKey: placeholder });
      expect(Mocked.createConnection).toHaveBeenCalledWith({ id: 'copy', name: 'Copy', provider: 'openai', apiKey: 'sk-secret' });
      expect(created.body.connection.apiKey).toBe(storedKeyPlaceholder('copy'));

      const gone = await request(buildApp()).post('/api/connections/test').send({ provider: 'openai', apiKey: storedKeyPlaceholder('gone') });
      expect(gone.status).toBe(400);
    });

    test('export keeps the key: it is the explicit way to move a connection', async () => {
      Mocked.exportConnection.mockResolvedValue(JSON.stringify(saved));
      expect((await request(buildApp()).get('/api/connections/openai-main/export')).body.json).toContain('sk-secret');
    });
  });

  test('a caller\'s mistake reported by core answers 4xx with its reason, not a bare 500', async () => {
    const refusal = (status: number, message: string) => Object.assign(new Error(message), { status });
    Mocked.createConnection.mockRejectedValue(refusal(409, "Failed to create connection 'a': Connection with ID 'a' already exists"));
    const dup = await request(buildApp()).post('/api/connections').send({ id: 'a' });
    expect(dup.status).toBe(409);
    expect(dup.body.error).toMatch(/already exists/);

    Mocked.importConnection.mockRejectedValue(refusal(400, 'Failed to import connection: Invalid JSON format in connection data:{}'));
    expect((await request(buildApp()).post('/api/connections/import').send({ json: '{oops' })).status).toBe(400);

    Mocked.updateConnection.mockRejectedValue(refusal(400, "Failed to update connection 'a': Connection validation failed: name is required"));
    expect((await request(buildApp()).put('/api/connections/a').send({ name: '' })).status).toBe(400);
  });
});
