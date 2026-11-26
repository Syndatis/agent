import * as fs from 'fs/promises';
import * as os from 'os';
import * as path from 'path';

import { isWithin } from '@syndatis-agent/core/services';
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

  test('a path that is gone answers 404, not 500', async () => {
    const app = buildApp(root);
    const read = await request(app).get('/api/project-files/read').query({ path: path.join(root, 'deleted.txt'), sessionId: 'chat-1' });
    expect(read.status).toBe(404);
    const listed = await request(app).get('/api/project-files/list').query({ path: path.join(root, 'gone'), sessionId: 'chat-1' });
    expect(listed.status).toBe(404);
    expect((await request(app).get('/api/project-files/list').query({ path: path.join(sandbox, 'gone') })).status).toBe(404);
    // The session's own directory removed under it.
    await fs.rm(root, { recursive: true });
    const orphan = await request(app).get('/api/project-files/list').query({ sessionId: 'chat-1' });
    expect(orphan.status).toBe(404);
    expect(orphan.body.error).toMatch(/no longer exists/);
  });

  test('a name that starts with two dots is inside the root', async () => {
    await fs.writeFile(path.join(root, '..notes.md'), 'dotted');
    await fs.mkdir(path.join(root, '..cache'));
    const app = buildApp(root);
    const read = await request(app).get('/api/project-files/read').query({ path: path.join(root, '..notes.md'), sessionId: 'chat-1' });
    expect([read.status, read.body.content]).toEqual([200, 'dotted']);
    expect((await request(app).get('/api/project-files/list').query({ path: path.join(root, '..cache'), sessionId: 'chat-1' })).status).toBe(200);
  });
});

describe('isWithin', () => {
  test('tells a parent step from a name that starts with two dots', () => {
    expect(isWithin('/r', '/r')).toBe(true);
    expect(isWithin('/r', '/r/a/b')).toBe(true);
    expect(isWithin('/r', '/r/..cache')).toBe(true);
    expect(isWithin('/r', '/r/...md')).toBe(true);
    expect(isWithin('/r', '/')).toBe(false);
    expect(isWithin('/r', '/r2')).toBe(false);
    expect(isWithin('/r', '/other/x')).toBe(false);
  });
});

