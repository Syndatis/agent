import * as fs from 'fs/promises';
import * as os from 'os';
import * as path from 'path';

import express, { type RequestHandler } from 'express';
import request from 'supertest';

import { createProjectFilesRouter } from '../../../src/routes/projectFilesRoutes.js';

function managerFor(root: string) {
  const session = {
    getSnapshot: () => ({
      id: 'chat-1',
      type: 'chat',
      status: 'idle',
      metadata: { projectDirectory: root },
    }),
  };
  return {
    getSession: (id: string) => id === 'chat-1' ? session : null,
    getOrResumeSession: async (id: string) => id === 'chat-1' ? session : null,
  } as any;
}

function buildApp(root: string): express.Application {
  const app = express();
  app.use(express.json());
  const auth: RequestHandler = (req, _res, next) => {
    (req as any).session = { apiKey: 'k' };
    next();
  };
  app.use(auth);
  app.use('/api/project-files', createProjectFilesRouter(managerFor(root)));
  app.use((err: unknown, _req: express.Request, res: express.Response, _next: express.NextFunction) => {
    res.status(500).json({ error: err instanceof Error ? err.message : String(err) });
  });
  return app;
}

describe('projectFilesRoutes containment', () => {
  let sandbox: string;
  let root: string;
  let outside: string;

  beforeEach(async () => {
    sandbox = await fs.mkdtemp(path.join(os.tmpdir(), 'project-files-route-'));
    root = path.join(sandbox, 'project');
    outside = path.join(sandbox, 'outside.txt');
    await fs.mkdir(root);
    await fs.writeFile(path.join(root, 'inside.txt'), 'inside');
    await fs.writeFile(outside, 'outside');
  });

  afterEach(async () => {
    await fs.rm(sandbox, { recursive: true, force: true });
  });

  test('requires a session id and derives the root from session state', async () => {
    expect((await request(buildApp(root)).get('/api/project-files/read').query({ path: outside })).status)
      .toBe(400);
    const escaped = await request(buildApp(root))
      .get('/api/project-files/read')
      .query({ path: outside, sessionId: 'chat-1', root: sandbox });
    expect(escaped.status).toBe(403);
    const inside = await request(buildApp(root))
      .get('/api/project-files/read')
      .query({ path: path.join(root, 'inside.txt'), sessionId: 'chat-1' });
    expect(inside.status).toBe(200);
    expect(inside.body.content).toBe('inside');
  });

  test('rejects symlinks that leave the project root', async () => {
    await fs.symlink(outside, path.join(root, 'escape.txt'));
    const res = await request(buildApp(root))
      .get('/api/project-files/read')
      .query({ path: path.join(root, 'escape.txt'), sessionId: 'chat-1' });
    expect(res.status).toBe(403);
  });

  test('confines session-scoped directory listings', async () => {
    const res = await request(buildApp(root))
      .get('/api/project-files/list')
      .query({ path: sandbox, sessionId: 'chat-1' });
    expect(res.status).toBe(403);
  });
});
