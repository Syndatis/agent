import { mkdtempSync, rmSync } from 'node:fs';
import { homedir, tmpdir } from 'node:os';
import { join } from 'node:path';

import OpenAILLMExecutor from '@syndatis-agent/core/classes/OpenAILLMExecutor';
import { ConnectionService, FileService, getWorkspaceRegistry, PersonaService, setWorkspaceRegistry, WorkspaceRegistry } from '@syndatis-agent/core/services';
import type { ConnectionConfig } from '@syndatis-agent/core/types/connection';
import express from 'express';
import request from 'supertest';

import { createChatHistoryRouter } from '../../../src/routes/chatHistoryRoutes.js';
import { createDashboardRouter } from '../../../src/routes/dashboardRoutes.js';
import { createSessionsRouter } from '../../../src/routes/sessionsRoutes.js';
import { errorHandler } from '../../../src/server/errorHandler.js';
import { ChatHistoryStore } from '../../../src/services/ChatHistoryStore.js';
import { getExecutorModels } from '../../../src/services/ExecutorModels.js';
import { ChatSession } from '../../../src/sessions/ChatSession.js';
import { applyCodingToolProfile, CODING_GUIDANCE, PARALLEL_READ_GUIDANCE } from '../../../src/sessions/coding-profile.js';
import { CodingSession } from '../../../src/sessions/CodingSession.js';
import { SessionManager } from '../../../src/sessions/SessionManager.js';

vi.mock('../../../src/services/ExecutorModels.js', () => ({ getExecutorModels: vi.fn() }));
let dir: string;
let store: ChatHistoryStore;
let manager: SessionManager;
let connections: Record<string, ConnectionConfig>;
const workflowManager = { getExecution: async () => undefined, hydrateExecutionFromRow: async () => undefined } as never;
beforeEach(async () => {
  dir = mkdtempSync(join(tmpdir(), 'agent-chat-'));
  const registry = new WorkspaceRegistry(join(dir, 'workspace.json'));
  registry.ensureDefaults(); setWorkspaceRegistry(registry);
  store = new ChatHistoryStore(join(dir, 'chats.db')); await store.initialize();
  manager = new SessionManager(workflowManager, store);
  vi.spyOn(ConnectionService, 'getDefaultConnectionId').mockReturnValue('cli');
  connections = {
    cli: { id: 'cli', name: 'Codex', provider: 'codex', model: 'first', reasoningEffort: 'high', metadata: { directory: dir } },
    text: { id: 'text', name: 'Text model', provider: 'openai', apiKey: 'k', model: 'm' },
  };
  vi.spyOn(ConnectionService, 'getConnection').mockImplementation(async (id) => connections[id] ?? connections.cli);
  vi.spyOn(ConnectionService, 'getDefaultExecutorConnectionId').mockResolvedValue('text');
  vi.mocked(getExecutorModels).mockResolvedValue({ models: ['first', 'second'].map((id) => ({ id, name: id, efforts: ['low', 'high'] })), efforts: ['low', 'high'] });
});
afterEach(async () => { await manager.shutdown(); await store.close(); setWorkspaceRegistry(null); vi.restoreAllMocks(); rmSync(dir, { recursive: true, force: true }); });

test('shutdown uses the first snapshot even after the coding process exits', async () => {
  const id = await manager.createChatSession({ nativePlugins: [], mcpServers: [] });
  const session = manager.getSession(id)!;
  const head = session.getHead();
  const snapshot = vi.spyOn(session, 'getHead').mockReturnValue({ ...head, status: 'running' });
  const record = vi.spyOn(manager.dashboard, 'recordRestart');
  void manager.beginShutdown();
  snapshot.mockReturnValue({ ...head, status: 'error' });
  await manager.shutdown();
  expect(record).toHaveBeenCalledOnce();
  expect(await store.listPauses()).toMatchObject([{ sessionId: id, record: { reason: 'restart', kind: 'codex' } }]);
});

