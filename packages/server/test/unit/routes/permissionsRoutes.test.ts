import { mkdir, mkdtemp, rm } from 'node:fs/promises';
import { createServer, get } from 'node:http';
import { resolve } from 'node:path';

import { ConnectionService } from '@syndatis-agent/core/services';
import { defaultSettings, RISK_DIMENSIONS, type RiskScores } from '@syndatis-agent/permissions';
import express from 'express';
import request from 'supertest';

import { createPermissionsRouter } from '../../../src/routes/permissionsRoutes.js';
import { errorHandler } from '../../../src/server/errorHandler.js';
import { NativePermissions } from '../../../src/services/NativePermissions.js';

let dir: string;
beforeEach(async () => {
  const root = resolve('../../.synagent/scratch/native-permissions/route-tests');
  await mkdir(root, { recursive: true }); dir = await mkdtemp(root + '/case-');
});
afterEach(async () => { vi.restoreAllMocks(); await rm(dir, { recursive: true, force: true }); });
function app(auth = true, manager: any = {}, permissions = new NativePermissions(dir + '/permissions.json')) {
  const app = express(); app.use(express.json());
  app.use((req, _res, next) => { (req as any).session = auth ? { apiKey: 'test' } : {}; next(); });
  app.use('/api/permissions', createPermissionsRouter(manager, permissions));
  app.use(errorHandler);
  return app;
}

test('every permission settings, assistant and approval route requires authentication', async () => {
  const server = app(false);
  for (const path of ['', '/pending', '/stream', '/assistant/id/draft']) expect((await request(server).get('/api/permissions' + path)).status).toBe(401);
  expect((await request(server).put('/api/permissions').send(defaultSettings())).status).toBe(401);
  expect((await request(server).post('/api/permissions/assistant').send({})).status).toBe(401);
  expect((await request(server).post('/api/permissions/pending/id').send({ allow: true })).status).toBe(401);
});

test('settings validate modes and never expose the saved key', async () => {
  const server = app(); const settings = defaultSettings(); settings.decision.apiKey = 'secret';
  const saved = await request(server).put('/api/permissions').send(settings);
  expect(saved.status).toBe(200); expect(saved.body.decision.hasApiKey).toBe(true); expect(saved.text).not.toContain('secret');
  expect((await request(server).get('/api/permissions')).text).not.toContain('secret');
  expect((await request(server).put('/api/permissions').send({ ...settings, mode: 'ask-all' })).status).toBe(400);
  expect((await request(server).post('/api/permissions/pending/id').send({ allow: 'yes' })).status).toBe(400);
  expect((await request(server).post('/api/permissions/pending/id').send({ allow: true })).status).toBe(409);
});

test('assistant creates a native proposal chat, with no shell or MCP sources and a mandatory final review prompt', async () => {
  vi.spyOn(ConnectionService, 'getDefaultExecutorConnectionId').mockResolvedValue('native');
  vi.spyOn(ConnectionService, 'getConnection').mockResolvedValue({ id: 'native', provider: 'openai' } as never);
  const manager = { createChatSession: vi.fn().mockResolvedValue('assistant') };
  const result = await request(app(true, manager)).post('/api/permissions/assistant').send({ pack: defaultSettings().packs[0] });
  expect(result.status).toBe(201); expect(result.body.id).toBe('assistant');
  const params = manager.createChatSession.mock.calls[0][0];
  expect(params.mcpServers).toEqual([]); expect(params.nativePlugins).toEqual([]);
  expect(params.systemPrompt).toContain('Review the entire final permission set before saving');
});

test('importing a valid assistant draft does not change active permissions', async () => {
  const pack = { ...defaultSettings().packs[1], id: 'draft', name: 'Draft' };
  const manager = { getOrResumeSession: async () => ({ type: 'chat', status: 'idle', lastAssistantText: () => 'Review this:\n```json\n' + JSON.stringify(pack) + '\n```' }) };
  const permissions = new NativePermissions(dir + '/permissions.json'); const server = app(true, manager, permissions);
  const result = await request(server).get('/api/permissions/assistant/assistant/draft');
  expect(result.status).toBe(200); expect(result.body).toEqual({ pack, reviewRequired: true });
  expect((await permissions.getSettings()).activePackId).toBe('unrestricted');
});

