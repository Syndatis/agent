import express, { type RequestHandler } from 'express';
import request from 'supertest';

import { createSessionsRouter } from '../../../src/routes/sessionsRoutes.js';

function fakeSession(overrides: Partial<{
  id: string;
  type: string;
  provideInput: ReturnType<typeof vi.fn>;
  interrupt: ReturnType<typeof vi.fn>;
  sendMessage: ReturnType<typeof vi.fn>;
  getSnapshot: ReturnType<typeof vi.fn>;
  sseInstrumentation: any;
}> = {}) {
  return {
    id: overrides.id ?? 's1',
    type: overrides.type ?? 'chat',
    provideInput: overrides.provideInput ?? vi.fn(() => false),
    interrupt: overrides.interrupt ?? vi.fn(),
    sendMessage: overrides.sendMessage ?? vi.fn().mockResolvedValue(undefined),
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
  return {
    createChatSession: overrides.createChatSession ?? vi.fn().mockResolvedValue('s-chat'),
    createWorkflowSession: overrides.createWorkflowSession ?? vi.fn().mockResolvedValue('s-wf'),
    getSession: overrides.getSession ?? vi.fn(defaultLookup),
    getOrResumeSession:
      overrides.getOrResumeSession ?? vi.fn(async (id: string) => defaultLookup(id)),
    resumeWorkflow: overrides.resumeWorkflow ?? vi.fn(async () => true),
    listSessions: overrides.listSessions ?? vi.fn(() => []),
    deleteSession: overrides.deleteSession ?? vi.fn(async () => true),
  } as any;
}

function buildApp(manager: any, authenticated = true): express.Application {
  const app = express();
  app.use(express.json());
  const stubSession: RequestHandler = (req, _res, next) => {
    (req as any).session = authenticated ? { apiKey: 'k' } : {};
    next();
  };
  app.use(stubSession);
  app.use('/api/agent-sessions', createSessionsRouter(manager));
  return app;
}

describe('sessionsRoutes', () => {
  test('requires auth', async () => {
    const app = buildApp(fakeManager(), false);
    const res = await request(app).get('/api/agent-sessions');
    expect(res.status).toBe(401);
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
      expect(session.sendMessage).toHaveBeenCalledWith('hi', undefined);
    });

    test('400 on empty content', async () => {
      const session = fakeSession();
      const manager = fakeManager({ getSession: vi.fn(() => session) });
      const res = await request(buildApp(manager))
        .post('/api/agent-sessions/s1/messages')
        .send({ content: '' });
      expect(res.status).toBe(400);
    });

    test('404 when session missing', async () => {
      const manager = fakeManager({ getSession: vi.fn(() => null) });
      const res = await request(buildApp(manager))
        .post('/api/agent-sessions/nope/messages')
        .send({ content: 'hi' });
      expect(res.status).toBe(404);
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
});