test('starred CLI connection creates and restores a coding chat with its settings and fallback notice', async () => {
  const id = await manager.createChatSession({ nativePlugins: ['file-system'], mcpServers: [] });
  const session = manager.getSession(id);
  expect(session).toBeInstanceOf(CodingSession);
  expect((await store.getHistory(id)).agentConfig).toMatchObject({ connectionId: 'cli', provider: 'codex', externalProvider: 'codex', model: 'first', effort: 'high', access: 'workspace-write', projectDirectory: dir });
  expect((await store.getHistory(id)).agentConfig).not.toHaveProperty('todoDelegate');
  expect(session?.sseInstrumentation.exportLog().filter((e) => e.event.type === 'notice')).toHaveLength(2);
  await manager.shutdown();
  manager = new SessionManager({ getExecution: async () => undefined } as never, store);
  expect((await manager.getOrResumeSession(id))?.getSnapshot().metadata).toMatchObject({ connectionId: 'cli', provider: 'codex', model: 'first', effort: 'high' });
});

test('refuses a relative directory and an effort the model does not take', async () => {
  for (const params of [{ projectDirectory: 'relative' }, { effort: 'ultra' }]) {
    await expect(manager.createChatSession(params)).rejects.toMatchObject({ status: 400 });
  }
});

function fakeExecutor() {
  return {
    execute: vi.fn().mockResolvedValue({ content: '' }), executeStreaming: vi.fn().mockResolvedValue({ content: '' }),
    setSystemPrompt: vi.fn(), getSystemPrompt: vi.fn(() => ''), setModel: vi.fn(), setParams: vi.fn(), getMessages: vi.fn(() => []),
    interrupt: vi.fn(), setInstrumentation: vi.fn(), addTool: vi.fn(), getTool: vi.fn(() => undefined), removeTool: vi.fn(),
    listTools: vi.fn(() => []), setAutoPerformTool: vi.fn(), clearTools: vi.fn(),
  } as any;
}

test('dashboard restart keeps the old chat, uses the new default, and survives a server restart before the first turn', async () => {
  vi.spyOn(FileService, 'getSynagentDir').mockReturnValue(dir);
  const create = vi.spyOn(ConnectionService, 'createExecutor').mockImplementation(async () => {
    const executor = fakeExecutor();
    executor.executeStreaming.mockResolvedValue({ content: 'Here is the status.' });
    return executor;
  });
  const app = express();
  app.use(express.json());
  app.use((req, _res, next) => { Object.assign(req, { session: { apiKey: 'test' } }); next(); });
  app.use('/api/dashboard', createDashboardRouter(manager.dashboard));
  app.use(errorHandler);

  const open = () => request(app).post('/api/dashboard/chat').send({});
  const restart = (sessionId: string) => request(app).post('/api/dashboard/chat/restart').send({ sessionId });
  const first = (await open().expect(200)).body.sessionId as string;
  const old = manager.getSession(first)!;
  expect(old.getHead().metadata).toMatchObject({ coordinator: true, connectionId: 'text' });
  await old.sendMessage('How are the tasks doing?');
  expect(await manager.switchChatConnection(first, 'text', 'custom')).toMatchObject({ ok: true, model: 'custom' });
  expect((await open().expect(200)).body.sessionId).toBe(first);
  const previous = manager.getSession(first)!;
  const stopPrevious = vi.spyOn(previous, 'interrupt');

  create.mockRejectedValueOnce(Object.assign(new Error('Cannot open the connection.'), { status: 409 }));
  await restart(first).expect(409);
  expect(stopPrevious).not.toHaveBeenCalled();
  expect((await open().expect(200)).body.sessionId).toBe(first);

  connections.next = { ...connections.text, id: 'next', model: 'm2' };
  vi.mocked(ConnectionService.getDefaultConnectionId).mockReturnValue('next');
  const [a, b] = await Promise.all([restart(first).expect(200), restart(first).expect(200)]);
  const second = a.body.sessionId as string;
  expect(second).not.toBe(first);
  expect(b.body.sessionId).toBe(second);
  expect(stopPrevious).toHaveBeenCalledOnce();
  const previousHistory = await store.getHistory(first);
  expect(previousHistory.agentConfig).toMatchObject({ connectionId: 'text', model: 'custom' });
  expect(previousHistory.messages.filter((message) => message.role !== 'system')).toMatchObject([
    { role: 'user', content: 'How are the tasks doing?' }, { role: 'assistant', content: 'Here is the status.' },
  ]);
  const freshHistory = await store.getHistory(second);
  expect(freshHistory.agentConfig).toMatchObject({ coordinator: true, connectionId: 'next' });
  expect(freshHistory.messages.filter((message) => message.role !== 'system')).toEqual([]);

  await manager.shutdown();
  manager = new SessionManager(workflowManager, store);
  expect(await manager.dashboard.chat()).toBe(second);
  expect(manager.getSession(second)?.getHead().metadata).toMatchObject({ coordinator: true, connectionId: 'next' });
});

