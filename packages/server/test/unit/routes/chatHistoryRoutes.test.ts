import express, { type RequestHandler } from 'express';
import request from 'supertest';

import { createChatHistoryRouter } from '../../../src/routes/chatHistoryRoutes.js';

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
      const fresh = { id: 's2', type: 'chat', status: 'idle', createdAt: '2026-04-18T09:00:00.000Z', updatedAt: '2026-04-18T09:00:00.000Z', metadata: { projectId: 'llama-cpp' } };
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
});
