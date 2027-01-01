import { PersonaService } from '@syndatis-agent/core/services';
import express, { type RequestHandler } from 'express';
import request from 'supertest';

import { SSEStreamInstrumentation } from '../../../src/instrumentation/SSEStreamInstrumentation.js';
import { createSessionsRouter } from '../../../src/routes/sessionsRoutes.js';
import { errorHandler } from '../../../src/server/errorHandler.js';
import { ChatSession } from '../../../src/sessions/ChatSession.js';
import { SessionManager } from '../../../src/sessions/SessionManager.js';
import type { SessionMessage } from '../../../src/sessions/types.js';
import { WorkflowSession } from '../../../src/sessions/WorkflowSession.js';

function fakeSession(overrides: Partial<{
  id: string;
  type: string;
  provideInput: ReturnType<typeof vi.fn>;
  provideChoices: ReturnType<typeof vi.fn>;
  interrupt: ReturnType<typeof vi.fn>;
  sendMessage: ReturnType<typeof vi.fn>;
  getSnapshot: ReturnType<typeof vi.fn>;
  sseInstrumentation: any;
}> = {}) {
  return {
    id: overrides.id ?? 's1',
    type: overrides.type ?? 'chat',
    provideInput: overrides.provideInput ?? vi.fn(() => false),
    provideChoices: overrides.provideChoices ?? vi.fn(() => false),
    interrupt: overrides.interrupt ?? vi.fn(),
    sendMessage: overrides.sendMessage ?? vi.fn().mockResolvedValue(undefined),
    messageRefusal: vi.fn(() => null),
    getSnapshot:
      overrides.getSnapshot ??
      vi.fn(() => ({ id: 's1', type: 'chat', status: 'idle' })),
    sseInstrumentation: overrides.sseInstrumentation ?? {
      getRecentEvents: vi.fn(() => []),
      registerClient: vi.fn(),
      unregisterClient: vi.fn(),
    },
  } as any;
}

function fakeManager(overrides: Partial<{
  createChatSession: ReturnType<typeof vi.fn>;
  createWorkflowSession: ReturnType<typeof vi.fn>;
  getSession: (id: string) => any;
  getOrResumeSession: (id: string) => Promise<any>;
  resumeWorkflow: (id: string) => Promise<boolean>;
  listSessions: () => any[];
  deleteSession: (id: string) => Promise<boolean>;
}> = {}) {
  const defaultLookup = (id: string) => (id === 's1' ? fakeSession() : null);
  const getSession = overrides.getSession ?? vi.fn(defaultLookup);
  return {
    createChatSession: overrides.createChatSession ?? vi.fn().mockResolvedValue('s-chat'),
    createWorkflowSession: overrides.createWorkflowSession ?? vi.fn().mockResolvedValue('s-wf'),
    getSession,
    // As in SessionManager: the live session first, else the store (here, none).
    getOrResumeSession:
      overrides.getOrResumeSession ?? vi.fn(async (id: string) => getSession(id) ?? null),
    resumeWorkflow: overrides.resumeWorkflow ?? vi.fn(async () => true),
    listSessions: overrides.listSessions ?? vi.fn(() => []),
    deleteSession: overrides.deleteSession ?? vi.fn(async () => true),
  } as any;
}

function buildApp(manager: any, authenticated = true): express.Application {
  const app = express();
  // Match the production body limit (main.ts) — the default 100kb would make
  // the body parser reject a large attachment with a 413 before our own
  // validation ever runs.
  app.use(express.json({ limit: '50mb' }));
  const stubSession: RequestHandler = (req, _res, next) => {
    (req as any).session = authenticated ? { apiKey: 'k' } : {};
    next();
  };
  app.use(stubSession);
  app.use('/api/agent-sessions', createSessionsRouter(manager));
  app.use(errorHandler);
  return app;
}

