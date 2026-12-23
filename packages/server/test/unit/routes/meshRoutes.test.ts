import express, { type RequestHandler } from 'express';
import request from 'supertest';

import { createMeshRouter } from '../../../src/routes/meshRoutes.js';
import { errorHandler } from '../../../src/server/errorHandler.js';
import { instance, sees, stopAll } from '../services/mesh/harness.js';

afterEach(stopAll);

function app(mesh: Awaited<ReturnType<typeof instance>>['mesh'], authenticated = true) {
  const out = express();
  const session: RequestHandler = (req, _res, next) => { (req as unknown as { session: unknown }).session = authenticated ? { apiKey: 'k' } : {}; next(); };
  out.use(express.json(), session);
  out.use('/api/mesh', createMeshRouter(mesh));
  out.use(errorHandler);
  return request(out);
}

test('needs a signed-in user', async () => {
  const a = await instance('a');
  expect((await app(a.mesh, false).get('/api/mesh')).status).toBe(401);
});

test('connects, shows and removes a peer without ever answering its key', async () => {
  const [a, b] = [await instance('a'), await instance('b')];
  const api = app(a.mesh);
  const added = await api.post('/api/mesh/peers').send({ url: b.url, apiKey: b.key });
  expect([added.status, added.body.state]).toEqual([201, 'connected']);
  await sees(b, 'a');
  const status = await api.get('/api/mesh');
  expect(status.body.nodes).toMatchObject([{ name: 'b' }]);
  expect(added.text + status.text).not.toContain(b.key);
  expect(status.text).not.toMatch(/privateKey|apiKey/);
  expect((await api.delete(`/api/mesh/peers/${added.body.id}`)).status).toBe(204);
  await sees(b);
});

test('runs a command there and reads it back; the other user sees and can cancel it', async () => {
  const [a, b] = [await instance('a'), await instance('b')];
  await b.mesh.updateSettings({ sharing: { execution: 'allow' } });
  await app(a.mesh).post('/api/mesh/peers').send({ url: b.url, apiKey: b.key });
  await sees(a, 'b');
  const there = `/api/mesh/nodes/${b.mesh.self().id}/jobs`;
  const quick = await app(a.mesh).post(there).send({ command: 'echo hi' });
  expect(quick.status).toBe(201);
  expect((await app(a.mesh).get(`${there}/${quick.body.job.id}?wait=10`)).body).toMatchObject({ job: { status: 'done' }, output: 'hi\n' });
  const slow = await app(a.mesh).post(there).send({ command: 'sleep 60' });
  expect((await app(b.mesh).get('/api/mesh')).body.jobs.map((j: { command: string }) => j.command)).toContain('sleep 60');
  await app(b.mesh).post(`/api/mesh/jobs/${slow.body.job.id}/cancel`);
  expect((await app(a.mesh).get(`${there}/${slow.body.job.id}?wait=10`)).body.job.status).toBe('cancelled');
});

test('explains a mistake and a refusal', async () => {
  const [a, b] = [await instance('a'), await instance('b')];
  const api = app(a.mesh);
  expect((await api.post('/api/mesh/peers').send({ url: b.url })).status).toBe(400);
  expect((await api.put('/api/mesh/settings').send({ sharing: { execution: 'x' } })).status).toBe(400);
  expect((await api.post('/api/mesh/knowledge/query').send({})).status).toBe(400);
  expect((await api.get('/api/mesh/nodes/nobody/knowledge')).status).toBe(404);
  await b.mesh.updateSettings({ sharing: { execution: 'off' } });
  await api.post('/api/mesh/peers').send({ url: b.url, apiKey: b.key });
  await sees(a, 'b');
  const refused = await api.post(`/api/mesh/nodes/${b.mesh.self().id}/jobs`).send({ command: 'true' });
  expect(refused.status).toBe(502);
  expect(JSON.stringify(refused.body)).toContain('does not run commands');
});
