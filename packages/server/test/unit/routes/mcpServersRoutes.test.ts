import { McpService } from '@syndatis-agent/core/services';
import express, { type RequestHandler } from 'express';
import request from 'supertest';


import { createMcpServersRouter } from '../../../src/routes/mcpServersRoutes.js';
import { storedValuePlaceholder } from '../../../src/services/mcp-secrets.js';

const wrapperMocks = vi.hoisted(() => ({
  initializeClientsFromConfig: vi.fn(),
  getToolsForServer: vi.fn(),
  getConnectionError: vi.fn(),
  getTransportKind: vi.fn(),
  close: vi.fn(),
}));

vi.mock('@syndatis-agent/core/services', () => ({
  McpService: {
    listServers: vi.fn(),
    getServer: vi.fn(),
    createServer: vi.fn(),
    updateServer: vi.fn(),
    deleteServer: vi.fn(),
    duplicateServer: vi.fn(),
    validateServerConfig: vi.fn(),
  },
}));

vi.mock('@syndatis-agent/core/classes/MCPClientWrapper', () => ({
  MCPClientWrapper: vi.fn(function MockMCPClientWrapper() {
    return wrapperMocks;
  }),
}));

const Mocked = McpService as unknown as Record<string, ReturnType<typeof vi.fn>>;

function buildApp(authenticated = true): express.Application {
  const app = express();
  app.use(express.json());
  const stubSession: RequestHandler = (req, _res, next) => {
    (req as any).session = authenticated ? { apiKey: 'k' } : {};
    next();
  };
  app.use(stubSession);
  app.use('/api/mcp-servers', createMcpServersRouter());
  return app;
}

