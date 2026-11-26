import * as fs from 'fs/promises';
import * as http from 'http';
import type { AddressInfo } from 'net';
import * as os from 'os';
import * as path from 'path';

import { createArtifact, deleteArtifact, getArtifact, type ArtifactHandle } from '@syndatis-agent/core/services';
import express, { type RequestHandler } from 'express';
import request from 'supertest';

import { createArtifactsRouter } from '../../../src/routes/artifactsRoutes.js';
import { ArtifactLinker, artifactToken, verifyArtifactToken } from '../../../src/services/ArtifactLinks.js';

const SECRET = 'test-secret-for-artifact-links-0123456789';
const SCOPE = { projectId: 'engine', taskId: 'engine:combat' };

function buildApp(linker: ArtifactLinker, authed = true): express.Application {
  const app = express();
  if (authed) {
    const auth: RequestHandler = (req, _res, next) => {
      (req as any).session = { apiKey: 'k' };
      next();
    };
    app.use(auth);
  }
  app.use('/api/artifacts', createArtifactsRouter(linker));
  app.use((err: unknown, _req: express.Request, res: express.Response, _next: express.NextFunction) => {
    res.status(500).json({ error: err instanceof Error ? err.message : String(err) });
  });
  return app;
}

describe('artifact links and routes', () => {
  let sandbox: string;
  let previousRoot: string | undefined;
  let linker: ArtifactLinker;
  let dash: ArtifactHandle;

  const put = async (handle: ArtifactHandle, relative: string, content: string | Buffer) => {
    const target = path.join(handle.files, ...relative.split('/'));
    await fs.mkdir(path.dirname(target), { recursive: true });
    await fs.writeFile(target, content);
  };

  beforeEach(async () => {
    sandbox = await fs.realpath(await fs.mkdtemp(path.join(os.tmpdir(), 'artifacts-route-')));
    previousRoot = process.env.SYNDATIS_ARTIFACTS_DIR;
    process.env.SYNDATIS_ARTIFACTS_DIR = path.join(sandbox, 'artifacts');
    linker = new ArtifactLinker(SECRET, () => 'http://127.0.0.1:4040');
    dash = (await createArtifact({ name: 'Dash', scope: 'task', workspace: SCOPE })).handle;
    await put(dash, 'report.html', '<h1>Report</h1><script>alert(1)</script>');
    await put(dash, 'notes.md', '# Notes\n');
    await put(dash, 'data.json', '{"runs":[1,2]}');
    await put(dash, 'site/index.html', '<img src="img/a.png">');
    await put(dash, 'site/img/a.png', Buffer.from([0x89, 0x50, 0x4e, 0x47]));
    await put(dash, 'app.js', 'document.getElementById("app").textContent = "hi";');
    await fs.writeFile(path.join(sandbox, 'secret.txt'), 'not an artifact');
  });

  afterEach(async () => {
    if (previousRoot === undefined) delete process.env.SYNDATIS_ARTIFACTS_DIR;
    else process.env.SYNDATIS_ARTIFACTS_DIR = previousRoot;
    await fs.rm(sandbox, { recursive: true, force: true });
  });

  const base = () => `/api/artifacts/${encodeURIComponent(dash.meta.id)}/${artifactToken(SECRET, dash.meta)}/`;

  test('a link minted before the token code was shared still verifies', () => {
    // HMAC-SHA256 of "artifacts:<id>:<createdAt>" under SECRET, cut to 32 base64url characters.
    const meta = { id: 'global:legacy', createdAt: '2026-01-01T00:00:00.000Z' };
    const legacy = 'WOlDcmFur3I5rKddG-naA2GiFUmHSvO6';
    expect(artifactToken(SECRET, meta)).toBe(legacy);
    expect(verifyArtifactToken(SECRET, meta, legacy)).toBe(true);
    expect(verifyArtifactToken(SECRET, { ...meta, createdAt: '2026-01-02T00:00:00.000Z' }, legacy)).toBe(false);
  });

  test('a link names the artifact, its token and the path inside it', () => {
    expect(linker.href(dash.meta)).toBe(base());
    expect(linker.link(dash.meta, 'site/img/a.png')).toBe(`http://127.0.0.1:4040${base()}site/img/a.png`);
    expect(linker.href(dash.meta, 'site', { isDir: true })).toBe(`${base()}site/`);
    expect(linker.href(dash.meta, '', { query: { run: 'app.js' } })).toBe(`${base()}?run=app.js`);
  });

  test('a file opens without any credential, sandboxed, scripts off unless asked, readable by its own pages', async () => {
    const res = await request(buildApp(linker, false)).get(`${base()}report.html`);
    expect(res.status).toBe(200);
    expect(res.headers['content-type']).toBe('text/html; charset=utf-8');
    expect(res.headers['x-content-type-options']).toBe('nosniff');
    expect(res.headers['access-control-allow-origin']).toBe('*');
    const csp = res.headers['content-security-policy'];
    expect(csp).toMatch(/^sandbox allow-downloads;/);
    expect(csp).toContain("script-src 'none'");
    expect(csp).toMatch(new RegExp(`connect-src http://127\\.0\\.0\\.1:\\d+${base().replace(/[.*+?^${}()|[\]\\]/g, '\\$&')} http://localhost:\\*\\S+ http://127\\.0\\.0\\.1:\\*\\S+(;|$)`));
    expect(csp).not.toContain('allow-same-origin');
    const interactive = await request(buildApp(linker, false)).get(`${base()}report.html?scripts=1`);
    expect(interactive.headers['content-security-policy']).toMatch(/^sandbox allow-scripts allow-downloads;/);
  });

  describe('connect-src names the address the browser used', () => {
    const LOOPBACK = () => ` http://localhost:*${base()} http://127.0.0.1:*${base()}`;
    const connectSrc = (csp: string) => /(?:^|; )connect-src ([^;]*)/.exec(csp)?.[1];
    const get = (headers: Record<string, string>) => {
      let req = request(buildApp(linker, false)).get(`${base()}report.html`);
      for (const [name, value] of Object.entries(headers)) req = req.set(name, value);
      return req;
    };

    test('no forwarded headers: the Host origin, plus the loopback wildcards', async () => {
      const res = await get({ Host: 'box.lan:4040' });
      expect(connectSrc(res.headers['content-security-policy'])).toBe(`http://box.lan:4040${base()}${LOOPBACK()}`);
    });

    test('x-forwarded-host and x-forwarded-proto: that origin replaces the Host one', async () => {
      const res = await get({ Host: 'localhost:4040', 'X-Forwarded-Host': '203.0.113.10:3333', 'X-Forwarded-Proto': 'http' });
      expect(connectSrc(res.headers['content-security-policy'])).toBe(`http://203.0.113.10:3333${base()}${LOOPBACK()}`);
      const chained = await get({
        Host: 'localhost:4040',
        'X-Forwarded-Host': 'agent.example.com, inner:3333',
        'X-Forwarded-Proto': 'https, http',
      });
      expect(connectSrc(chained.headers['content-security-policy'])).toBe(`https://agent.example.com${base()}${LOOPBACK()}`);
    });

    test.each([
      ['a directive after a semicolon', 'evil.example.com; script-src *', 'http'],
      ['a space and a second source', 'evil.example.com https://evil.example.com', 'http'],
      ['quotes', "'unsafe-inline'", 'http'],
      ['a wildcard', '*', 'http'],
      ['a path', 'evil.example.com/x', 'http'],
      ['an over-long port', 'evil.example.com:123456', 'http'],
      ['a protocol that is not http(s)', 'evil.example.com', 'javascript'],
      ['a protocol carrying a directive', 'evil.example.com', 'http; script-src *'],
      ['no protocol at all', 'evil.example.com', ''],
    ])('a forwarded pair with %s is ignored and Host is used', async (_what, host, proto) => {
      const headers: Record<string, string> = { Host: 'box.lan:4040', 'X-Forwarded-Host': host };
      if (proto) headers['X-Forwarded-Proto'] = proto;
      const csp = (await get(headers)).headers['content-security-policy'];
      expect(connectSrc(csp)).toBe(`http://box.lan:4040${base()}${LOOPBACK()}`);
      expect(csp).not.toContain('evil');
      expect(csp).not.toContain("'unsafe-inline' ");
      expect(csp).toContain("script-src 'none'");
      expect(csp.match(/script-src/g)).toHaveLength(1);
    });

    test('a hostile Host is not interpolated either: only the loopback wildcards remain', async () => {
      const csp = (await get({ Host: 'evil.example.com; script-src *' })).headers['content-security-policy'];
      expect(connectSrc(csp)).toBe(LOOPBACK().trim());
      expect(csp).not.toContain('evil');
    });
  });

  test('an artifact created with scripts on runs its pages\' scripts by default', async () => {
    const live = (await createArtifact({ name: 'Live', scope: 'global', scripts: true })).handle;
    await put(live, 'index.html', '<script>1</script>');
    const res = await request(buildApp(linker, false)).get(linker.href(live.meta));
    expect(res.status).toBe(200);
    expect(res.headers['content-security-policy']).toMatch(/^sandbox allow-scripts allow-downloads;/);
  });

  test('markdown opens rendered; raw=1 gives the source; download=1 saves', async () => {
    const page = await request(buildApp(linker, false)).get(`${base()}notes.md`);
    expect(page.text).toContain('<h1>Notes</h1>');
    expect((await request(buildApp(linker, false)).get(`${base()}notes.md?raw=1`)).headers['content-type']).toBe('text/markdown; charset=utf-8');
    expect((await request(buildApp(linker, false)).get(`${base()}notes.md?download=1`)).headers['content-disposition']).toMatch(/^attachment;/);
  });

  test('the root lists the files until there is an index.html, and redirects to a trailing slash first', async () => {
    const bare = base().slice(0, -1);
    const redirect = await request(buildApp(linker, false)).get(bare);
    expect(redirect.status).toBe(301);
    expect(redirect.headers.location).toBe(base());
    const listing = await request(buildApp(linker, false)).get(base());
    expect(listing.status).toBe(200);
    expect(listing.text).toContain('<h1>Dash</h1>');
    expect(listing.text).toContain('href="report.html"');
    expect(listing.text).toContain('href="site/"');
    await put(dash, 'index.html', '<h1>Home</h1>');
    expect((await request(buildApp(linker, false)).get(base())).text).toBe('<h1>Home</h1>');
  });

  test('a page entry opens at its own URL; a script entry runs in a generated page', async () => {
    const { handle } = await createArtifact({ name: 'Dash', scope: 'task', workspace: SCOPE, entry: 'site/index.html' });
    const page = await request(buildApp(linker, false)).get(`${base()}?scripts=1`);
    expect(page.status).toBe(302);
    expect(page.headers.location).toBe(`${base()}site/index.html?scripts=1`);
    await createArtifact({ name: 'Dash', scope: 'task', workspace: SCOPE, entry: 'app.js' });
    const script = await request(buildApp(linker, false)).get(linker.href(handle.meta));
    expect(script.status).toBe(200);
    expect(script.headers['content-type']).toBe('text/html; charset=utf-8');
    expect(script.text).toContain('<div id="app"></div>');
    expect(script.text).toContain('<script src="app.js"></script>');
    expect(script.text).toContain('"id":"task:engine:combat:dash"');
    expect(script.headers['content-security-policy']).toMatch(/^sandbox allow-scripts allow-downloads;/);
    expect(script.headers['content-security-policy']).toContain(`connect-src http://127.0.0.1:`);
    // The script itself, and the data it fetches, come from the same artifact.
    const js = await request(buildApp(linker, false)).get(`${base()}app.js`);
    expect(js.headers['content-type']).toBe('text/javascript; charset=utf-8');
    expect((await request(buildApp(linker, false)).get(`${base()}data.json`)).body).toEqual({ runs: [1, 2] });
  });

  test('run= runs any script of the artifact, as a module when it is .mjs; nothing else', async () => {
    await put(dash, 'views/chart.mjs', 'export {}');
    const res = await request(buildApp(linker, false)).get(`${base()}?run=views/chart.mjs`);
    expect(res.status).toBe(200);
    expect(res.text).toContain('<script src="views/chart.mjs" type="module"></script>');
    expect((await request(buildApp(linker, false)).get(`${base()}?run=report.html`)).status).toBe(400);
    expect((await request(buildApp(linker, false)).get(`${base()}?run=missing.js`)).status).toBe(404);
    expect((await request(buildApp(linker, false)).get(`${base()}?run=../secret.js`)).status).toBe(400);
    // A name cannot break out of the generated page.
    await put(dash, '"><script>x<.js', '1');
    const odd = await request(buildApp(linker, false)).get(`${base()}?run=${encodeURIComponent('"><script>x<.js')}`);
    expect(odd.text).toContain('src="%22%3E%3Cscript%3Ex%3C.js"');
  });

  test('a folder serves its index.html after a trailing-slash redirect, and its assets', async () => {
    const href = `${base()}site`;
    expect((await request(buildApp(linker, false)).get(href)).status).toBe(301);
    expect((await request(buildApp(linker, false)).get(`${href}/`)).text).toContain('img/a.png');
    const asset = await request(buildApp(linker, false)).get(`${href}/img/a.png`);
    expect(asset.status).toBe(200);
    expect(asset.headers['content-type']).toBe('image/png');
  });

  test('a wrong token, an unknown artifact, a climb out, or a symlink escape is refused', async () => {
    const app = buildApp(linker, false);
    const id = encodeURIComponent(dash.meta.id);
    expect((await request(app).get(`/api/artifacts/${id}/${'x'.repeat(32)}/report.html`)).status).toBe(404);
    expect((await request(app).get(`/api/artifacts/global%3Anope/${'x'.repeat(32)}/`)).status).toBe(404);
    expect((await request(app).get(`/api/artifacts/..%2F..%2Fetc/${'x'.repeat(32)}/`)).status).toBe(404);
    expect((await request(app).get(`${base()}..%2F..%2Fsecret.txt`)).status).toBe(400);
    const dots = await request(app).get(`${base()}%2e%2e/%2e%2e/secret.txt`);
    expect([400, 404]).toContain(dots.status);
    expect(dots.text).not.toContain('not an artifact');
    await fs.symlink(path.join(sandbox, 'secret.txt'), path.join(dash.files, 'escape.txt'));
    expect((await request(app).get(`${base()}escape.txt`)).status).toBe(403);
    expect((await request(app).get(`${base()}missing.pdf`)).status).toBe(404);
  });

  test('a literal .. segment sent as is is refused', async () => {
    const server = buildApp(linker, false).listen(0, '127.0.0.1');
    await new Promise((resolve) => server.once('listening', resolve));
    try {
      const { port } = server.address() as AddressInfo;
      const status = await new Promise<number>((resolve, reject) => {
        http.get({ host: '127.0.0.1', port, path: `${base()}../../secret.txt` }, (res) => {
          res.resume();
          resolve(res.statusCode ?? 0);
        }).on('error', reject);
      });
      expect(status).toBe(400);
    } finally {
      await new Promise((resolve) => server.close(resolve));
    }
  });

  test('an artifact deleted and created again does not answer its old links', async () => {
    const old = base();
    expect(await deleteArtifact(dash.meta.id)).toBe(true);
    await new Promise((r) => setTimeout(r, 5));
    const again = (await createArtifact({ name: 'Dash', scope: 'task', workspace: SCOPE })).handle;
    expect((await request(buildApp(linker, false)).get(old)).status).toBe(404);
    expect((await request(buildApp(linker, false)).get(linker.href(again.meta))).status).toBe(200);
  });

  test('listing, one artifact\'s files and deletion need auth', async () => {
    await createArtifact({ name: 'Project status', scope: 'project', workspace: SCOPE });
    await createArtifact({ name: 'Shared', scope: 'global' });
    await createArtifact({ name: 'Elsewhere', scope: 'project', workspace: { projectId: 'other', taskId: 'other:default' } });
    const anonymous = buildApp(linker, false);
    expect((await request(anonymous).get('/api/artifacts')).status).toBe(401);
    expect((await request(anonymous).get('/api/artifacts/files').query({ id: dash.meta.id })).status).toBe(401);
    expect((await request(anonymous).delete('/api/artifacts').query({ id: dash.meta.id })).status).toBe(401);

    const app = buildApp(linker);
    const all = await request(app).get('/api/artifacts');
    expect(all.status).toBe(200);
    expect(all.body.artifacts.map((a: { id: string }) => a.id).sort()).toEqual(
      ['global:shared', 'project:engine:project-status', 'project:other:elsewhere', 'task:engine:combat:dash'],
    );
    const engine = await request(app).get('/api/artifacts').query({ projectId: 'engine' });
    expect(engine.body.artifacts.map((a: { id: string }) => a.id).sort()).toEqual(['project:engine:project-status', 'task:engine:combat:dash']);
    const task = await request(app).get('/api/artifacts').query({ taskId: 'engine:combat' });
    const row = task.body.artifacts[0];
    expect(row).toMatchObject({ id: dash.meta.id, name: 'Dash', scope: 'task', fileCount: 6, href: base(), url: `http://127.0.0.1:4040${base()}` });
    expect(row.size).toBeGreaterThan(0);
    expect((await request(app).get('/api/artifacts').query({ scope: 'global' })).body.artifacts.map((a: { id: string }) => a.id)).toEqual(['global:shared']);
    expect((await request(app).get('/api/artifacts').query({ scope: 'bogus' })).status).toBe(400);
    const limited = await request(app).get('/api/artifacts').query({ limit: 1 });
    expect(limited.body).toMatchObject({ truncated: true, total: 4 });

    const files = await request(app).get('/api/artifacts/files').query({ id: dash.meta.id });
    expect(files.status).toBe(200);
    expect(files.body.files.map((f: { path: string }) => f.path)).toEqual(['app.js', 'data.json', 'notes.md', 'report.html', 'site/img/a.png', 'site/index.html']);
    expect(files.body.files[0].href).toBe(`${base()}app.js`);
    expect((await request(app).get('/api/artifacts/files').query({ id: 'global:nope' })).status).toBe(404);

    expect((await request(app).delete('/api/artifacts').query({ id: dash.meta.id })).body).toEqual({ deleted: dash.meta.id });
    expect(await getArtifact(dash.meta.id)).toBeNull();
    expect((await request(app).delete('/api/artifacts').query({ id: dash.meta.id })).status).toBe(404);
  });
});
