import * as fs from 'fs/promises';
import * as http from 'http';
import type { AddressInfo } from 'net';
import * as os from 'os';
import * as path from 'path';

import express, { type RequestHandler } from 'express';
import request from 'supertest';

import { createDeliverablesRouter } from '../../../src/routes/deliverablesRoutes.js';
import { DeliverableLinker, deliverableToken, resolvePublicBaseUrl } from '../../../src/services/DeliverableLinks.js';

const SECRET = 'test-secret-for-deliverable-links-0123456789';

function managerFor(root: string) {
  const sessions: Record<string, { getSnapshot: () => unknown }> = {
    'chat-1': { getSnapshot: () => ({ id: 'chat-1', type: 'chat', metadata: { projectDirectory: root } }) },
    'wf-1': { getSnapshot: () => ({ id: 'wf-1', type: 'workflow', metadata: { parentSessionId: 'chat-1' } }) },
    // A child chat whose own working directory has since been removed.
    'child-1': { getSnapshot: () => ({ id: 'child-1', type: 'chat', metadata: { projectDirectory: path.join(root, 'removed-worktree'), parentSessionId: 'chat-1' } }) },
  };
  return {
    getSession: (id: string) => sessions[id] ?? null,
    getOrResumeSession: async (id: string) => sessions[id] ?? null,
  } as any;
}

function buildApp(linker: DeliverableLinker, authed = true): express.Application {
  const app = express();
  if (authed) {
    const auth: RequestHandler = (req, _res, next) => {
      (req as any).session = { apiKey: 'k' };
      next();
    };
    app.use(auth);
  }
  app.use('/api/deliverables', createDeliverablesRouter(linker));
  app.use((err: unknown, _req: express.Request, res: express.Response, _next: express.NextFunction) => {
    res.status(500).json({ error: err instanceof Error ? err.message : String(err) });
  });
  return app;
}