test.each([undefined, 'inactive'])('a coordinator can start on the active text default when the starred connection is %s', async (starred) => {
  connections.inactive = { ...connections.text, id: 'inactive', active: false };
  vi.mocked(ConnectionService.getDefaultConnectionId).mockReturnValue(starred);
  vi.spyOn(ConnectionService, 'createExecutor').mockImplementation(async () => fakeExecutor());
  const id = await manager.createChatSession({ coordinator: true });
  expect(manager.getSession(id)?.getHead().metadata).toMatchObject({ coordinator: true, connectionId: 'text' });
});

test.each([
  [{ coordinator: true }, 'a coordinator chat'],
  [{ personaId: 'coder' }, 'a persona'],
  [{ selfImprovementWorker: true }, 'a self-improvement worker'],
  [{ workflows: [{ workflowId: 'adversarial-review' }] }, 'workflow tools'],
] as const)('with a CLI connection starred, %j runs on the text default and says so', async (params, need) => {
  vi.spyOn(PersonaService, 'getPersona').mockResolvedValue({ id: 'coder', name: 'Coder' } as never);
  const create = vi.spyOn(ConnectionService, 'createExecutor').mockResolvedValue(fakeExecutor());
  const id = await manager.createChatSession(params as never);
  const session = manager.getSession(id);
  expect(session).toBeInstanceOf(ChatSession);
  expect(create).toHaveBeenCalledWith(expect.objectContaining({ id: 'text', provider: 'openai' }));
  expect((session as ChatSession).getConnectionId()).toBe('text');
  const notices = session!.sseInstrumentation.exportLog().filter((e) => e.event.type === 'notice').map((e) => (e.event.data as { message: string }).message);
  expect(notices).toContain(`“Codex” runs the Codex CLI, which cannot run ${need}. This chat runs on “Text model” instead.`);
});

test('with a CLI connection starred and no text connection at all, such a chat is refused with what to do', async () => {
  vi.mocked(ConnectionService.getDefaultExecutorConnectionId).mockResolvedValue(undefined);
  const create = vi.spyOn(ConnectionService, 'createExecutor');
  await expect(manager.createChatSession({ coordinator: true })).rejects.toMatchObject({
    status: 400, message: expect.stringMatching(/“Codex” runs the Codex CLI.*Add a text connection and star it\./),
  });
  expect(create).not.toHaveBeenCalled();
});

test('a plain chat on a starred CLI connection still runs the CLI, and is called a Codex chat until titled', async () => {
  const create = vi.spyOn(ConnectionService, 'createExecutor');
  const id = await manager.createChatSession({ nativePlugins: ['file-system'] });
  expect(manager.getSession(id)).toBeInstanceOf(CodingSession);
  expect(create).not.toHaveBeenCalled();
  expect(manager.getSession(id)!.getHead().title).toBe('Codex chat');
  expect((await store.getHistory(id)).title).toBe('Codex chat');
});