describe('mcpServersRoutes', () => {
  beforeEach(() => {
    vi.clearAllMocks();
    wrapperMocks.initializeClientsFromConfig.mockResolvedValue(undefined);
    wrapperMocks.getToolsForServer.mockReturnValue([{ name: 'one' }, { name: 'two' }]);
    wrapperMocks.getConnectionError.mockReturnValue(undefined);
    wrapperMocks.getTransportKind.mockReturnValue('stdio');
    wrapperMocks.close.mockResolvedValue(undefined);
  });

  test('requires auth', async () => {
    const res = await request(buildApp(false)).get('/api/mcp-servers');
    expect(res.status).toBe(401);
  });

  describe('GET /', () => {
    test('returns server list', async () => {
      Mocked.listServers.mockResolvedValue([{ name: 'fetch', command: 'node' }]);
      const res = await request(buildApp()).get('/api/mcp-servers');
      expect(res.status).toBe(200);
      expect(res.body.servers).toHaveLength(1);
    });
  });

  describe('GET /:name', () => {
    test('404 when missing', async () => {
      Mocked.getServer.mockResolvedValue(null);
      const res = await request(buildApp()).get('/api/mcp-servers/x');
      expect(res.status).toBe(404);
    });
    test('returns server', async () => {
      Mocked.getServer.mockResolvedValue({ name: 'x', command: 'n' });
      const res = await request(buildApp()).get('/api/mcp-servers/x');
      expect(res.status).toBe(200);
      expect(res.body.server).toEqual({ name: 'x', command: 'n' });
    });
  });

  describe('POST /', () => {
    test('creates server', async () => {
      Mocked.createServer.mockResolvedValue({ name: 'new', command: 'node' });
      const res = await request(buildApp())
        .post('/api/mcp-servers')
        .send({ name: 'new', command: 'node' });
      expect(res.status).toBe(201);
      expect(Mocked.createServer).toHaveBeenCalledWith({ name: 'new', command: 'node' });
    });
  });

  describe('PUT /:name', () => {
    test('updates server', async () => {
      Mocked.updateServer.mockResolvedValue({ name: 'x', command: 'updated' });
      const res = await request(buildApp())
        .put('/api/mcp-servers/x')
        .send({ command: 'updated' });
      expect(res.status).toBe(200);
      expect(Mocked.updateServer).toHaveBeenCalledWith('x', { command: 'updated' });
    });
    test('404 when missing', async () => {
      Mocked.updateServer.mockResolvedValue(null);
      const res = await request(buildApp())
        .put('/api/mcp-servers/x')
        .send({ command: 'node' });
      expect(res.status).toBe(404);
    });
  });

  describe('DELETE /:name', () => {
    test('204 on success', async () => {
      Mocked.deleteServer.mockResolvedValue(true);
      const res = await request(buildApp()).delete('/api/mcp-servers/x');
      expect(res.status).toBe(204);
    });
    test('404 when missing', async () => {
      Mocked.deleteServer.mockResolvedValue(false);
      const res = await request(buildApp()).delete('/api/mcp-servers/x');
      expect(res.status).toBe(404);
    });
  });

  describe('POST /:name/duplicate', () => {
    test('201 with duplicate', async () => {
      Mocked.duplicateServer.mockResolvedValue({ name: 'x-copy', command: 'n' });
      const res = await request(buildApp())
        .post('/api/mcp-servers/x/duplicate')
        .send({ newName: 'xc' });
      expect(res.status).toBe(201);
      expect(Mocked.duplicateServer).toHaveBeenCalledWith('x', 'xc');
    });
    test('404 when source missing', async () => {
      Mocked.duplicateServer.mockResolvedValue(null);
      const res = await request(buildApp()).post('/api/mcp-servers/x/duplicate').send({});
      expect(res.status).toBe(404);
    });
  });

  describe('POST /test', () => {
    test('launches the proposed server, completes a handshake, and closes it', async () => {
      Mocked.validateServerConfig.mockReturnValue({ isValid: true, errors: [] });
      const res = await request(buildApp())
        .post('/api/mcp-servers/test')
        .send({ name: 'ok', command: 'node' });
      expect(res.status).toBe(200);
      expect(res.body).toEqual({ ok: true, toolCount: 2, transport: 'stdio' });
      expect(wrapperMocks.initializeClientsFromConfig).toHaveBeenCalledWith({
        servers: [
          { name: 'ok', type: undefined, command: 'node', args: [], env: undefined, url: undefined, headers: undefined },
        ],
      });
      expect(wrapperMocks.close).toHaveBeenCalledOnce();
    });

    test('passes a remote server through with its url and headers, and names the protocol that answered', async () => {
      Mocked.validateServerConfig.mockReturnValue({ isValid: true, errors: [] });
      wrapperMocks.getTransportKind.mockReturnValue('sse');
      const res = await request(buildApp())
        .post('/api/mcp-servers/test')
        .send({ name: 'remote', type: 'http', url: 'https://mcp.example.com/mcp', headers: { Authorization: 'Bearer ${TOKEN}' } });
      expect(res.status).toBe(200);
      expect(res.body).toEqual({ ok: true, toolCount: 2, transport: 'sse' });
      expect(wrapperMocks.initializeClientsFromConfig).toHaveBeenCalledWith({
        servers: [
          {
            name: 'remote',
            type: 'http',
            command: undefined,
            args: [],
            env: undefined,
            url: 'https://mcp.example.com/mcp',
            headers: { Authorization: 'Bearer ${TOKEN}' },
          },
        ],
      });
    });

    test('reports a connection that failed as 502 with the reason, not as ok with no tools', async () => {
      Mocked.validateServerConfig.mockReturnValue({ isValid: true, errors: [] });
      wrapperMocks.getToolsForServer.mockReturnValue(undefined);
      wrapperMocks.getConnectionError.mockReturnValue(
        "MCP server 'remote' at https://mcp.example.com/mcp over Streamable HTTP (HTTP 401): Unauthorized",
      );
      const res = await request(buildApp())
        .post('/api/mcp-servers/test')
        .send({ name: 'remote', type: 'http', url: 'https://mcp.example.com/mcp' });
      expect(res.status).toBe(502);
      expect(res.body.ok).toBe(false);
      expect(res.body.error).toContain('HTTP 401');
      expect(wrapperMocks.close).toHaveBeenCalledOnce();
    });
    test('returns 400 with errors when invalid', async () => {
      Mocked.validateServerConfig.mockReturnValue({
        isValid: false,
        errors: ['Command is required'],
      });
      const res = await request(buildApp())
        .post('/api/mcp-servers/test')
        .send({ name: 'bad' });
      expect(res.status).toBe(400);
      expect(res.body.error).toContain('Command is required');
    });
    test('routes /test to handshake validation, not to /:name', async () => {
      Mocked.validateServerConfig.mockReturnValue({ isValid: true, errors: [] });
      const res = await request(buildApp()).post('/api/mcp-servers/test').send({});
      expect(res.status).toBe(200);
      expect(Mocked.duplicateServer).not.toHaveBeenCalled();
      expect(Mocked.getServer).not.toHaveBeenCalled();
    });

    test('closes a server whose handshake fails', async () => {
      Mocked.validateServerConfig.mockReturnValue({ isValid: true, errors: [] });
      wrapperMocks.initializeClientsFromConfig.mockRejectedValueOnce(new Error('handshake failed'));
      const res = await request(buildApp())
        .post('/api/mcp-servers/test')
        .send({ name: 'bad-runtime', command: 'node' });
      expect(res.status).toBe(500);
      expect(wrapperMocks.close).toHaveBeenCalledOnce();
    });
  });
  describe('env and header values', () => {
    const stored = {
      name: 'gh', command: 'node', env: { GITHUB_TOKEN: 'ghp_secret', EMPTY: '' },
    };
    const remote = { name: 'remote', type: 'http', url: 'https://mcp.example.com/mcp', headers: { Authorization: 'Bearer tok' } };
    const envPlaceholder = storedValuePlaceholder('gh', 'env', 'GITHUB_TOKEN');
    const headerPlaceholder = storedValuePlaceholder('remote', 'headers', 'Authorization');

    beforeEach(() => {
      Mocked.getServer.mockImplementation(async (name: string) => (name === 'gh' ? stored : name === 'remote' ? remote : null));
    });

    test('a list and a read show each saved value as its placeholder', async () => {
      Mocked.listServers.mockResolvedValue([stored, remote]);
      const list = await request(buildApp()).get('/api/mcp-servers');
      expect(list.body.servers).toEqual([
        { ...stored, env: { GITHUB_TOKEN: envPlaceholder, EMPTY: '' } },
        { ...remote, headers: { Authorization: headerPlaceholder } },
      ]);
      expect(JSON.stringify(list.body)).not.toMatch(/ghp_secret|Bearer tok/);
      const one = await request(buildApp()).get('/api/mcp-servers/remote');
      expect(one.body.server.headers).toEqual({ Authorization: headerPlaceholder });
    });

    test('an update echoing a placeholder keeps the value, a new value replaces it, null removes the map', async () => {
      Mocked.updateServer.mockImplementation(async (_name: string, updates: Record<string, unknown>) => ({ ...stored, ...updates }));
      const kept = await request(buildApp()).put('/api/mcp-servers/gh')
        .send({ env: { GITHUB_TOKEN: envPlaceholder, MODE: 'fast' } });
      expect(kept.status).toBe(200);
      expect(Mocked.updateServer).toHaveBeenLastCalledWith('gh', { env: { GITHUB_TOKEN: 'ghp_secret', MODE: 'fast' } });
      expect(kept.body.server.env).toEqual({ GITHUB_TOKEN: envPlaceholder, MODE: storedValuePlaceholder('gh', 'env', 'MODE') });

      await request(buildApp()).put('/api/mcp-servers/gh').send({ env: { GITHUB_TOKEN: 'ghp_new' } });
      expect(Mocked.updateServer).toHaveBeenLastCalledWith('gh', { env: { GITHUB_TOKEN: 'ghp_new' } });

      await request(buildApp()).put('/api/mcp-servers/gh').send({ env: null, command: 'node2' });
      expect(Mocked.updateServer).toHaveBeenLastCalledWith('gh', { env: null, command: 'node2' });

      await request(buildApp()).put('/api/mcp-servers/gh').send({ command: 'node3' });
      expect(Mocked.updateServer).toHaveBeenLastCalledWith('gh', { command: 'node3' });
    });

    test('a placeholder copies the value into a new server or a test, and one with nothing on file is a 400', async () => {
      Mocked.validateServerConfig.mockReturnValue({ isValid: true, errors: [] });
      Mocked.createServer.mockImplementation(async (config: Record<string, unknown>) => config);
      const created = await request(buildApp()).post('/api/mcp-servers')
        .send({ name: 'remote-copy', type: 'http', url: 'https://mcp.example.com/mcp', headers: { Authorization: headerPlaceholder } });
      expect(created.status).toBe(201);
      expect(Mocked.createServer).toHaveBeenCalledWith(expect.objectContaining({ headers: { Authorization: 'Bearer tok' } }));
      expect(created.body.server.headers).toEqual({ Authorization: storedValuePlaceholder('remote-copy', 'headers', 'Authorization') });

      await request(buildApp()).post('/api/mcp-servers/test').send({ name: 'gh', command: 'node', env: { GITHUB_TOKEN: envPlaceholder } });
      expect(wrapperMocks.initializeClientsFromConfig).toHaveBeenCalledWith({
        servers: [expect.objectContaining({ env: { GITHUB_TOKEN: 'ghp_secret' } })],
      });

      const gone = await request(buildApp()).put('/api/mcp-servers/gh')
        .send({ env: { OTHER: storedValuePlaceholder('gh', 'env', 'MISSING') } });
      expect(gone.status).toBe(400);
      expect(gone.body.error).toMatch(/'MISSING' saved with MCP server 'gh' is not available/);
    });
  });
});