test('a draft is read from any chat, a Claude Code or Codex one included, and its absence is a 409', async () => {
  const pack = { ...defaultSettings().packs[1], id: 'draft', name: 'Draft' };
  // A CLI chat is a CodingSession: type 'chat', no getMessages().
  const cliChat = { type: 'chat', status: 'completed', lastAssistantText: () => '```json\n' + JSON.stringify(pack) + '\n```' };
  expect((await request(app(true, { getOrResumeSession: async () => cliChat })).get('/api/permissions/assistant/cli/draft')).body).toEqual({ pack, reviewRequired: true });
  const silent = { type: 'chat', status: 'idle', lastAssistantText: () => undefined };
  expect((await request(app(true, { getOrResumeSession: async () => silent })).get('/api/permissions/assistant/x/draft')).status).toBe(409);
  expect((await request(app(true, { getOrResumeSession: async () => null })).get('/api/permissions/assistant/x/draft')).status).toBe(404);
});

test('a settings write that fails is a server error, not a refused setting', async () => {
  const permissions = new NativePermissions(dir + '/permissions.json');
  vi.spyOn(permissions, 'saveSettings').mockRejectedValue(Object.assign(new Error('ENOSPC: no space left on device, write'), { code: 'ENOSPC' }));
  vi.spyOn(console, 'error').mockImplementation(() => {});
  const res = await request(app(true, {}, permissions)).put('/api/permissions').send(defaultSettings());
  expect(res.status).toBe(507); expect(res.body.code).toBe('STORAGE_FULL');
});

test('live SSE publishes an initial snapshot, a pending approval, and its resolution through HTTP', async () => {
  const scores = { ...Object.fromEntries([...RISK_DIMENSIONS, 'needsMoreContext'].map(key => [key, 0])), malicious: 1 } as RiskScores;
  const permissions = new NativePermissions(dir + '/permissions.json', vi.fn(async () => scores));
  await permissions.saveSettings({ ...defaultSettings(), mode: 'rules-and-decision' });
  const server = createServer(app(true, {}, permissions));
  await new Promise<void>(resolve => server.listen(0, '127.0.0.1', resolve));
  const address = server.address() as { port: number };
  const snapshots: Array<{ data: { pending: Array<{ id: string }> } }> = [];
  const stream = get(`http://127.0.0.1:${address.port}/api/permissions/stream`, res => {
    let buffer = '';
    res.on('data', chunk => {
      buffer += chunk;
      let end: number;
      while ((end = buffer.indexOf('\n\n')) >= 0) {
        const frame = buffer.slice(0, end); buffer = buffer.slice(end + 2);
        if (frame.startsWith('data: ')) snapshots.push(JSON.parse(frame.slice(6)));
      }
    });
  });
  try {
    await vi.waitFor(() => expect(snapshots).toHaveLength(1));
    expect(snapshots[0].data.pending).toEqual([]);
    const decision = permissions.authorize({ name: 'shell_exec', arguments: { command: 'delete' } }, { id: 'chat', title: 'Test', userMessages: () => [] });
    await vi.waitFor(() => expect(snapshots).toHaveLength(2));
    const id = snapshots[1].data.pending[0].id;
    expect((await request(server).post('/api/permissions/pending/' + id).send({ allow: true })).status).toBe(200);
    expect((await decision).allowed).toBe(true);
    await vi.waitFor(() => expect(snapshots).toHaveLength(3));
    expect(snapshots[2].data.pending).toEqual([]);
    expect((await request(server).post('/api/permissions/pending/' + id).send({ allow: true })).status).toBe(409);
  } finally {
    stream.destroy(); server.closeAllConnections();
    await new Promise<void>((resolve, reject) => server.close(error => error ? reject(error) : resolve()));
  }
});