test('a chat on research areas runs on a CLI connection, which gets the areas and folders on every run, a restart included', async () => {
  const runs: Array<Record<string, unknown>> = [];
  const runner: SessionManager['codingRunner'] = async (run) => { runs.push(run as never); };
  manager.codingRunner = runner;
  const researchAreas = [{ id: 'k.one', name: 'One', description: '', topics: ['tiles'], projects: [], sessions: [], directories: [dir], related: [], within: { id: 'k', name: 'Kernels' } }];
  const id = await manager.createChatSession({ title: 'Research: One', systemPrompt: 'x', allowAllSubagents: true, researchAreas, grantedDirectories: [dir, '/other'], projectDirectory: dir });
  const session = manager.getSession(id)!;
  expect(session).toBeInstanceOf(CodingSession);
  // Clients get no topic lists they would not show.
  expect(session.getHead().metadata).not.toHaveProperty('researchAreas');
  expect(session.sseInstrumentation.exportLog().filter((e) => e.event.type === 'notice')).toHaveLength(0);
  await session.sendMessage('What do we know?');
  await manager.shutdown();
  manager = new SessionManager({ getExecution: async () => undefined } as never, store);
  manager.codingRunner = runner;
  await (await manager.getOrResumeSession(id))!.sendMessage('And now?');
  await vi.waitFor(() => expect(runs).toHaveLength(2));
  for (const run of runs) expect(run).toMatchObject({ researchAreas, grantedDirectories: [dir, '/other'], access: 'workspace-write' });
});

test.each(['open', 'restored'])('PUT /:id/goal starts a Codex goal (%s session)', async (sessionState) => {
  const prompts: string[] = [];
  // A goal on a Codex chat starts a run whose work is the thread goal (no /goal text).
  const runner: SessionManager['codingRunner'] = async ({ prompt, goal }) => { prompts.push(goal ? `goal: ${goal.objective}` : prompt); };
  manager.codingRunner = runner;
  const id = await manager.createChatSession({});
  if (sessionState === 'restored') {
    await manager.shutdown();
    manager = new SessionManager({ getExecution: async () => undefined } as never, store);
    manager.codingRunner = runner;
  }
  const app = express();
  app.use(express.json());
  app.use((req, _res, next) => { Object.assign(req, { session: { apiKey: 'test' } }); next(); });
  app.use('/api/agent-sessions', createSessionsRouter(manager));

  // It starts work at once: a task paused on the dashboard is no longer paused.
  const clearPause = vi.spyOn(manager.dashboard, 'clearPause').mockResolvedValue(undefined);
  const response = await request(app).put(`/api/agent-sessions/${id}/goal`)
    .send({ state: 'on', text: 'Ship the parser' }).expect(200);
  const goal = { agent: 'codex', state: 'on', text: 'Ship the parser' };
  expect(response.body.goal).toMatchObject(goal);
  expect((await store.getHistory(id)).goal).toMatchObject(goal);
  await vi.waitFor(() => expect(prompts).toEqual(['goal: Ship the parser']));
  expect(clearPause).toHaveBeenCalledWith(id);
});

test('an unknown project or task and a directory that has gone answer 400, not a server error', async () => {
  const app = express(); app.use(express.json());
  app.use((req, _res, next) => { (req as any).session = { apiKey: true }; next(); });
  app.use('/api/agent-sessions', createSessionsRouter(manager));
  app.use(errorHandler);
  const post = (params: Record<string, unknown>) => request(app).post('/api/agent-sessions').send({ type: 'chat', ...params });
  expect((await post({ projectId: 'no-such-project' }).expect(400)).body.error).toBe("No project 'no-such-project'.");
  expect((await post({ taskId: 'general:no-such-task' }).expect(400)).body.error).toBe("No task 'general:no-such-task' in project 'general'.");
  const gone = join(dir, 'gone');
  expect((await post({ projectDirectory: gone }).expect(400)).body.error).toBe(`No directory ${gone} on the server.`);
});