describe('projectFilesRoutes /raw', () => {
  let sandbox: string;
  let root: string;

  beforeEach(async () => {
    sandbox = await fs.mkdtemp(path.join(os.tmpdir(), 'project-files-raw-'));
    root = path.join(sandbox, 'project');
    await fs.mkdir(path.join(root, '.synagent', 'reports'), { recursive: true });
    await fs.writeFile(path.join(root, 'report.html'), '<h1>Hi</h1><script>alert(1)</script>');
    await fs.writeFile(path.join(root, 'doc.pdf'), Buffer.from('%PDF-1.4\n%\xff\xfe\n0123456789'));
    await fs.writeFile(path.join(root, 'notes.md'), '# Title\n\n| a | b |\n|---|---|\n| 1 | 2 |\n\n<script>x()</script>\n');
    await fs.writeFile(path.join(root, 'pic.png'), Buffer.from([0x89, 0x50, 0x4e, 0x47, 0, 0, 0, 0]));
    await fs.writeFile(path.join(root, '.synagent', 'reports', 'r.txt'), 'dot dir');
    await fs.writeFile(path.join(sandbox, 'outside.html'), 'secret');
  });

  afterEach(async () => {
    await fs.rm(sandbox, { recursive: true, force: true });
  });

  const raw = (query: Record<string, string>) => request(buildApp(root)).get('/api/project-files/raw').query(query);

  test('serves HTML inline, sandboxed, with scripts off', async () => {
    const res = await raw({ path: path.join(root, 'report.html'), sessionId: 'chat-1' });
    expect(res.status).toBe(200);
    expect(res.headers['content-type']).toBe('text/html; charset=utf-8');
    expect(res.headers['content-disposition']).toMatch(/^inline; filename="report.html"/);
    expect(res.headers['x-content-type-options']).toBe('nosniff');
    expect(res.headers['content-security-policy']).toMatch(/^sandbox allow-downloads;/);
    expect(res.headers['content-security-policy']).toContain("script-src 'none'");
    expect(res.headers['cache-control']).toBe('private, no-cache');
    expect(res.text).toContain('<h1>Hi</h1>');
  });

  test('serves a PDF unsandboxed (the viewer refuses a sandbox) and honours ranges', async () => {
    const res = await raw({ path: path.join(root, 'doc.pdf'), sessionId: 'chat-1' });
    expect(res.status).toBe(200);
    expect(res.headers['content-type']).toBe('application/pdf');
    expect(res.headers['content-security-policy']).toBeUndefined();
    expect(res.headers['accept-ranges']).toBe('bytes');
    const part = await request(buildApp(root)).get('/api/project-files/raw')
      .query({ path: path.join(root, 'doc.pdf'), sessionId: 'chat-1' }).set('Range', 'bytes=0-3')
      .buffer(true).parse((r, cb) => { const chunks: Buffer[] = []; r.on('data', (c: Buffer) => chunks.push(c)); r.on('end', () => cb(null, Buffer.concat(chunks))); });
    expect(part.status).toBe(206);
    expect((part.body as Buffer).toString('latin1')).toBe('%PDF');
  });

  test('markdown is source by default and a sandboxed page with render=1', async () => {
    const plain = await raw({ path: path.join(root, 'notes.md'), sessionId: 'chat-1' });
    expect(plain.headers['content-type']).toBe('text/markdown; charset=utf-8');
    const page = await raw({ path: path.join(root, 'notes.md'), sessionId: 'chat-1', render: '1' });
    expect(page.status).toBe(200);
    expect(page.headers['content-type']).toBe('text/html; charset=utf-8');
    expect(page.headers['content-security-policy']).toContain("script-src 'none'");
    expect(page.text).toContain('<h1>Title</h1>');
    expect(page.text).toContain('<table>');
    expect(page.text).not.toContain('<script>x()');
  });

  test('images get their type; a dot directory is served; relative paths are under the root', async () => {
    const png = await raw({ path: 'pic.png', sessionId: 'chat-1' });
    expect(png.status).toBe(200);
    expect(png.headers['content-type']).toBe('image/png');
    const dot = await raw({ path: path.join(root, '.synagent', 'reports', 'r.txt'), sessionId: 'chat-1' });
    expect(dot.status).toBe(200);
    expect(dot.text).toBe('dot dir');
  });

  test('download=1 asks the browser to save', async () => {
    const res = await raw({ path: path.join(root, 'report.html'), sessionId: 'chat-1', download: '1' });
    expect(res.headers['content-disposition']).toMatch(/^attachment;/);
  });

  test('confinement: session required, outside 403, symlink escape 403, missing 404, directory 400', async () => {
    expect((await raw({ path: path.join(root, 'report.html') })).status).toBe(400);
    expect((await raw({ path: path.join(sandbox, 'outside.html'), sessionId: 'chat-1' })).status).toBe(403);
    await fs.symlink(path.join(sandbox, 'outside.html'), path.join(root, 'link.html'));
    expect((await raw({ path: path.join(root, 'link.html'), sessionId: 'chat-1' })).status).toBe(403);
    expect((await raw({ path: path.join(root, 'nope.html'), sessionId: 'chat-1' })).status).toBe(404);
    expect((await raw({ path: path.join(root, '.synagent'), sessionId: 'chat-1' })).status).toBe(400);
    expect((await raw({ path: path.join(root, 'report.html'), sessionId: 'other' })).status).toBe(404);
  });

  test('is behind requireAuth', async () => {
    const app = express();
    app.use('/api/project-files', createProjectFilesRouter(managerFor(root)));
    const res = await request(app).get('/api/project-files/raw').query({ path: path.join(root, 'report.html'), sessionId: 'chat-1' });
    expect(res.status).toBe(401);
  });

  test('rejects files over 50 MB before reading or streaming them', async () => {
    const handle = await fs.open(path.join(root, 'large.md'), 'w');
    await handle.truncate(50 * 1024 * 1024 + 1);
    await handle.close();
    const res = await raw({ path: 'large.md', sessionId: 'chat-1', render: '1' });
    expect(res.status).toBe(413);
    expect(res.body.size).toBe(50 * 1024 * 1024 + 1);
  });
});
