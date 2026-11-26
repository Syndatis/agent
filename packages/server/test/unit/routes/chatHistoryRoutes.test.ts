import { mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import path from 'node:path';

import { ConnectionService, setWorkspaceRegistry, WorkspaceRegistry } from '@syndatis-agent/core/services';
import express, { type RequestHandler } from 'express';
import request from 'supertest';

import { SSEStreamInstrumentation } from '../../../src/instrumentation/SSEStreamInstrumentation.js';
import { createChatHistoryRouter } from '../../../src/routes/chatHistoryRoutes.js';
import { errorHandler } from '../../../src/server/errorHandler.js';
import { SessionConflictError } from '../../../src/sessions/Session.js';
import { WorkflowSession } from '../../../src/sessions/WorkflowSession.js';

function fakeStore(overrides: Partial<{
  listRecent: ReturnType<typeof vi.fn>;
  getHistory: ReturnType<typeof vi.fn>;
}> = {}) {
  return {
    listRecent: overrides.listRecent ?? vi.fn().mockResolvedValue([]),
    getHistory: overrides.getHistory ?? vi.fn().mockResolvedValue({ messages: [], agentConfig: null }),
  } as any;
}

function buildApp(store: any, authenticated = true, open: unknown[] = []): express.Application {
  const app = express();
  app.use(express.json());
  const stubSession: RequestHandler = (req, _res, next) => {
    (req as any).session = authenticated ? { apiKey: 'k' } : {};
    next();
  };
  app.use(stubSession);
  app.use('/api/chat-history', createChatHistoryRouter(store, { listSessions: () => open } as never));
  return app;
}

describe('chatHistoryRoutes', () => {
  test('requires auth', async () => {
    const res = await request(buildApp(fakeStore(), false)).get('/api/chat-history/sessions');
    expect(res.status).toBe(401);
  });

  describe('GET /sessions', () => {
    test('returns recent list with default limit', async () => {
      const store = fakeStore({
        listRecent: vi.fn().mockResolvedValue([{ sessionId: 's1', createdAt: '2026-04-17' }]),
      });
      const res = await request(buildApp(store)).get('/api/chat-history/sessions');
      expect(res.status).toBe(200);
      expect(res.body.sessions).toHaveLength(1);
      expect(store.listRecent).toHaveBeenCalledWith(10);
    });

    test('lists an open chat that has no saved row yet', async () => {
      const store = fakeStore({ listRecent: vi.fn().mockResolvedValue([{ sessionId: 's1', createdAt: '2026-04-17 10:00:00.000' }]) });
      const fresh = { id: 's2', type: 'chat', status: 'idle', createdAt: '2026-04-18T09:00:00.000Z', updatedAt: '2026-04-18T09:00:00.000Z', metadata: { projectId: 'proj-a' } };
      const res = await request(buildApp(store, true, [fresh])).get('/api/chat-history/sessions');
      expect(res.body.sessions.map((c: { sessionId: string }) => c.sessionId)).toEqual(['s2', 's1']);
    });

    test('respects custom limit', async () => {
      const store = fakeStore();
      await request(buildApp(store)).get('/api/chat-history/sessions?limit=25');
      expect(store.listRecent).toHaveBeenCalledWith(25);
    });

    test('falls back to default on bad limit', async () => {
      const store = fakeStore();
      await request(buildApp(store)).get('/api/chat-history/sessions?limit=bogus');
      expect(store.listRecent).toHaveBeenCalledWith(10);
    });
  });

  describe('GET /sessions/:id', () => {
    test('returns history', async () => {
      const store = fakeStore({
        getHistory: vi.fn().mockResolvedValue({
          messages: [{ role: 'user', content: 'hi' }],
          agentConfig: { provider: 'openai' },
        }),
      });
      const res = await request(buildApp(store)).get('/api/chat-history/sessions/abc');
      expect(res.status).toBe(200);
      expect(res.body.messages).toHaveLength(1);
      expect(res.body.agentConfig).toEqual({ provider: 'openai' });
      expect(store.getHistory).toHaveBeenCalledWith('abc');
    });

    test('returns empty history for unknown id', async () => {
      const store = fakeStore();
      const res = await request(buildApp(store)).get('/api/chat-history/sessions/missing');
      expect(res.status).toBe(200);
      expect(res.body).toEqual({ messages: [], agentConfig: null });
    });
  });

  describe('POST /sessions/:id/title', () => {
    afterEach(() => vi.restoreAllMocks());

    test('a provider refusal answers 502 with its reason and the connection, not 500', async () => {
      // A Claude Code chat's title goes to the fallback text connection, which may be out of credit.
      const mistral = { id: 'mistral-630wqv', name: 'Mistral', provider: 'mistral' };
      vi.spyOn(ConnectionService, 'getConnection').mockResolvedValue(mistral as never);
      vi.spyOn(ConnectionService, 'createExecutor').mockResolvedValue({
        setSystemPrompt: () => undefined,
        execute: () => Promise.reject(Object.assign(
          new Error('API error occurred: Status 402\nBody: {"object":"error","message":"Out of credits. Top up your balance to restore access.","type":"billing_wallet_depleted","code":"2308"}'),
          { statusCode: 402 },
        )),
      } as never);
      const store = fakeStore({
        getHistory: vi.fn().mockResolvedValue({ messages: [{ role: 'user', content: 'Why does the title fail?' }], agentConfig: { connectionId: mistral.id } }),
      });
      const app = express();
      app.use(express.json());
      app.use(((req, _res, next) => { (req as any).session = { apiKey: 'k' }; next(); }) as RequestHandler);
      app.use('/api/chat-history', createChatHistoryRouter(store, { listSessions: () => [], getSession: () => undefined } as never));

      const res = await request(app).post('/api/chat-history/sessions/s1/title');
      expect(res.status).toBe(502);
      expect(res.body).toEqual({
        error: 'Title generation on “Mistral” failed: Out of credits. Top up your balance to restore access. (HTTP 402)',
        connectionId: mistral.id,
      });
    });
  });

  describe('PATCH /sessions/:id/working-directory', () => {
    let dir: string;
    beforeEach(() => { dir = mkdtempSync(path.join(tmpdir(), 'chat-wd-')); });
    afterEach(() => rmSync(dir, { recursive: true, force: true }));

    function app(live: unknown) {
      const store = { setWorkingDirectory: vi.fn().mockResolvedValue(undefined) };
      const server = express();
      server.use(express.json());
      server.use(((req, _res, next) => { (req as any).session = { apiKey: 'k' }; next(); }) as RequestHandler);
      server.use('/api/chat-history', createChatHistoryRouter(store as never, { getSession: () => live } as never));
      server.use(errorHandler);
      return { server, store };
    }
    const patch = (server: express.Application, directory: unknown) =>
      request(server).patch('/api/chat-history/sessions/s1/working-directory').send({ directory });

    test('refuses a relative path, a missing directory and a file, writing nothing', async () => {
      const { server, store } = app(undefined);
      writeFileSync(path.join(dir, 'f.txt'), 'x');
      expect((await patch(server, 'work/project')).status).toBe(400);
      const missing = await patch(server, path.join(dir, 'nope'));
      expect(missing.status).toBe(400);
      expect(missing.body.error).toMatch(/No directory/);
      expect((await patch(server, path.join(dir, 'f.txt'))).status).toBe(400);
      expect(store.setWorkingDirectory).not.toHaveBeenCalled();
    });

    test('repoints the stored row and the open chat', async () => {
      const live = { setWorkingDirectory: vi.fn() };
      const { server, store } = app(live);
      const res = await patch(server, ` ${dir} `);
      expect(res.status).toBe(200);
      expect(store.setWorkingDirectory).toHaveBeenCalledWith('s1', dir);
      expect(live.setWorkingDirectory).toHaveBeenCalledWith(dir);
    });

    test('an open session that cannot be repointed is refused rather than left on the old directory', async () => {
      const { server, store } = app({ id: 's1' });
      const res = await patch(server, dir);
      expect(res.status).toBe(409);
      expect(store.setWorkingDirectory).not.toHaveBeenCalled();
    });

    test('an open session that refuses this move (a CLI chat mid-run) answers 409 and leaves the row as it was', async () => {
      const live = { setWorkingDirectory: vi.fn(() => { throw new SessionConflictError('This chat is running.'); }) };
      const { server, store } = app(live);
      const res = await patch(server, dir);
      expect(res.status).toBe(409);
      expect(res.body.error).toBe('This chat is running.');
      expect(store.setWorkingDirectory).not.toHaveBeenCalled();
    });
  });

  describe('renaming and re-filing reach workflow runs, loaded or stored', () => {
    let dir: string;
    beforeEach(() => {
      dir = mkdtempSync(path.join(tmpdir(), 'chat-refile-'));
      const registry = new WorkspaceRegistry(path.join(dir, 'workspace.json'));
      setWorkspaceRegistry(registry);
      registry.createProject({ name: 'Proj A' });
    });
    afterEach(() => {
      setWorkspaceRegistry(null);
      rmSync(dir, { recursive: true, force: true });
    });

    function app(opts: { chats?: string[]; runs?: string[]; live?: unknown }) {
      const store = {
        listSessionHeads: vi.fn(async (ids: string[]) => ids.filter((id) => opts.chats?.includes(id)).map((id) => ({ id }))),
        setTitle: vi.fn().mockResolvedValue(undefined),
        setScope: vi.fn().mockResolvedValue(undefined),
      };
      const workflows = {
        getWorkflow: vi.fn(async (id: string) => (opts.runs?.includes(id) ? { executionId: id } : null)),
        updateWorkflowStatus: vi.fn().mockResolvedValue(undefined),
      };
      const server = express();
      server.use(express.json());
      server.use(((req, _res, next) => { (req as any).session = { apiKey: 'k' }; next(); }) as RequestHandler);
      server.use('/api/chat-history', createChatHistoryRouter(store as never, { getSession: () => opts.live } as never, workflows as never));
      server.use(errorHandler);
      return { server, store, workflows };
    }

    test('a stored workflow run is renamed and re-filed in its own table', async () => {
      const { server, store, workflows } = app({ runs: ['exec_test_1'] });
      const renamed = await request(server).put('/api/chat-history/sessions/exec_test_1/title').send({ title: 'Nightly review' });
      expect(renamed.status).toBe(200);
      expect(workflows.updateWorkflowStatus).toHaveBeenCalledWith('exec_test_1', { title: 'Nightly review' });
      const moved = await request(server).patch('/api/chat-history/sessions/exec_test_1/scope').send({ projectId: 'proj-a' });
      expect(moved.status).toBe(200);
      expect(workflows.updateWorkflowStatus).toHaveBeenCalledWith('exec_test_1', { projectId: 'proj-a', taskId: 'proj-a:default' });
      expect(store.setTitle).not.toHaveBeenCalled();
      expect(store.setScope).not.toHaveBeenCalled();
    });

    test('a stored chat is still renamed and re-filed through the chat store', async () => {
      const { server, store, workflows } = app({ chats: ['sess_test_1'] });
      expect((await request(server).put('/api/chat-history/sessions/sess_test_1/title').send({ title: 'T' })).status).toBe(200);
      expect(store.setTitle).toHaveBeenCalledWith('sess_test_1', 'T');
      expect((await request(server).patch('/api/chat-history/sessions/sess_test_1/scope').send({ projectId: 'proj-a' })).status).toBe(200);
      expect(store.setScope).toHaveBeenCalledWith('sess_test_1', { projectId: 'proj-a', taskId: 'proj-a:default' });
      expect(workflows.updateWorkflowStatus).not.toHaveBeenCalled();
    });

    test('a loaded workflow run is renamed and re-filed through its session, by its execution id', async () => {
      const manager = {
        getExecutionStatus: vi.fn(() => ({ status: 'completed' })), isAwaitingInput: vi.fn(() => false),
        renameExecution: vi.fn().mockResolvedValue(undefined), refileExecution: vi.fn().mockResolvedValue(undefined),
      };
      const sse = new SSEStreamInstrumentation();
      const live = new WorkflowSession('sess_test_2', manager as never, 'exec_test_2', 'wf.json', sse);
      const { server, store, workflows } = app({ live });
      expect((await request(server).put('/api/chat-history/sessions/sess_test_2/title').send({ title: 'Nightly review' })).status).toBe(200);
      expect(manager.renameExecution).toHaveBeenCalledWith('exec_test_2', 'Nightly review');
      expect(live.getSnapshot().title).toBe('Nightly review');
      expect(sse.getRecentEvents(5).map((e) => e.type)).toContain('title_updated');
      expect((await request(server).patch('/api/chat-history/sessions/sess_test_2/scope').send({ projectId: 'proj-a' })).status).toBe(200);
      expect(manager.refileExecution).toHaveBeenCalledWith('exec_test_2', { projectId: 'proj-a', taskId: 'proj-a:default' });
      expect(store.setTitle).not.toHaveBeenCalled();
      expect(store.setScope).not.toHaveBeenCalled();
      expect(workflows.updateWorkflowStatus).not.toHaveBeenCalled();
    });

    test('an unknown id answers 404, changing nothing', async () => {
      const { server, store, workflows } = app({});
      expect((await request(server).put('/api/chat-history/sessions/nope/title').send({ title: 'T' })).status).toBe(404);
      expect((await request(server).patch('/api/chat-history/sessions/nope/scope').send({ projectId: 'proj-a' })).status).toBe(404);
      expect(store.setTitle).not.toHaveBeenCalled();
      expect(store.setScope).not.toHaveBeenCalled();
      expect(workflows.updateWorkflowStatus).not.toHaveBeenCalled();
    });
  });
});