test('a model id the catalogue does not list goes to the CLI as a custom id, with a notice', async () => {
  const id = await manager.createChatSession({ model: 'custom-wire-id' });
  const session = manager.getSession(id) as CodingSession;
  expect(session.params.model).toBe('custom-wire-id');
  expect(session.sseInstrumentation.exportLog().some((e) => e.event.type === 'notice' && /custom model id/.test((e.event.data as { message: string }).message))).toBe(true);
  expect(await manager.switchChatConnection(id, undefined, 'another-custom')).toMatchObject({ ok: true, model: 'another-custom' });
});

test('an effort-only change leaves the model alone, even one the catalogue no longer lists', async () => {
  const id = await manager.createChatSession({});
  const session = manager.getSession(id) as CodingSession;
  session.params.model = 'delisted';
  vi.mocked(getExecutorModels).mockClear();
  expect(await manager.switchChatConnection(id, undefined, undefined, undefined, 'low')).toEqual({ ok: true, connectionId: 'cli', model: 'delisted', effort: 'low', continued: false });
  const stored = (await store.getHistory(id)).agentConfig as Record<string, unknown>;
  expect(stored).toMatchObject({ model: 'first', effort: 'low' });
  // A short name is not rewritten into the catalogue's id by a change that did not name the model.
  session.params.model = 'fir';
  await manager.switchChatConnection(id, undefined, undefined, undefined, 'high');
  expect(session.params.model).toBe('fir');
});

test('null puts the model and the effort back to their defaults; a model change without an effort drops the old one', async () => {
  const id = await manager.createChatSession({});
  const session = manager.getSession(id) as CodingSession;
  expect(await manager.switchChatConnection(id, undefined, 'second')).toMatchObject({ ok: true, model: 'second', effort: undefined });
  expect(session.params).not.toHaveProperty('effort');
  expect((await store.getHistory(id)).agentConfig).not.toHaveProperty('effort');
  await manager.switchChatConnection(id, undefined, undefined, undefined, 'low');
  expect(await manager.switchChatConnection(id, undefined, null, undefined, null)).toMatchObject({ ok: true, model: 'gpt-6.2-sol', effort: undefined });
  const stored = (await store.getHistory(id)).agentConfig as Record<string, unknown>;
  expect(stored).not.toHaveProperty('model'); expect(stored).not.toHaveProperty('effort');
  expect(stored).toMatchObject({ connectionId: 'cli', provider: 'codex' });
  // Restored, the chat is on the defaults too.
  await manager.shutdown();
  manager = new SessionManager({ getExecution: async () => undefined } as never, store);
  const metadata = (await manager.getOrResumeSession(id))?.getSnapshot().metadata as Record<string, unknown>;
  expect(metadata.model).toBe('gpt-6.2-sol'); expect(metadata.effort).toBeUndefined();
});

test('a deactivated CLI connection refuses the chat\'s turns without starting the CLI', async () => {
  const runner = vi.fn(async () => {});
  (manager as unknown as { codingRunner: unknown }).codingRunner = runner;
  const id = await manager.createChatSession({});
  const session = manager.getSession(id) as CodingSession;
  connections.cli = { ...connections.cli, active: false };
  await session.sendMessage('hello');
  expect(runner).not.toHaveBeenCalled();
  expect(session.getSnapshot()).toMatchObject({ status: 'error', error: "The connection 'Codex' is deactivated. Activate it in the Connection Editor, or use another connection." });
  connections.cli = { ...connections.cli, active: true };
  await session.sendMessage('hello again');
  expect(runner).toHaveBeenCalledOnce();
});