describe('sessionsRoutes', () => {
  test('requires auth', async () => {
    const app = buildApp(fakeManager(), false);
    const res = await request(app).get('/api/agent-sessions');
    expect(res.status).toBe(401);
  });

  test('GET /:id/info answers the session\'s facts, and 404 for no such session', async () => {
    const info = { id: 's1', turns: 3 };
    const app = buildApp({ ...fakeManager(), sessionInfo: vi.fn(async (id: string) => (id === 's1' ? info : null)) });
    const found = await request(app).get('/api/agent-sessions/s1/info');
    expect(found.status).toBe(200);
    expect(found.body).toEqual({ info });
    expect((await request(app).get('/api/agent-sessions/nope/info')).status).toBe(404);
  });

  describe('POST /', () => {
    test('creates a chat session', async () => {
      const manager = fakeManager();
      const res = await request(buildApp(manager))
        .post('/api/agent-sessions')
        .send({ type: 'chat', connectionId: 'c' });
      expect(res.status).toBe(201);
      expect(res.body.sessionId).toBe('s-chat');
      expect(manager.createChatSession).toHaveBeenCalledWith({ connectionId: 'c' });
    });

    test('creates a workflow session', async () => {
      const manager = fakeManager();
      const res = await request(buildApp(manager))
        .post('/api/agent-sessions')
        .send({ type: 'workflow', workflowPath: 'wf.json', params: { a: 1 } });
      expect(res.status).toBe(201);
      expect(res.body.sessionId).toBe('s-wf');
      expect(manager.createWorkflowSession).toHaveBeenCalledWith({
        workflowPath: 'wf.json',
        params: { a: 1 },
      });
    });

    test('a chat named by persona alone gets the persona\'s connection, prompt and tools; what the client sent wins', async () => {
      const getPersona = vi.spyOn(PersonaService, 'getPersona').mockResolvedValue({
        id: 'coder', name: 'Coder', connectionId: ' conn-a ', promptFile: 'coder.txt', mcpServers: ['web'],
        nativePlugins: ['file-system', 'shell-exec'], allowedSubagents: ['reviewer'],
        workflows: [{ workflowId: 'review' }, { workflowId: '' }],
      });
      const loadPrompt = vi.spyOn(PersonaService, 'loadPromptFromFile').mockResolvedValue('You write code.');
      try {
        const manager = fakeManager();
        const bare = await request(buildApp(manager)).post('/api/agent-sessions').send({ type: 'chat', personaId: 'coder', projectId: 'p' });
        expect(bare.status).toBe(201);
        expect(manager.createChatSession).toHaveBeenLastCalledWith({
          personaId: 'coder', projectId: 'p', connectionId: 'conn-a', title: 'Coder', systemPrompt: 'You write code.',
          mcpServers: ['web'], nativePlugins: ['file-system', 'shell-exec'], workflows: [{ workflowId: 'review' }],
        });
        expect(loadPrompt).toHaveBeenCalledWith('coder.txt');
        await request(buildApp(manager)).post('/api/agent-sessions')
          .send({ type: 'chat', personaId: 'coder', connectionId: 'other', systemPrompt: 'Own prompt.', mcpServers: [], title: 'Mine' });
        expect(manager.createChatSession).toHaveBeenLastCalledWith({
          personaId: 'coder', connectionId: 'other', systemPrompt: 'Own prompt.', mcpServers: [], title: 'Mine',
          nativePlugins: ['file-system', 'shell-exec'], workflows: [{ workflowId: 'review' }],
        });
        getPersona.mockResolvedValueOnce(null);
        const missing = await request(buildApp(manager)).post('/api/agent-sessions').send({ type: 'chat', personaId: 'gone' });
        expect(missing.status).toBe(404);
        expect(missing.body.error).toContain("Persona 'gone' not found");
      } finally {
        getPersona.mockRestore();
        loadPrompt.mockRestore();
      }
    });

    test('400 on missing type', async () => {
      const res = await request(buildApp(fakeManager())).post('/api/agent-sessions').send({});
      expect(res.status).toBe(400);
    });

    test('400 on unknown type', async () => {
      const res = await request(buildApp(fakeManager()))
        .post('/api/agent-sessions')
        .send({ type: 'weird' });
      expect(res.status).toBe(400);
    });

    test('500 when creation fails', async () => {
      const manager = fakeManager({
        createChatSession: vi.fn().mockRejectedValue(new Error('connection missing')),
      });
      const res = await request(buildApp(manager))
        .post('/api/agent-sessions')
        .send({ type: 'chat', connectionId: 'c' });
      expect(res.status).toBe(500);
    });
  });

  describe('GET /:id', () => {
    test('returns snapshot', async () => {
      const res = await request(buildApp(fakeManager())).get('/api/agent-sessions/s1');
      expect(res.status).toBe(200);
      expect(res.body.session).toEqual({ id: 's1', type: 'chat', status: 'idle' });
    });

    test('404 when missing', async () => {
      const res = await request(buildApp(fakeManager())).get('/api/agent-sessions/nope');
      expect(res.status).toBe(404);
    });
  });

  describe('POST /:id/messages', () => {
    test('202 accepted and forwards to session.sendMessage', async () => {
      const session = fakeSession();
      const manager = fakeManager({ getSession: vi.fn(() => session) });
      const res = await request(buildApp(manager))
        .post('/api/agent-sessions/s1/messages')
        .send({ content: 'hi' });
      expect(res.status).toBe(202);
      // Allow the async send to schedule
      await new Promise((r) => setImmediate(r));
      expect(session.sendMessage).toHaveBeenCalledWith('hi', undefined, undefined);
    });

    test('drops a client-claimed session origin, keeping only the delivery mode', async () => {
      const session = fakeSession();
      const manager = fakeManager({ getSession: vi.fn(() => session) });
      const res = await request(buildApp(manager))
        .post('/api/agent-sessions/s1/messages')
        .send({ content: 'hi', delivery: 'queue', options: { from: 'session', fromSessionId: 'sess-x', hops: 1, note: 'kept' } });
      expect(res.status).toBe(202);
      await new Promise((r) => setImmediate(r));
      expect(session.sendMessage).toHaveBeenCalledWith('hi', undefined, { note: 'kept', delivery: 'queue' });
    });

    test('400 on empty content', async () => {
      const session = fakeSession();
      const manager = fakeManager({ getSession: vi.fn(() => session) });
      const res = await request(buildApp(manager))
        .post('/api/agent-sessions/s1/messages')
        .send({ content: '' });
      expect(res.status).toBe(400);
    });

    test('202 forwards attachments to session.sendMessage', async () => {
      const session = fakeSession();
      const manager = fakeManager({ getSession: vi.fn(() => session) });
      const attachments = [{ data: 'QkFTRTY0', mimeType: 'image/png', name: 'pic.png' }];
      const res = await request(buildApp(manager))
        .post('/api/agent-sessions/s1/messages')
        .send({ content: 'what is this?', attachments });
      expect(res.status).toBe(202);
      await new Promise((r) => setImmediate(r));
      expect(session.sendMessage).toHaveBeenCalledWith('what is this?', attachments, undefined);
    });

    test('202 accepts an attachment-only message (empty content)', async () => {
      const session = fakeSession();
      const manager = fakeManager({ getSession: vi.fn(() => session) });
      const res = await request(buildApp(manager))
        .post('/api/agent-sessions/s1/messages')
        .send({ content: '', attachments: [{ data: 'QkFTRTY0', mimeType: 'image/png' }] });
      expect(res.status).toBe(202);
    });

    test('400 on a disallowed attachment mime type', async () => {
      const session = fakeSession();
      const manager = fakeManager({ getSession: vi.fn(() => session) });
      const res = await request(buildApp(manager))
        .post('/api/agent-sessions/s1/messages')
        .send({ content: 'x', attachments: [{ data: 'QkFTRTY0', mimeType: 'application/pdf' }] });
      expect(res.status).toBe(400);
      expect(res.body.error).toMatch(/Unsupported attachment type/);
      expect(session.sendMessage).not.toHaveBeenCalled();
    });

    test('400 when attachments exceed the per-file size cap', async () => {
      const session = fakeSession();
      const manager = fakeManager({ getSession: vi.fn(() => session) });
      // The cap is 8 MiB decoded; base64 inflates by 4/3, so 11.2M chars
      // decodes to ~8.4M bytes — over it.
      const res = await request(buildApp(manager))
        .post('/api/agent-sessions/s1/messages')
        .send({ content: 'x', attachments: [{ data: 'A'.repeat(11_200_000), mimeType: 'image/png' }] });
      expect(res.status).toBe(400);
      expect(res.body.error).toMatch(/per-file limit/);
    });

    test('404 when session missing', async () => {
      const manager = fakeManager({ getSession: vi.fn(() => null) });
      const res = await request(buildApp(manager))
        .post('/api/agent-sessions/nope/messages')
        .send({ content: 'hi' });
      expect(res.status).toBe(404);
    });

    /** A workflow run as the manager reports it, behind a real WorkflowSession. */
    function workflowRun(opts: { iterative: boolean; status: string; awaiting: boolean }) {
      const workflows = {
        getExecutionStatus: vi.fn(() => ({ status: opts.status })),
        isAwaitingInput: vi.fn(() => opts.awaiting),
        getPendingInputOptions: vi.fn(() => (opts.awaiting ? [{ name: 'continue', requiredParams: [{ name: 'ask' }] }] : null)),
        provideHumanInput: vi.fn(() => true),
        cancelWorkflow: vi.fn(() => true),
      };
      const session = new WorkflowSession('s1', workflows as any, 'exec-1', 'wf.json', new SSEStreamInstrumentation(), { iterative: opts.iterative });
      return { session, workflows };
    }

    test('an iterative workflow waiting for its next message takes it, as the answer it awaits', async () => {
      const { session, workflows } = workflowRun({ iterative: true, status: 'paused', awaiting: true });
      const res = await request(buildApp(fakeManager({ getSession: vi.fn(() => session) })))
        .post('/api/agent-sessions/s1/messages')
        .send({ content: 'next iteration' });
      expect(res.status).toBe(202);
      await new Promise((r) => setImmediate(r));
      expect(workflows.provideHumanInput).toHaveBeenCalledWith('exec-1', 'continue', { ask: 'next iteration' });
    });

    test('an iterative workflow mid-iteration, and any other workflow run, refuse a message saying why', async () => {
      const busy = workflowRun({ iterative: true, status: 'running', awaiting: false });
      let res = await request(buildApp(fakeManager({ getSession: vi.fn(() => busy.session) })))
        .post('/api/agent-sessions/s1/messages')
        .send({ content: 'too early' });
      expect(res.status).toBe(409);
      expect(res.body.error).toMatch(/not waiting for a message/);

      const plain = workflowRun({ iterative: false, status: 'completed', awaiting: false });
      res = await request(buildApp(fakeManager({ getSession: vi.fn(() => plain.session) })))
        .post('/api/agent-sessions/s1/messages')
        .send({ content: 'hello' });
      expect(res.status).toBe(409);
      expect(res.body.error).toMatch(/through \/input/);
      expect(plain.workflows.provideHumanInput).not.toHaveBeenCalled();
    });
  });

  describe('POST /:id/input', () => {
    test('200 when provideInput returns true', async () => {
      const session = fakeSession({ provideInput: vi.fn(() => true) });
      const manager = fakeManager({ getSession: vi.fn(() => session) });
      const res = await request(buildApp(manager))
        .post('/api/agent-sessions/s1/input')
        .send({ option: 'yes', params: { foo: 1 } });
      expect(res.status).toBe(200);
      expect(session.provideInput).toHaveBeenCalledWith('yes', { foo: 1 });
    });

    test('409 when provideInput returns false', async () => {
      const session = fakeSession({ provideInput: vi.fn(() => false) });
      const manager = fakeManager({ getSession: vi.fn(() => session) });
      const res = await request(buildApp(manager))
        .post('/api/agent-sessions/s1/input')
        .send({ option: 'yes' });
      expect(res.status).toBe(409);
    });

    test('400 when option missing', async () => {
      const manager = fakeManager({ getSession: vi.fn(() => fakeSession()) });
      const res = await request(buildApp(manager))
        .post('/api/agent-sessions/s1/input')
        .send({});
      expect(res.status).toBe(400);
    });

    test('a several-choice answer goes to provideChoices with every option', async () => {
      const session = fakeSession({ provideChoices: vi.fn(() => true) });
      const res = await request(buildApp(fakeManager({ getSession: vi.fn(() => session) })))
        .post('/api/agent-sessions/s1/input')
        .send({ options: ['o0', 'o2'] });
      expect(res.status).toBe(200);
      expect(session.provideChoices).toHaveBeenCalledWith(['o0', 'o2']);
      expect(session.provideInput).not.toHaveBeenCalled();
    });

    test('409 when the session takes no several-choice answer', async () => {
      const session = fakeSession({ provideChoices: vi.fn(() => false) });
      const res = await request(buildApp(fakeManager({ getSession: vi.fn(() => session) })))
        .post('/api/agent-sessions/s1/input')
        .send({ options: ['o0'] });
      expect(res.status).toBe(409);
    });

    test.each([[[]], [['o0', 2]], [['']], ['o0']])('400 for options %j', async (options) => {
      const session = fakeSession({ provideChoices: vi.fn(() => true) });
      const res = await request(buildApp(fakeManager({ getSession: vi.fn(() => session) })))
        .post('/api/agent-sessions/s1/input')
        .send({ options });
      expect(res.status).toBe(400);
      expect(session.provideChoices).not.toHaveBeenCalled();
    });
  });

  describe('POST /:id/resume', () => {
    test('a workflow started this boot is resumed by its execution id, not its session id', async () => {
      const workflows = { getExecutionStatus: vi.fn(() => ({ status: 'interrupted' })), isAwaitingInput: vi.fn(() => false) };
      const session = new WorkflowSession('sess_test_1', workflows as any, 'exec_test_1', 'wf.json', new SSEStreamInstrumentation());
      const resumeWorkflow = vi.fn(async () => true);
      const res = await request(buildApp(fakeManager({ getSession: vi.fn(() => session), resumeWorkflow })))
        .post('/api/agent-sessions/sess_test_1/resume');
      expect(res.status).toBe(200);
      expect(resumeWorkflow).toHaveBeenCalledWith('exec_test_1');
    });

    test('a chat cannot be resumed', async () => {
      const res = await request(buildApp(fakeManager())).post('/api/agent-sessions/s1/resume');
      expect(res.status).toBe(400);
    });
  });

  describe('POST /:id/compact', () => {
    test('a refusal carries its reason as `error`, the field clients read', async () => {
      const session = { ...fakeSession(), compactNow: vi.fn(async () => ({ ok: false, message: 'A turn is running.' })) };
      const res = await request(buildApp(fakeManager({ getSession: vi.fn(() => session) })))
        .post('/api/agent-sessions/s1/compact');
      expect(res.status).toBe(409);
      expect(res.body).toEqual({ ok: false, message: 'A turn is running.', error: 'A turn is running.' });
    });
  });

  describe('POST /:id/interrupt', () => {
    test('200 and forwards reason', async () => {
      const session = fakeSession();
      const manager = fakeManager({ getSession: vi.fn(() => session) });
      const res = await request(buildApp(manager))
        .post('/api/agent-sessions/s1/interrupt')
        .send({ reason: 'stop' });
      expect(res.status).toBe(200);
      expect(session.interrupt).toHaveBeenCalledWith('stop');
    });
  });

  describe('DELETE /:id', () => {
    test('204 on success', async () => {
      const manager = fakeManager({ deleteSession: vi.fn(async () => true) });
      const res = await request(buildApp(manager)).delete('/api/agent-sessions/s1');
      expect(res.status).toBe(204);
    });

    test('404 when missing', async () => {
      const manager = fakeManager({ deleteSession: vi.fn(async () => false) });
      const res = await request(buildApp(manager)).delete('/api/agent-sessions/gone');
      expect(res.status).toBe(404);
    });
  });

  // The client rebuilds a session with an event log from its stream and
  // ignores `messages` (session-view seedFromSnapshot), so neither the
  // snapshot nor the list may carry them: they were 11 MB of an 11 MB
  // snapshot and 13.5 MB of a seven-session list.
  describe('snapshot and list carry no history the client ignores', () => {
    const big = (n: number): SessionMessage[] => Array.from({ length: n }, (_, i) => ({
      role: i % 2 ? 'assistant' : 'user', content: `${i}:`.padEnd(20_000, 'x'), timestamp: new Date(0).toISOString(),
    }));
    const executor = () => ({
      executeStreaming: vi.fn(), setSystemPrompt: vi.fn(), interrupt: vi.fn(), clearInterrupt: vi.fn(),
      setInstrumentation: vi.fn(), getMessages: vi.fn(() => []), getTool: vi.fn(), addTool: vi.fn(),
    }) as any;
    function chat(id: string, withLog: boolean, extra: Record<string, unknown> = {}) {
      const sse = new SSEStreamInstrumentation();
      if (withLog) sse.importLog([{ seq: 1, event: { type: 'message_user', data: { content: 'hi' } } as any }]);
      return new ChatSession(id, executor(), sse, {
        title: id, seedMessages: big(200), modelName: 'm', workingDirectory: '/work',
        scope: { projectId: 'p', taskId: 'p:t' }, ...extra,
      } as any);
    }
    function app(...sessions: ChatSession[]) {
      const map = new Map(sessions.map((s) => [s.id, s]));
      return buildApp(fakeManager({
        getSession: (id) => map.get(id) ?? null,
        getOrResumeSession: async (id) => map.get(id) ?? null,
        listSessions: () => SessionManager.prototype.listSessions.call({ sessions: map } as never),
      }));
    }

    test('a session with an event log: no messages, a count, and a body under 10 KB', async () => {
      const res = await request(app(chat('logged', true))).get('/api/agent-sessions/logged');
      expect(res.status).toBe(200);
      expect(res.text.length).toBeLessThan(10_000); // 200 × 20 KB of history = 4 MB before
      expect(res.body.session).not.toHaveProperty('messages');
      expect(res.body.session).toMatchObject({ id: 'logged', type: 'chat', status: 'idle', title: 'logged',
        metadata: { hasEventLog: true, messageCount: 200, model: 'm', projectId: 'p', taskId: 'p:t', projectDirectory: '/work' } });
    });

    test('a legacy session with no log still gets its messages', async () => {
      const res = await request(app(chat('legacy', false))).get('/api/agent-sessions/legacy');
      expect(res.body.session.metadata).toMatchObject({ hasEventLog: false, messageCount: 200 });
      expect(res.body.session.messages).toHaveLength(200);
    });

    test('the list carries heads only, with every field its readers use', async () => {
      const res = await request(app(chat('logged', true), chat('legacy', false, { parentSessionId: 'logged' }))).get('/api/agent-sessions');
      expect(res.status).toBe(200);
      expect(res.text.length).toBeLessThan(10_000);
      expect(res.body.sessions).toHaveLength(2);
      for (const head of res.body.sessions) {
        expect(head).not.toHaveProperty('messages');
        expect(head).toMatchObject({ type: 'chat', status: 'idle', title: head.id,
          createdAt: expect.any(String), updatedAt: expect.any(String),
          metadata: { messageCount: 200, model: 'm', coordinator: false, projectId: 'p', taskId: 'p:t', projectDirectory: '/work' } });
      }
      expect(res.body.sessions[1].metadata).toMatchObject({ parentSessionId: 'logged', hasEventLog: false });
    });
  });
});
