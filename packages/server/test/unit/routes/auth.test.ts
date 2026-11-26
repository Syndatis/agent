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
  app.post('/api/protected', requireAuth, (_req, res) => res.json({ ok: true }));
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

    test('is accepted when active, without writing a session for each request', async () => {
      const session: Record<string, unknown> = {};
      const res = await request(buildApp(session, db)).get('/api/protected').set('x-api-key', 'phone-key');
      expect(res.status).toBe(200);
      expect(session.apiKey).toBeUndefined();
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

  describe('a key held in a cookie session', () => {
    const keys: Record<string, string> = { 'phone-key': 'active', 'old-key': 'revoked' };
    const db = { async get(_sql: string, key: unknown) { const status = keys[String(key)]; return status ? { key, status } : undefined; } };

    test('stops working once the key is revoked, and the session is dropped', async () => {
      const destroy = vi.fn((cb: (err?: unknown) => void) => cb());
      const session: Record<string, unknown> = { apiKey: 'old-key', destroy };
      const res = await request(buildApp(session, db)).get('/api/protected');
      expect(res.status).toBe(401);
      expect(destroy).toHaveBeenCalled();
    });

    test('still works while the key is active, or when it is the current sidecar token', async () => {
      expect((await request(buildApp({ apiKey: 'phone-key' }, db)).get('/api/protected')).status).toBe(200);
      expect((await request(buildApp({ apiKey: 'sidecar-secret' }, db)).get('/api/protected')).status).toBe(200);
    });

    test('a session key that is not a string is refused, not thrown on', async () => {
      // Every writer stores the key as a string; any other value is not a credential.
      const res = await request(buildApp({ apiKey: true }, db)).get('/api/protected');
      expect(res.status).toBe(401);
    });

    test('a key store that throws still gets the request answered', async () => {
      const broken = { get: () => { throw new Error('store gone'); } };
      vi.spyOn(console, 'error').mockImplementation(() => {});
      const app = buildApp({ apiKey: 'phone-key' }, broken);
      app.use(((err, _req, res, _next) => { res.status(500).json({ error: String(err) }); }) as express.ErrorRequestHandler);
      const res = await request(app).get('/api/protected');
      expect([401, 500]).toContain(res.status);
    });

    test('a revoked cookie does not hide a valid key sent with the request', async () => {
      const res = await request(buildApp({ apiKey: 'old-key' }, db)).get('/api/protected').set('x-api-key', 'sidecar-secret');
      expect(res.status).toBe(200);
    });
  });

  describe('a state-changing request authenticated only by the cookie', () => {
    const post = (headers: Record<string, string>) => {
      let req = request(buildApp({ apiKey: 'k' })).post('/api/protected');
      for (const [name, value] of Object.entries(headers)) req = req.set(name, value);
      return req.send({});
    };

    test('is refused when the browser says it came from another site (another port on the host is same-site)', async () => {
      expect((await post({ 'Sec-Fetch-Site': 'cross-site', Origin: 'http://evil.example' })).status).toBe(403);
      expect((await post({ 'Sec-Fetch-Site': 'same-site', Origin: 'http://127.0.0.1:8000' })).status).toBe(403);
    });

    test('goes ahead from the page itself, from a typed URL, or without any browser headers', async () => {
      expect((await post({ 'Sec-Fetch-Site': 'same-origin', Origin: 'http://127.0.0.1:3333' })).status).toBe(200);
      expect((await post({ 'Sec-Fetch-Site': 'none' })).status).toBe(200);
      expect((await post({})).status).toBe(200);
    });

    test('goes ahead when it carries a key header, which another site cannot add', async () => {
      expect((await post({ 'Sec-Fetch-Site': 'cross-site', Origin: 'http://evil.example', 'x-api-key': 'k' })).status).toBe(200);
    });

    test('goes ahead from a trusted cross-origin caller (the Tauri shell)', async () => {
      expect((await post({ 'Sec-Fetch-Site': 'cross-site', Origin: 'tauri://localhost' })).status).toBe(200);
    });

    test('without Sec-Fetch-Site, is judged by its Origin against the host it was sent to', async () => {
      const own = await request(buildApp({ apiKey: 'k' })).post('/api/protected').set('Host', '127.0.0.1:4040').set('Origin', 'http://127.0.0.1:4040').send({});
      expect(own.status).toBe(200);
      const proxied = await request(buildApp({ apiKey: 'k' })).post('/api/protected')
        .set('Host', 'localhost:4040').set('X-Forwarded-Host', '10.0.0.5:3333').set('Origin', 'http://10.0.0.5:3333').send({});
      expect(proxied.status).toBe(200);
      expect((await post({ Origin: 'http://127.0.0.1:9999' })).status).toBe(403);
    });

    test('reads are not affected', async () => {
      const res = await request(buildApp({ apiKey: 'k' })).get('/api/protected').set('Sec-Fetch-Site', 'cross-site');
      expect(res.status).toBe(200);
    });
  });
});