test('a live settings change the CLI refuses is saved all the same, and reported as a notice', async () => {
  connections.cli = { ...connections.cli, provider: 'claude-code', name: 'Claude' };
  let finish!: () => void;
  const runner = vi.fn(async (run: { input: { bindSettings: (h: () => Promise<void>) => Promise<void> } }) => {
    await run.input.bindSettings(async () => { throw new Error('refused by the CLI'); });
    await new Promise<void>((resolve) => { finish = resolve; });
  });
  (manager as unknown as { codingRunner: unknown }).codingRunner = runner;
  vi.mocked(getExecutorModels).mockResolvedValue({ models: ['first', 'second'].map((id) => ({ id, name: id, efforts: ['low', 'high'] })), efforts: ['low', 'high'] });
  const id = await manager.createChatSession({});
  const session = manager.getSession(id) as CodingSession;
  const turn = session.sendMessage('work');
  await vi.waitFor(() => expect(finish).toBeTypeOf('function'));
  expect(await manager.switchChatConnection(id, undefined, 'second', undefined, 'low')).toMatchObject({ ok: true, model: 'second', effort: 'low' });
  expect(session.params).toMatchObject({ model: 'second', effort: 'low' });
  expect((await store.getHistory(id)).agentConfig).toMatchObject({ model: 'second', effort: 'low' });
  expect(session.sseInstrumentation.exportLog().some((e) => e.event.type === 'notice' && /did not take the new model or effort \(refused by the CLI\)/.test((e.event.data as { message: string }).message))).toBe(true);
  finish(); await turn;
});

test('changes settings without changing CLI history, persists them, refuses a different connection', async () => {
  const id = await manager.createChatSession({});
  const session = manager.getSession(id) as CodingSession;
  expect(await manager.switchChatConnection(id, undefined, 'second', undefined, 'low')).toEqual({ ok: true, connectionId: 'cli', model: 'second', effort: 'low', continued: false });
  expect(manager.getSession(id)).toBe(session);
  expect(session.params).toMatchObject({ model: 'second', effort: 'low' });
  expect((await store.getHistory(id)).agentConfig).toMatchObject({ model: 'second', effort: 'low' });
  expect(await manager.switchChatConnection(id, 'other')).toMatchObject({ ok: false, status: 400 });
  expect(await manager.switchChatConnection(id, 'cli', undefined, undefined, 'ultra')).toMatchObject({ ok: false, status: 400 });
});


test('directory falls back to the project, then home; explicit chat directory wins', async () => {
  vi.mocked(ConnectionService.getConnection).mockResolvedValue({ id: 'cli', name: 'CLI', provider: 'codex' });
  getWorkspaceRegistry().updateProject('general', { defaultDirectory: dir });
  const project = await manager.createChatSession({});
  expect((manager.getSession(project) as CodingSession).params.projectDirectory).toBe(dir);
  getWorkspaceRegistry().updateProject('general', { defaultDirectory: '' });
  const home = await manager.createChatSession({});
  expect((manager.getSession(home) as CodingSession).params.projectDirectory).toBe(homedir());
  const explicit = await manager.createChatSession({ projectDirectory: dir });
  expect((manager.getSession(explicit) as CodingSession).params.projectDirectory).toBe(dir);
});

