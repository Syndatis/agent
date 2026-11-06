import express from 'express';
import request from 'supertest';

import { requireAuth } from '../../../src/routes/auth.js';
import { createHealthRouter } from '../../../src/routes/healthRoutes.js';

function buildApp(): express.Application {
  const app = express();
  app.use('/api/health', createHealthRouter({ host: '127.0.0.1', port: 4040, version: '1.2.3' }));
  // Mounted alongside a guarded route so the test proves health is reachable
  // *because* it is public, not because nothing in the app is guarded.
  app.get('/api/protected', requireAuth, (_req, res) => res.json({ ok: true }));
  return app;
}

describe('GET /api/health', () => {
  const priorToken = process.env.SIDECAR_AUTH_TOKEN;

  afterEach(() => {
    if (priorToken === undefined) delete process.env.SIDECAR_AUTH_TOKEN;
    else process.env.SIDECAR_AUTH_TOKEN = priorToken;
  });

  test('answers without a credential', async () => {
    delete process.env.SIDECAR_AUTH_TOKEN;
    const res = await request(buildApp()).get('/api/health');
    expect(res.status).toBe(200);
    expect(res.body.status).toBe('ok');
  });

  test('the same app still rejects an unauthenticated API call', async () => {
    delete process.env.SIDECAR_AUTH_TOKEN;
    const res = await request(buildApp()).get('/api/protected');
    expect(res.status).toBe(401);
  });

  test('reports the address it was configured with, and its own pid', async () => {
    const res = await request(buildApp()).get('/api/health');
    expect(res.body.host).toBe('127.0.0.1');
    expect(res.body.port).toBe(4040);
    expect(res.body.version).toBe('1.2.3');
    expect(res.body.pid).toBe(process.pid);
    expect(typeof res.body.uptimeSeconds).toBe('number');
    expect(Date.parse(res.body.startedAt)).not.toBeNaN();
  });

  test('`managed` follows SIDECAR_AUTH_TOKEN without disclosing it', async () => {
    process.env.SIDECAR_AUTH_TOKEN = 'launch-secret';
    const withToken = await request(buildApp()).get('/api/health');
    expect(withToken.body.managed).toBe(true);
    expect(JSON.stringify(withToken.body)).not.toContain('launch-secret');

    delete process.env.SIDECAR_AUTH_TOKEN;
    const without = await request(buildApp()).get('/api/health');
    expect(without.body.managed).toBe(false);
  });

  test('exposes nothing but the documented fields', async () => {
    const res = await request(buildApp()).get('/api/health');
    expect(Object.keys(res.body).sort()).toEqual(
      ['bootId', 'host', 'managed', 'pid', 'port', 'startedAt', 'status', 'uptimeSeconds', 'version'].sort(),
    );
  });
});
