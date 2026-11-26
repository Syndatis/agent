import * as fs from 'fs/promises';
import * as path from 'path';

import {
  ARTIFACT_SCOPES,
  deleteArtifact,
  getArtifact,
  listArtifactFiles,
  listArtifacts,
  normalizeArtifactPath,
  summarizeArtifact,
  type ArtifactMeta,
  type ArtifactScope,
} from '@syndatis-agent/core/services';
import { Router, type Request } from 'express';

import type { ArtifactLinker } from '../services/ArtifactLinks.js';

import { requireAuth } from './auth.js';
import {
  CSP_HOST,
  escapeHtml,
  hasBadSegment,
  htmlPage,
  isNotFound,
  redirectWithSlash,
  resolveExistingWithin,
  sendGeneratedPage,
  serveConfinedPath,
} from './rawFile.js';

function firstHeaderValue(value: string | string[] | undefined): string {
  const raw = Array.isArray(value) ? value[0] : value;
  return (raw ?? '').split(',')[0].trim();
}

/** The origin a proxy says the browser used (X-Forwarded-Proto/-Host), or undefined unless both are well-formed. */
export function forwardedOrigin(req: Request): string | undefined {
  const host = firstHeaderValue(req.headers['x-forwarded-host']);
  const proto = firstHeaderValue(req.headers['x-forwarded-proto']);
  if ((proto !== 'http' && proto !== 'https') || !CSP_HOST.test(host)) return undefined;
  return `${proto}://${host}`;
}

/** The origin the Host header names, or undefined when it is missing or not a plain host. */
function hostOrigin(req: Request): string | undefined {
  const host = firstHeaderValue(req.headers.host);
  return CSP_HOST.test(host) ? `${req.protocol}://${host}` : undefined;
}

/**
 * Artifacts: folders runs keep up to date for the user (core
 * `services/artifacts.ts`). Mounted at /api/artifacts.
 *
 *   GET    /?scope=&projectId=&taskId=&limit=   artifacts on file, most recently
 *                                               updated first, with links (auth)
 *   GET    /files?id=                           one artifact and its files (auth)
 *   DELETE /?id=                                delete an artifact (auth)
 *   GET    /:artifact/:token/<path>             the artifact itself (the token is
 *                                               the credential; see ArtifactLinks.ts)
 *
 * The artifact's root shows its `entry` (a page, or a `.js`/`.mjs` script run
 * in a generated page), else its index.html, else a listing; `?run=<script>`
 * runs any script of it. Files go out as deliverables do (rawFile.ts): every
 * rendered type but PDF under a CSP sandbox, `nosniff`, `?scripts=1`,
 * `?raw=1`, `?download=1`. Two differences, so a script can read the data
 * files beside it: `connect-src` admits the artifact's own base URL (and
 * nothing else: not the API, not another artifact), and its files answer
 * `Access-Control-Allow-Origin: *`, since a sandboxed page's origin is opaque.
 * That reads nothing the link did not already open. No artifact code ever
 * runs on the server: a script runs in the reader's browser, sandboxed.
 */

/** Artifacts the listing returns at most. */
const LIST_LIMIT = 200;
const SCRIPT_EXTENSIONS = new Set(['.js', '.mjs']);

function isScript(file: string): boolean {
  return SCRIPT_EXTENSIONS.has(path.extname(file).toLowerCase());
}

function queryString(req: Request, name: string): string | undefined {
  const value = req.query[name];
  return typeof value === 'string' && value.trim() ? value.trim() : undefined;
}

function encodePath(relative: string): string {
  return relative.split('/').map(encodeURIComponent).join('/');
}

/** A page that runs one script of the artifact; its relative URLs resolve inside the artifact. */
export function scriptPage(meta: ArtifactMeta, script: string): string {
  const info = JSON.stringify({ id: meta.id, name: meta.name, description: meta.description ?? null, updatedAt: meta.updatedAt, script })
    .replace(/</g, '\\u003c');
  const type = path.extname(script).toLowerCase() === '.mjs' ? ' type="module"' : '';
  return htmlPage(meta.name, `<div id="app"></div><script>window.ARTIFACT = ${info};</script><script src="${escapeHtml(encodePath(script))}"${type}></script>`);
}