test('PATCH without a connection and with the same connection changes a coding chat', async () => {
  const id = await manager.createChatSession({});
  const app = express(); app.use(express.json());
  app.use((req, _res, next) => { (req as any).session = { apiKey: true }; next(); });
  app.use('/api/agent-sessions', createSessionsRouter(manager));
  expect((await request(app).patch(`/api/agent-sessions/${id}/connection`).send({ model: 'second', effort: 'low' }).expect(200)).body).toMatchObject({ connectionId: 'cli', model: 'second', effort: 'low', continued: false });
  await request(app).patch(`/api/agent-sessions/${id}/connection`).send({ connectionId: 'cli', effort: 'high' }).expect(200);
  expect((await store.getHistory(id)).agentConfig).toMatchObject({ model: 'second', effort: 'high' });
  await request(app).patch(`/api/agent-sessions/${id}/connection`).send({ effort: 3 }).expect(400);
  await request(app).patch(`/api/agent-sessions/${id}/connection`).send({ model: 7 }).expect(400);
  const cleared = (await request(app).patch(`/api/agent-sessions/${id}/connection`).send({ model: null, effort: null }).expect(200)).body;
  expect(cleared).toMatchObject({ connectionId: 'cli', model: 'gpt-6.2-sol', continued: false }); expect(cleared).not.toHaveProperty('effort');
  expect((await store.getHistory(id)).agentConfig).not.toHaveProperty('effort');
  await request(app).patch(`/api/agent-sessions/${id}/connection`).send({ connectionId: 'other' }).expect(400);
});

test('a CLI chat is named after its first reply on the default text connection; a title it was given stays', async () => {
  const executor = fakeExecutor();
  executor.execute.mockResolvedValue({ content: '"Fix the flaky login test."' });
  const create = vi.spyOn(ConnectionService, 'createExecutor').mockResolvedValue(executor);
  (manager as unknown as { codingRunner: unknown }).codingRunner = vi.fn(async (_run: unknown, emit: (event: unknown) => void) => {
    emit({ type: 'message_assistant', data: { content: 'The login test waited on a timer; it now waits on the response.' } });
  });
  const id = await manager.createChatSession({});
  const session = manager.getSession(id) as CodingSession;
  await session.sendMessage('The login test fails one run in ten. Fix it.');
  // The head carries the title at once; the event goes out once it is saved.
  await vi.waitFor(() => expect(session.sseInstrumentation.exportLog().some((e) => e.event.type === 'title_updated')).toBe(true));
  expect(session.getHead().title).toBe('Fix the flaky login test');
  expect(create).toHaveBeenCalledOnce();
  expect(create).toHaveBeenCalledWith(expect.objectContaining({ id: 'text' }));
  expect((await store.getHistory(id)).title).toBe('Fix the flaky login test');

  // A chat with a name of its own is not renamed.
  const named = await manager.createChatSession({ title: 'Login flake' });
  await (manager.getSession(named) as CodingSession).sendMessage('Again, please.');
  expect(create).toHaveBeenCalledOnce();
  expect(manager.getSession(named)!.getHead().title).toBe('Login flake');
});

test('a name set by hand survives a restart and is not replaced by an automatic one', async () => {
  const create = vi.spyOn(ConnectionService, 'createExecutor').mockResolvedValue(fakeExecutor());
  const id = await manager.createChatSession({});
  const app = express(); app.use(express.json());
  app.use((req, _res, next) => { (req as any).session = { apiKey: true }; next(); });
  app.use('/api/chat-history', createChatHistoryRouter(store, manager));
  await request(app).put(`/api/chat-history/sessions/${id}/title`).send({ title: 'Release notes' }).expect(200);
  await manager.shutdown();
  manager = new SessionManager({ getExecution: async () => undefined } as never, store);
  (manager as unknown as { codingRunner: unknown }).codingRunner = vi.fn(async (_run: unknown, emit: (event: unknown) => void) => {
    emit({ type: 'message_assistant', data: { content: 'Drafted.' } });
  });
  const resumed = await manager.getOrResumeSession(id) as CodingSession;
  expect(resumed.getHead().title).toBe('Release notes');
  await resumed.sendMessage('Draft them.');
  expect(create).not.toHaveBeenCalled();
  expect((await store.getHistory(id)).title).toBe('Release notes');
});

