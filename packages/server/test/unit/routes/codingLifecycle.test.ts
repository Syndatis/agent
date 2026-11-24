import { mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';

import { setWorkspaceRegistry, WorkspaceRegistry } from '@syndatis-agent/core/services';
import express from 'express';
import request from 'supertest';

import { createSessionsRouter } from '../../../src/routes/sessionsRoutes.js';
import { ChatHistoryStore } from '../../../src/services/ChatHistoryStore.js';
import { SessionManager } from '../../../src/sessions/SessionManager.js';

let dir: string;
let store: ChatHistoryStore;
const managers: SessionManager[] = [];

beforeEach(async () => {
  dir = mkdtempSync(join(tmpdir(), 'coding-lifecycle-'));
  const registry = new WorkspaceRegistry(join(dir, 'workspace.json'));
  registry.ensureDefaults();
  setWorkspaceRegistry(registry);
  store = new ChatHistoryStore(join(dir, 'chat.db'));
  await store.initialize();
  const executable = join(dir, 'fake-codex');
  writeFileSync(executable, `#!/usr/bin/env node
let prompt = '';
process.stdin.on('data', chunk => prompt += chunk);
process.stdin.on('end', () => {
  prompt = prompt.split('User assignment:\\n').at(-1);
  const resumed = process.argv.includes('resume');
  console.log(JSON.stringify({type:'thread.started',thread_id:'provider-lifecycle'}));
  console.log(JSON.stringify({type:'item.completed',item:{type:'agent_message',text:(resumed?'Resumed: ':'First: ')+prompt}}));
  console.log(JSON.stringify({type:'turn.completed'}));
});
`, { mode: 0o700 });
  vi.stubEnv('SYNDATIS_CODEX_BIN', executable);
  // This fake speaks `codex exec --json`; the app-server runner has its own tests.
  vi.stubEnv('SYNDATIS_CODEX_TRANSPORT', 'exec');
});
afterEach(async () => {
  await Promise.all(managers.splice(0).map(manager => manager.shutdown()));
  await store.close();
  setWorkspaceRegistry(null);
  vi.unstubAllEnvs();
  rmSync(dir, { recursive: true, force: true });
});

function setup() {
  const manager = new SessionManager({ getExecution: async () => undefined } as never, store);
  managers.push(manager);
  const app = express();
  app.use(express.json());
  app.use((req, _res, next) => { (req as any).session = { apiKey: 'test' }; next(); });
  app.use('/api/agent-sessions', createSessionsRouter(manager));
  return { manager, app };
}

test('HTTP coding lifecycle persists, restores once, and resumes the same provider conversation', async () => {
  const first = setup();
  const creation = await request(first.app).post('/api/agent-sessions').send({
    type: 'coding', provider: 'codex', projectDirectory: dir, projectId: 'general', title: 'Lifecycle', model: 'chosen-model', effort: 'high',
  }).expect(201);
  const id = creation.body.sessionId;
  await request(first.app).post(`/api/agent-sessions/${id}/messages`).send({ content: 'Inspect' }).expect(202);
  await vi.waitFor(() => expect(first.manager.getSession(id)?.status).toBe('completed'));
  await first.manager.shutdown();
  const second = setup();
  const [a, b] = await Promise.all([second.manager.getOrResumeSession(id), second.manager.getOrResumeSession(id)]);
  expect(a).toBe(b);
  expect(a?.getSnapshot()).toMatchObject({ status: 'completed', metadata: { providerSessionId: 'provider-lifecycle', externalProvider: 'codex', model: 'chosen-model', effort: 'high' } });
  expect(a?.recentMessages(Infinity).map(message => message.content)).toEqual(['Inspect', 'First: Inspect']);
  await request(second.app).post(`/api/agent-sessions/${id}/messages`).send({ content: 'Continue' }).expect(202);
  await vi.waitFor(() => expect(second.manager.getSession(id)?.status).toBe('completed'));
  const overview = await request(second.app).get('/api/agent-sessions/overview').expect(200);
  expect(overview.body.sessions).toEqual([expect.objectContaining({ id, kind: 'codex', status: 'completed', summary: 'Resumed: Continue' })]);
  await request(second.app).delete(`/api/agent-sessions/${id}`).expect(204);
  expect((await store.getHistory(id)).messages).toEqual([]);
});

test.each([['codex', 'gpt-6.2-sol'], ['claude-code', 'opus']])('persists the %s model default and restores it without starting the provider', async (provider, model) => {
  const first = setup();
  const creation = await request(first.app).post('/api/agent-sessions').send({
    type: 'coding', provider, projectDirectory: dir,
  }).expect(201);
  const id = creation.body.sessionId;
  expect(first.manager.getSession(id)?.getSnapshot().metadata?.model).toBe(model);
  expect((await store.getHistory(id)).agentConfig?.model).toBe(model);
  await first.manager.shutdown();
  const second = setup();
  const restored = await second.manager.getOrResumeSession(id);
  expect(restored?.getSnapshot().metadata?.model).toBe(model);
  expect(restored?.status).toBe('idle');
});