export function createArtifactsRouter(linker: ArtifactLinker): Router {
  const router = Router();

  router.get('/', requireAuth, async (req, res) => {
    const scope = queryString(req, 'scope');
    if (scope && !ARTIFACT_SCOPES.includes(scope as ArtifactScope)) {
      res.status(400).json({ error: '`scope` is task, project or global.' });
      return;
    }
    const requested = Number(req.query.limit);
    const limit = Number.isInteger(requested) && requested > 0 ? Math.min(requested, LIST_LIMIT) : 50;
    const handles = await listArtifacts({
      scope: scope as ArtifactScope | undefined,
      projectId: queryString(req, 'projectId'),
      taskId: queryString(req, 'taskId'),
    });
    const artifacts = await Promise.all(handles.slice(0, limit).map(async (h) => {
      const href = linker.href(h.meta);
      return { ...h.meta, ...(await summarizeArtifact(h)), path: h.files, href, url: linker.url(href) };
    }));
    res.status(200).json({
      artifacts,
      ...(handles.length > limit ? { truncated: true, total: handles.length } : {}),
    });
  });

  router.get('/files', requireAuth, async (req, res) => {
    const id = queryString(req, 'id');
    if (!id) {
      res.status(400).json({ error: 'Query param `id` is required.' });
      return;
    }
    const handle = await getArtifact(id);
    if (!handle) {
      res.status(404).json({ error: `No artifact '${id}'.` });
      return;
    }
    const { files, truncated } = await listArtifactFiles(handle);
    const href = linker.href(handle.meta);
    res.status(200).json({
      ...handle.meta,
      path: handle.files,
      href,
      url: linker.url(href),
      files: files.map((f) => {
        const fileHref = linker.href(handle.meta, f.path);
        return { ...f, href: fileHref, url: linker.url(fileHref) };
      }),
      ...(truncated ? { truncated: true } : {}),
    });
  });

  router.delete('/', requireAuth, async (req, res) => {
    const id = queryString(req, 'id');
    if (!id) {
      res.status(400).json({ error: 'Query param `id` is required.' });
      return;
    }
    if (!(await deleteArtifact(id))) {
      res.status(404).json({ error: `No artifact '${id}'.` });
      return;
    }
    res.status(200).json({ deleted: id });
  });

  router.get('/:artifactId/:token{/*rest}', async (req, res, next) => {
    try {
      const handle = await getArtifact(String(req.params.artifactId)).catch(() => null);
      if (!handle || !linker.verify(handle.meta, String(req.params.token))) {
        res.status(404).json({ error: 'No such artifact.' });
        return;
      }
      const rest = (req.params as { rest?: string[] }).rest ?? [];
      if (hasBadSegment(rest)) {
        res.status(400).json({ error: 'Bad path.' });
        return;
      }
      const { meta, files } = handle;
      res.setHeader('Access-Control-Allow-Origin', '*');
      // Behind a proxy Host is the backend's, not the address the browser used
      // (Vite :3333 → :4040 with changeOrigin), so the page's fetch of its own
      // files was refused. The address the proxy forwards (xfwd) is admitted
      // when it is a plain host, else Host; and the artifact's own path on any
      // loopback port either way, for a proxy that forwards nothing.
      const base = linker.baseHref(meta);
      const origin = forwardedOrigin(req) ?? hostOrigin(req);
      const connectSrc = [origin, 'http://localhost:*', 'http://127.0.0.1:*']
        .filter((o): o is string => !!o)
        .map((o) => `${o}${base}`)
        .join(' ');
      const serve = { scripts: meta.scripts === true || req.query.scripts === '1', connectSrc };

      if (!rest.length) {
        if (!req.path.endsWith('/')) {
          redirectWithSlash(req, res);
          return;
        }
        const run = queryString(req, 'run');
        const entry = run ?? meta.entry;
        if (entry) {
          const relative = normalizeArtifactPath(entry);
          if (typeof relative !== 'string') {
            res.status(400).json({ error: relative.error });
            return;
          }
          if (run && !isScript(relative)) {
            res.status(400).json({ error: '`run` is a .js or .mjs file.' });
            return;
          }
          const found = await resolveExistingWithin(files, path.join(files, ...relative.split('/'))).catch((err) => {
            if (isNotFound(err)) return undefined;
            throw err;
          });
          if (found === null) {
            res.status(403).json({ error: 'Path is outside the artifact.' });
            return;
          }
          const exists = found !== undefined && await fs.stat(found).then((s) => s.isFile(), () => false);
          if (run && !exists) {
            res.status(404).json({ error: `No script '${relative}' in this artifact.` });
            return;
          }
          if (exists && isScript(relative)) {
            sendGeneratedPage(req, res, 'index.html', scriptPage(meta, relative), { scripts: true, connectSrc });
            return;
          }
          // A page entry deeper than the root opens at its own URL, so its relative links resolve.
          if (exists && relative !== 'index.html') {
            const query = req.originalUrl.includes('?') ? req.originalUrl.slice(req.originalUrl.indexOf('?')) : '';
            res.redirect(302, `${req.baseUrl}${req.path}${encodePath(relative)}${query}`);
            return;
          }
        }
      }

      await serveConfinedPath(req, res, files, rest, {
        what: 'the artifact',
        title: meta.name,
        serve,
        hide: (name) => name.startsWith('.artifact-'),
      });
    } catch (err) {
      if (isNotFound(err)) res.status(404).json({ error: 'No such file in this artifact.' });
      else next(err);
    }
  });

  return router;
}