test('generating a title for a CLI chat uses the default text connection', async () => {
  const executor = fakeExecutor();
  executor.execute.mockResolvedValue({ content: 'Codex chat about flaky tests' });
  const create = vi.spyOn(ConnectionService, 'createExecutor').mockResolvedValue(executor);
  (manager as unknown as { codingTitler: unknown }).codingTitler = async () => null;
  (manager as unknown as { codingRunner: unknown }).codingRunner = vi.fn(async (_run: unknown, emit: (event: unknown) => void) => {
    emit({ type: 'message_assistant', data: { content: 'Looked at the flaky tests.' } });
  });
  const id = await manager.createChatSession({});
  await (manager.getSession(id) as CodingSession).sendMessage('Look at the flaky tests.');
  const app = express(); app.use(express.json());
  app.use((req, _res, next) => { (req as any).session = { apiKey: true }; next(); });
  app.use('/api/chat-history', createChatHistoryRouter(store, manager));
  expect((await request(app).post(`/api/chat-history/sessions/${id}/title`).expect(200)).body.title).toBe('Codex chat about flaky tests');
  expect(create).toHaveBeenCalledWith(expect.objectContaining({ id: 'text' }));
  expect(manager.getSession(id)!.getHead().title).toBe('Codex chat about flaky tests');
});


test.each(['coding', 'parallel'] as const)('%s profile and guidance survive a stored chat reload', async (profile) => {
  const executors: OpenAILLMExecutor[] = [];
  vi.spyOn(ConnectionService, 'createExecutor').mockImplementation(async () => {
    const executor = new OpenAILLMExecutor('unused'); executors.push(executor); return executor;
  });
  const id = await manager.createChatSession({ connectionId: 'text', projectDirectory: dir,
    toolProfile: profile, descriptiveMode: false, systemPrompt: 'Fix the project.' });
  await manager.getSession(id)!.flush();
  expect((await store.getHistory(id)).agentConfig).toMatchObject({ toolProfile: profile });
  expect(!!executors.at(-1)?.getTool('tools_discover')).toBe(profile === 'coding');
  expect(executors.at(-1)?.getSystemPrompt()).toContain('independent file reads');
  await manager.shutdown();
  manager = new SessionManager({ getExecution: async () => undefined, hydrateExecutionFromRow: async () => undefined } as never, store);
  await manager.getOrResumeSession(id);
  expect(!!executors.at(-1)?.getTool('tools_discover')).toBe(profile === 'coding');
  const prompt = executors.at(-1)?.getSystemPrompt() ?? '';
  expect(prompt).toContain('Fix the project.');
  expect(prompt.match(/independent file reads/g)).toHaveLength(1);
});


test.each(['parallel', 'coding'] as const)('%s API preset matches the measured model payload', async (profile) => {
  const executors: OpenAILLMExecutor[] = [];
  vi.spyOn(ConnectionService, 'createExecutor').mockImplementation(async () => {
    const executor = new OpenAILLMExecutor('unused');
    executor.setParams({ model: 'local', temperature: 0 });
    executors.push(executor); return executor;
  });
  const base = 'Fix the project.';
  const options = { connectionId: 'text', projectDirectory: dir, descriptiveMode: false,
    nativePlugins: ['file-system', 'shell-exec', 'code-structure'], systemPrompt: base };
  await manager.createChatSession(options);
  const measured = executors.at(-1)!;
  if (profile === 'coding') applyCodingToolProfile(measured, dir);
  measured.setSystemPrompt(base + (profile === 'parallel' ? ' ' + PARALLEL_READ_GUIDANCE : '\n\n' + CODING_GUIDANCE));
  measured.setParams({ ...measured.getParams(), parallel_tool_calls: true });
  await manager.createChatSession({ ...options, toolProfile: profile });
  const native = executors.at(-1)!;
  const wire = (executor: OpenAILLMExecutor) => (executor as unknown as {
    chatParams(input: unknown): unknown;
  }).chatParams([{ role: 'system', content: executor.getSystemPrompt() }, { role: 'user', content: 'Fix the task.' }]);
  expect(wire(native)).toEqual(wire(measured));
});
