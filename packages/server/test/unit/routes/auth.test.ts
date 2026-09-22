import express, { type RequestHandler } from 'express';
import request from 'supertest';

import { clearHeaderKeyCache, requireAuth } from '../../../src/routes/auth.js';
import { createStreamTicketsRouter } from '../../../src/routes/streamTickets.js';
import {
  clearStreamTickets,
  issueStreamTicket,
  MAX_OUTSTANDING_STREAM_TICKETS,
} from '../../../src/routes/streamTicketStore.js';

function buildApp(
  session: Record<string, unknown> = {},
  db?: { get: (sql: string, ...params: unknown[]) => Promise<unknown> },
): express.Application {
  const app = express();
  app.use(express.json());
  const attachSession: RequestHandler = (req, _res, next) => {
    (req as any).session = session;
    if (db) (req as any).db = db;
    next();
  };
  app.use(attachSession);
  app.use('/api/stream-tickets', createStreamTicketsRouter());
  app.get('/api/example/stream', requireAuth, (_req, res) => res.json({ ok: true }));
  app.get('/api/protected', requireAuth, (_req, res) => res.json({ ok: true }));
  return app;
}

describe('requireAuth', () => {
  const priorToken = process.env.SIDECAR_AUTH_TOKEN;

  beforeEach(() => {
    clearStreamTickets();
    clearHeaderKeyCache();
    process.env.SIDECAR_AUTH_TOKEN = 'sidecar-secret';
  });

  afterAll(() => {
    if (priorToken === undefined) delete process.env.SIDECAR_AUTH_TOKEN;
    else process.env.SIDECAR_AUTH_TOKEN = priorToken;
  });

  test('accepts a session established by POST /api/sessions', async () => {
    const res = await request(buildApp({ apiKey: 'db-key' })).get('/api/protected');
    expect(res.status).toBe(200);
  });

  test('accepts the per-launch sidecar token only from the header', async () => {
    expect((await request(buildApp()).get('/api/protected').set('x-api-key', 'sidecar-secret')).status)
      .toBe(200);
    expect((await request(buildApp()).get('/api/protected?x_api_key=sidecar-secret')).status)
      .toBe(401);
  });

  test('does not accept the removed forgeable X-Session-Id path', async () => {
    const res = await request(buildApp())
      .get('/api/protected')
      .set('X-Session-Id', 'connect.sid=s:forged.known-default-signature');
    expect(res.status).toBe(401);
  });

  test('accepts a live stream ticket only on its exact path', async () => {
    const { ticket } = issueStreamTicket('/api/example/stream');
    expect((await request(buildApp()).get(`/api/example/stream?stream_ticket=${ticket}`)).status)
      .toBe(200);
    expect((await request(buildApp()).get(`/api/protected?stream_ticket=${ticket}`)).status)
      .toBe(401);
  });

  test('consumes a stream ticket after its first successful authorization', async () => {
    const { ticket } = issueStreamTicket('/api/example/stream');
    expect((await request(buildApp({ apiKey: 'cookie-is-also-valid' })).get(`/api/example/stream?stream_ticket=${ticket}`)).status)
      .toBe(200);
    expect((await request(buildApp({ apiKey: 'cookie-is-also-valid' })).get(`/api/example/stream?stream_ticket=${ticket}`)).status)
      .toBe(401);
  });

  test('bounds outstanding tickets per server process', () => {
    for (let index = 0; index < MAX_OUTSTANDING_STREAM_TICKETS; index += 1) {
      issueStreamTicket(`/api/session-${index}/stream`, 1_000);
    }
    expect(() => issueStreamTicket('/api/overflow/stream', 1_000)).toThrow(/too many/i);
  });

  test('issues stream tickets only after authentication and only for stream paths', async () => {
    const unauthenticated = await request(buildApp())
      .post('/api/stream-tickets')
      .send({ path: '/api/example/stream' });
    expect(unauthenticated.status).toBe(401);

    const invalid = await request(buildApp({ apiKey: 'k' }))
      .post('/api/stream-tickets')
      .send({ path: '/api/connections' });
    expect(invalid.status).toBe(400);

    const issued = await request(buildApp({ apiKey: 'k' }))
      .post('/api/stream-tickets')
      .send({ path: '/api/example/stream' });
    expect(issued.status).toBe(201);
    expect(issued.body.ticket).toMatch(/^[A-Za-z0-9_-]{40,}$/);
  });

  describe('a database key in the x-api-key header', () => {
    const keys: Record<string, string> = { 'phone-key': 'active', 'old-key': 'revoked' };
    const db = {
      calls: 0,
      async get(_sql: string, key: unknown) {
        this.calls += 1;
        const status = keys[String(key)];
        return status ? { key, status } : undefined;
      },
    };

    test('is accepted when active, and sets the session for the cookie path', async () => {
      const session: Record<string, unknown> = {};
      const res = await request(buildApp(session, db)).get('/api/protected').set('x-api-key', 'phone-key');
      expect(res.status).toBe(200);
      expect(session.apiKey).toBe('phone-key');
    });

    test('is refused when revoked or unknown', async () => {
      expect((await request(buildApp({}, db)).get('/api/protected').set('x-api-key', 'old-key')).status).toBe(401);
      expect((await request(buildApp({}, db)).get('/api/protected').set('x-api-key', 'nope')).status).toBe(401);
    });

    test('is looked up once per minute, not once per request', async () => {
      db.calls = 0;
      const app = buildApp({}, db);
      await request(app).get('/api/protected').set('x-api-key', 'phone-key');
      await request(app).get('/api/protected').set('x-api-key', 'phone-key');
      await request(app).get('/api/protected').set('x-api-key', 'phone-key');
      expect(db.calls).toBe(1);
    });

    test('is refused when no database is attached to the request', async () => {
      expect((await request(buildApp({})).get('/api/protected').set('x-api-key', 'phone-key')).status).toBe(401);
    });
  });
});
