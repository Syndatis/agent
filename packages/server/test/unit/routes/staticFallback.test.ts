/**
 * Coverage for the SPA static fallback wired in `server/staticBundle.ts`.
 *
 * Asserts three rules the webapp relies on:
 *   1. `/` serves index.html from the bundle dir.
 *   2. A deep path like `/some/nested/route` also serves index.html (so
 *      React Router / client-side routing survives hard refresh).
 *   3. `/api/*` is NEVER intercepted: whatever the API router (or lack
 *      thereof) says stands.
 */
import * as fs from 'fs';
import * as os from 'os';
import * as path from 'path';

import express from 'express';
import request from 'supertest';
import { afterAll, beforeAll, describe, expect, test } from 'vitest';

import { mountStaticBundle } from '../../../src/server/staticBundle.js';

const INDEX_HTML = '<!doctype html><html><body data-test="spa-root"></body></html>';

describe('staticBundle fallback', () => {
  let bundleDir: string;

  beforeAll(() => {
    bundleDir = fs.mkdtempSync(path.join(os.tmpdir(), 'synagent-web-bundle-'));
    fs.writeFileSync(path.join(bundleDir, 'index.html'), INDEX_HTML, 'utf-8');
    // A sibling asset to prove express.static still serves non-index
    // files directly (no fallback involved).
    fs.mkdirSync(path.join(bundleDir, 'assets'));
    fs.writeFileSync(path.join(bundleDir, 'assets', 'app.js'), '/* bundled js */', 'utf-8');
  });

  afterAll(() => {
    fs.rmSync(bundleDir, { recursive: true, force: true });
  });

  function buildApp(): express.Application {
    const app = express();
    // A placeholder API router: GET /api/agents returns 200, everything
    // else under /api/* is handled by the router's own 404s (stock
    // express behaviour). We only need something to prove the static
    // fallback doesn't eat /api paths.
    const apiRouter = express.Router();
    apiRouter.get('/agents', (_req, res) => {
      res.status(200).json({ agents: [] });
    });
    app.use('/api', apiRouter);

    mountStaticBundle(app, { bundleDir, log: () => {} });
    return app;
  }

  test('GET / serves index.html', async () => {
    const res = await request(buildApp()).get('/');
    expect(res.status).toBe(200);
    expect(res.text).toContain('data-test="spa-root"');
  });

  test('GET /non-api/route serves index.html (SPA fallback)', async () => {
    const res = await request(buildApp()).get('/some/nested/route');
    expect(res.status).toBe(200);
    expect(res.text).toContain('data-test="spa-root"');
  });

  test('static asset requests still work', async () => {
    const res = await request(buildApp()).get('/assets/app.js');
    expect(res.status).toBe(200);
    expect(res.text).toContain('bundled js');
  });

  test('GET /api/agents is not intercepted by the SPA fallback', async () => {
    const res = await request(buildApp()).get('/api/agents');
    expect(res.status).toBe(200);
    // Importantly NOT the index.html payload.
    expect(res.text).not.toContain('data-test="spa-root"');
    expect(res.body).toEqual({ agents: [] });
  });

  test('GET /api/missing gets a normal 404, not index.html', async () => {
    const res = await request(buildApp()).get('/api/missing');
    expect(res.status).toBe(404);
    expect(res.text).not.toContain('data-test="spa-root"');
  });

  test('a bundle inside a dot directory still serves index.html', async () => {
    const parent = fs.mkdtempSync(path.join(os.tmpdir(), 'synagent-web-dot-'));
    const dotted = path.join(parent, '.local', 'bundle');
    try {
      fs.mkdirSync(dotted, { recursive: true });
      fs.writeFileSync(path.join(dotted, 'index.html'), INDEX_HTML, 'utf-8');
      const app = express();
      mountStaticBundle(app, { bundleDir: dotted, log: () => {} });
      for (const route of ['/', '/some/nested/route']) {
        const res = await request(app).get(route);
        expect(res.status).toBe(200);
        expect(res.text).toContain('data-test="spa-root"');
      }
    } finally {
      fs.rmSync(parent, { recursive: true, force: true });
    }
  });

  test('no bundle present → middleware does not install', async () => {
    const emptyDir = fs.mkdtempSync(path.join(os.tmpdir(), 'synagent-web-empty-'));
    try {
      const app = express();
      const result = mountStaticBundle(app, { bundleDir: emptyDir, log: () => {} });
      expect(result).toBeNull();
      const res = await request(app).get('/');
      // With nothing mounted, Express falls through to its default 404.
      expect(res.status).toBe(404);
    } finally {
      fs.rmSync(emptyDir, { recursive: true, force: true });
    }
  });

  test('default bundle dir resolves to <server-package>/public', async () => {
    // No bundleDir / WEB_BUNDLE_DIR override — exercises the walk-up
    // logic that finds the @syndatis-agent/server package.json. We
    // don't assert the file is present (install may skip `build:web`),
    // we just assert the resolved path points at the right directory.
    // The public check happens inside mountStaticBundle itself.
    const app = express();
    const priorEnv = process.env.WEB_BUNDLE_DIR;
    delete process.env.WEB_BUNDLE_DIR;
    try {
      // Capture the resolved dir by spying on log messages.
      const logs: string[] = [];
      const result = mountStaticBundle(app, { log: (m) => logs.push(m) });
      // Either: bundle is present (result === dir) or absent (null),
      // but either way the path should END WITH packages/server/public.
      const reported = (result ?? logs.join('\n')).toString();
      expect(reported).toMatch(/packages\/server\/public/);
    } finally {
      if (priorEnv !== undefined) process.env.WEB_BUNDLE_DIR = priorEnv;
    }
  });
});