describe('deliverables links and routes', () => {
  let sandbox: string;
  let root: string;
  let folder: string;
  let linker: DeliverableLinker;

  beforeEach(async () => {
    sandbox = await fs.realpath(await fs.mkdtemp(path.join(os.tmpdir(), 'deliverables-route-')));
    root = path.join(sandbox, 'project');
    folder = path.join(root, '.synagent', 'deliverables');
    await fs.mkdir(path.join(folder, 'site', 'img'), { recursive: true });
    await fs.writeFile(path.join(folder, 'report.html'), '<h1>Report</h1><script>alert(1)</script>');
    await fs.writeFile(path.join(folder, 'notes.md'), '# Notes\n\n![chart](chart.png)\n');
    await fs.writeFile(path.join(folder, 'site', 'index.html'), '<img src="img/a.png">');
    await fs.writeFile(path.join(folder, 'site', 'img', 'a.png'), Buffer.from([0x89, 0x50, 0x4e, 0x47]));
    await fs.writeFile(path.join(root, 'secret.txt'), 'not a deliverable');
    linker = new DeliverableLinker(managerFor(root), SECRET, () => 'http://127.0.0.1:4040');
  });

  afterEach(async () => {
    await fs.rm(sandbox, { recursive: true, force: true });
  });

  test('a link names the session, its token and the path inside the folder', async () => {
    const link = await linker.link('chat-1', path.join(folder, 'site', 'img', 'a.png'));
    expect(link).toEqual({
      sessionId: 'chat-1',
      url: `http://127.0.0.1:4040/api/deliverables/chat-1/${deliverableToken(SECRET, 'chat-1')}/site/img/a.png`,
    });
    // A folder's link ends in a slash, so the page's relative links resolve.
    expect((await linker.link('chat-1', path.join(folder, 'site')))!.url).toMatch(/\/site\/$/);
  });

  test('a workflow run links through the chat that holds the directory', async () => {
    const link = await linker.link('wf-1', path.join(folder, 'report.html'));
    expect(link?.sessionId).toBe('chat-1');
  });

  test('a session whose directory is gone is passed over for its parent', async () => {
    const link = await linker.link('child-1', path.join(folder, 'report.html'));
    expect(link?.sessionId).toBe('chat-1');
    const list = await request(buildApp(linker)).get('/api/deliverables').query({ sessionId: 'child-1' });
    expect(list.status).toBe(404);
    expect(list.body.error).toMatch(/no longer exists/);
  });

  test('a link minted before the token code was shared still opens', async () => {
    // HMAC-SHA256 of "deliverables:chat-1" under SECRET, cut to 32 base64url characters.
    const legacy = 'ML-wXMQz4n4VxMd46WBfArckcnUz05dZ';
    expect(deliverableToken(SECRET, 'chat-1')).toBe(legacy);
    expect(linker.verify('chat-1', legacy)).toBe(true);
    expect((await request(buildApp(linker, false)).get(`/api/deliverables/chat-1/${legacy}/report.html`)).status).toBe(200);
  });

  test('a file whose name starts with two dots is served', async () => {
    await fs.writeFile(path.join(folder, '..draft.md'), '# Draft\n');
    const res = await request(buildApp(linker, false)).get(linker.href('chat-1', '..draft.md'));
    expect(res.status).toBe(200);
    expect(res.text).toContain('<h1>Draft</h1>');
  });

  test('no link for a file outside the deliverables folder', async () => {
    expect(await linker.link('chat-1', path.join(root, 'secret.txt'))).toBeNull();
    expect(await linker.link('chat-1', path.join(root, 'missing.html'))).toBeNull();
  });

  test('the link opens without any credential, sandboxed, scripts on unless turned off', async () => {
    const href = linker.href('chat-1', 'report.html');
    const res = await request(buildApp(linker, false)).get(href);
    expect(res.status).toBe(200);
    expect(res.headers['content-type']).toBe('text/html; charset=utf-8');
    expect(res.headers['content-security-policy']).toMatch(/^sandbox allow-scripts allow-downloads;/);
    expect(res.headers['content-security-policy']).not.toContain('allow-same-origin');
    expect(res.headers['content-security-policy']).not.toContain('connect-src');
    const asked = await request(buildApp(linker, false)).get(`${href}?scripts=1`);
    expect(asked.headers['content-security-policy']).toMatch(/^sandbox allow-scripts allow-downloads;/);
    const off = await request(buildApp(linker, false)).get(`${href}?scripts=0`);
    expect(off.headers['content-security-policy']).toContain("script-src 'none'");
    expect(off.headers['content-security-policy']).toMatch(/^sandbox allow-downloads;/);
  });

  test('a folder listing and rendered markdown never run scripts', async () => {
    const listing = await request(buildApp(linker, false)).get(linker.href('chat-1', '', true));
    expect(listing.status).toBe(200);
    expect(listing.text).toContain('report.html');
    expect(listing.headers['content-security-policy']).toContain("script-src 'none'");
    const markdown = await request(buildApp(linker, false)).get(linker.href('chat-1', 'notes.md'));
    expect(markdown.headers['content-security-policy']).toContain("script-src 'none'");
  });

  test('markdown opens rendered; raw=1 gives the source', async () => {
    const href = linker.href('chat-1', 'notes.md');
    const page = await request(buildApp(linker, false)).get(href);
    expect(page.headers['content-type']).toBe('text/html; charset=utf-8');
    expect(page.text).toContain('<h1>Notes</h1>');
    expect(page.text).toContain('<img src="chart.png" alt="chart"');
    const source = await request(buildApp(linker, false)).get(`${href}?raw=1`);
    expect(source.headers['content-type']).toBe('text/markdown; charset=utf-8');
    const download = await request(buildApp(linker, false)).get(`${href}?download=1`);
    expect(download.headers['content-disposition']).toMatch(/^attachment;/);
    expect(download.headers['content-type']).toBe('text/markdown; charset=utf-8');
  });

  test('a folder serves its index.html, redirecting to a trailing slash first', async () => {
    const href = linker.href('chat-1', 'site');
    const redirect = await request(buildApp(linker, false)).get(href);
    expect(redirect.status).toBe(301);
    expect(redirect.headers.location).toBe(`${href}/`);
    const index = await request(buildApp(linker, false)).get(`${href}/`);
    expect(index.status).toBe(200);
    expect(index.text).toContain('img/a.png');
    const asset = await request(buildApp(linker, false)).get(`${href}/img/a.png`);
    expect(asset.status).toBe(200);
    expect(asset.headers['content-type']).toBe('image/png');
  });

  test('the folder root lists its files as relative links', async () => {
    const res = await request(buildApp(linker, false)).get(linker.href('chat-1', '', true));
    expect(res.status).toBe(200);
    expect(res.text).toContain('href="report.html"');
    expect(res.text).toContain('href="site/"');
  });

  test('a wrong token, a climb out of the folder, or a symlink escape is refused', async () => {
    const token = deliverableToken(SECRET, 'chat-1');
    const app = buildApp(linker, false);
    expect((await request(app).get(`/api/deliverables/chat-1/${'x'.repeat(32)}/report.html`)).status).toBe(404);
    // Another session's token does not open this one.
    expect((await request(app).get(`/api/deliverables/chat-1/${deliverableToken(SECRET, 'wf-1')}/report.html`)).status).toBe(404);
    // The client's URL parser collapses %2e%2e before sending: refused either way.
    const dots = await request(app).get(`/api/deliverables/chat-1/${token}/%2e%2e/%2e%2e/secret.txt`);
    expect([400, 404]).toContain(dots.status);
    expect(dots.text).not.toContain('not a deliverable');
    expect((await request(app).get(`/api/deliverables/chat-1/${token}/..%2F..%2Fsecret.txt`)).status).toBe(400);
    await fs.symlink(path.join(root, 'secret.txt'), path.join(folder, 'escape.txt'));
    expect((await request(app).get(`/api/deliverables/chat-1/${token}/escape.txt`)).status).toBe(403);
    expect((await request(app).get(`/api/deliverables/chat-1/${token}/missing.pdf`)).status).toBe(404);
  });

  test('a literal .. segment sent as is (no client normalisation) is refused', async () => {
    const server = buildApp(linker, false).listen(0, '127.0.0.1');
    await new Promise((resolve) => server.once('listening', resolve));
    try {
      const { port } = server.address() as AddressInfo;
      const token = deliverableToken(SECRET, 'chat-1');
      const status = await new Promise<number>((resolve, reject) => {
        http.get({ host: '127.0.0.1', port, path: `/api/deliverables/chat-1/${token}/../../secret.txt` }, (res) => {
          res.resume();
          resolve(res.statusCode ?? 0);
        }).on('error', reject);
      });
      expect(status).toBe(400);
    } finally {
      await new Promise((resolve) => server.close(resolve));
    }
  });

  test('a directory index cannot follow a symlink outside the deliverables folder', async () => {
    for (const dir of [folder, path.join(folder, 'site')]) {
      await fs.rm(path.join(dir, 'index.html'), { force: true });
      await fs.symlink(path.join(root, 'secret.txt'), path.join(dir, 'index.html'));
      const res = await request(buildApp(linker, false)).get(linker.href('chat-1', path.relative(folder, dir), true));
      expect(res.status).toBe(403);
      expect(res.text).not.toContain('not a deliverable');
    }
  });

  test.each(['.synagent', '.synagent/deliverables'])('refuses a symlinked deliverables root: %s', async (relative) => {
    const location = path.join(root, relative);
    await fs.rm(location, { recursive: true, force: true });
    await fs.symlink(sandbox, location);
    const res = await request(buildApp(linker, false)).get(linker.href('chat-1', '', true));
    expect(res.status).toBe(403);
    expect(await linker.link('chat-1', path.join(root, 'secret.txt'))).toBeNull();
  });

  test('serving and markdown rendering reject files over the 50 MB cap, including ranges', async () => {
    for (const name of ['large.pdf', 'large.md']) {
      const handle = await fs.open(path.join(folder, name), 'w');
      await handle.truncate(50 * 1024 * 1024 + 1);
      await handle.close();
      const res = await request(buildApp(linker, false)).get(linker.href('chat-1', name)).set('Range', 'bytes=0-3');
      expect(res.status).toBe(413);
      expect(res.body.size).toBe(50 * 1024 * 1024 + 1);
    }
  });

  test('an empty folder that does not exist yet lists as empty', async () => {
    await fs.rm(folder, { recursive: true, force: true });
    const res = await request(buildApp(linker, false)).get(linker.href('chat-1', '', true));
    expect(res.status).toBe(200);
    expect(res.text).toContain('Nothing here yet');
  });

  test('the listing and the link lookup need auth and give links', async () => {
    expect((await request(buildApp(linker, false)).get('/api/deliverables').query({ sessionId: 'chat-1' })).status).toBe(401);
    const list = await request(buildApp(linker)).get('/api/deliverables').query({ sessionId: 'chat-1' });
    expect(list.status).toBe(200);
    expect(list.body.entries.map((e: { path: string }) => e.path).sort()).toEqual(['notes.md', 'report.html', 'site/img/a.png', 'site/index.html']);
    const report = list.body.entries.find((e: { path: string }) => e.path === 'report.html');
    expect(report.url).toBe(`http://127.0.0.1:4040${report.href}`);
    expect(list.body.folderHref).toMatch(/\/chat-1\/[A-Za-z0-9_-]{32}\/$/);

    const link = await request(buildApp(linker)).get('/api/deliverables/link').query({ sessionId: 'chat-1', path: path.join(folder, 'notes.md') });
    expect(link.status).toBe(200);
    expect(link.body.href).toBe(linker.href('chat-1', 'notes.md'));
    const outside = await request(buildApp(linker)).get('/api/deliverables/link').query({ sessionId: 'chat-1', path: path.join(root, 'secret.txt') });
    expect(outside.status).toBe(404);
  });

  test('recent lists every working directory\'s folder, newest first, a page folder as one entry', async () => {
    const other = path.join(sandbox, 'other');
    await fs.mkdir(path.join(other, '.synagent', 'deliverables'), { recursive: true });
    await fs.writeFile(path.join(other, '.synagent', 'deliverables', 'plan.pdf'), '%PDF');
    const at = (day: string) => new Date(`2026-${day}T00:00:00Z`);
    for (const f of ['site/index.html', 'site/img/a.png']) await fs.utimes(path.join(folder, f), at('01-01'), at('01-01'));
    await fs.utimes(path.join(folder, 'report.html'), at('01-15'), at('01-15'));
    await fs.utimes(path.join(folder, 'notes.md'), at('02-01'), at('02-01'));
    const directories = async () => [
      { directory: other, projectId: 'p2', sessionId: 'chat-2', updatedAt: '2026-03-02' },
      { directory: root, projectId: 'p1', sessionId: 'chat-1', updatedAt: '2026-03-01' },
      // An older project's use of the same directory, and a directory that is gone.
      { directory: root, projectId: 'p3', sessionId: 'chat-3', updatedAt: '2026-02-01' },
      { directory: path.join(sandbox, 'gone'), projectId: 'p1', sessionId: 'chat-4', updatedAt: '2026-01-01' },
    ];
    const app = express();
    app.use((req, _res, next) => { (req as any).session = { apiKey: 'k' }; next(); });
    app.use('/api/deliverables', createDeliverablesRouter(linker, directories));

    const all = await request(app).get('/api/deliverables/recent');
    expect(all.status).toBe(200);
    expect(all.body.entries.map((e: { path: string; projectId: string }) => [e.path, e.projectId])).toEqual([
      ['plan.pdf', 'p2'], ['notes.md', 'p1'], ['report.html', 'p1'], ['site', 'p1'],
    ]);
    expect(all.body.folders.map((f: { projectId: string; count: number }) => [f.projectId, f.count])).toEqual([['p2', 1], ['p1', 3]]);
    const site = all.body.entries.find((e: { path: string }) => e.path === 'site');
    expect(site).toMatchObject({ isDir: true, size: 25, sessionId: 'chat-1', directory: root, href: linker.href('chat-1', 'site', true) });
    expect(site.url).toBe(`http://127.0.0.1:4040${site.href}`);

    // One project: the folders it used last, newest first, cut at the limit.
    const p1 = await request(app).get('/api/deliverables/recent').query({ projectId: 'p1', limit: 2 });
    expect(p1.body.entries.map((e: { path: string }) => e.path)).toEqual(['notes.md', 'report.html']);
    expect(p1.body).toMatchObject({ truncated: true, total: 3 });
    // A project that used the directory before another did does not list it too.
    expect((await request(app).get('/api/deliverables/recent').query({ projectId: 'p3' })).body.entries).toEqual([]);

    expect((await request(buildApp(linker)).get('/api/deliverables/recent')).status).toBe(501);
    expect((await request(buildApp(linker, false)).get('/api/deliverables/recent')).status).toBe(401);
  });

  test('recent lists up to 1,000 entries when asked, so a client can sort and filter all of them', async () => {
    await Promise.all(Array.from({ length: 250 }, (_, i) => fs.writeFile(path.join(folder, `run-${i}.md`), 'x')));
    const directories = async () => [{ directory: root, projectId: 'p1', sessionId: 'chat-1', updatedAt: '2026-03-01' }];
    const app = express();
    app.use((req, _res, next) => { (req as any).session = { apiKey: 'k' }; next(); });
    app.use('/api/deliverables', createDeliverablesRouter(linker, directories));

    // 250 files, report.html, notes.md and the site folder.
    const wide = await request(app).get('/api/deliverables/recent').query({ limit: 1000 });
    expect(wide.body.entries).toHaveLength(253);
    expect(wide.body.truncated).toBeUndefined();
    const capped = await request(app).get('/api/deliverables/recent').query({ limit: 5000 });
    expect(capped.body.entries).toHaveLength(253);
    const narrow = await request(app).get('/api/deliverables/recent').query({ limit: 20 });
    expect(narrow.body).toMatchObject({ truncated: true, total: 253 });
    expect(narrow.body.entries).toHaveLength(20);
  });

  test('the public base URL honours SYNDATIS_PUBLIC_URL', () => {
    expect(resolvePublicBaseUrl({ PORT: '5050' })).toBe('http://127.0.0.1:5050');
    expect(resolvePublicBaseUrl({ SYNDATIS_PUBLIC_URL: 'https://box.lan:8443/' })).toBe('https://box.lan:8443');
  });
});
