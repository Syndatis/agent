import * as fs from 'fs/promises';
import * as path from 'path';

import { Router, type Request, type Response } from 'express';

import type { DeliverableLinker } from '../services/DeliverableLinks.js';

import { requireAuth } from './auth.js';
import { isNotFound, isWithin, resolveExistingWithin } from './projectFilesRoutes.js';
import { directoryPage, sendGeneratedPage, sendRawFile } from './rawFile.js';

/**
 * Deliverables: files runs publish for the user. Mounted at /api/deliverables.
 *
 *   GET /?sessionId=             what a session's folder holds, with links (auth)
 *   GET /link?sessionId=&path=   the link of one file or folder in it (auth)
 *   GET /:session/:token/<path>  the file itself, or a folder's index.html or
 *                                listing (the token is the credential; see
 *                                DeliverableLinks.ts). `?scripts=1` lets an
 *                                HTML page run scripts, `?raw=1` shows
 *                                markdown as source, `?download=1` saves.
 */

/** Entries the listing reports at most. */
const LIST_LIMIT = 500;

interface ListedFile { path: string; size: number; modified: string }

async function walk(dir: string, base: string, out: ListedFile[]): Promise<void> {
  let entries;
  try {
    entries = await fs.readdir(dir, { withFileTypes: true });
  } catch {
    return;
  }
  entries.sort((a, b) => a.name.localeCompare(b.name));
  for (const e of entries) {
    if (out.length >= LIST_LIMIT) return;
    const full = path.join(dir, e.name);
    if (e.isDirectory()) await walk(full, base, out);
    else if (e.isFile()) {
      const stat = await fs.stat(full).catch(() => null);
      if (stat) out.push({ path: path.relative(base, full).split(path.sep).join('/'), size: stat.size, modified: stat.mtime.toISOString() });
    }
  }
}

function sessionIdOf(req: Request, res: Response): string | null {
  const sessionId = typeof req.query.sessionId === 'string' ? req.query.sessionId.trim() : '';
  if (!sessionId) res.status(400).json({ error: 'Query param `sessionId` is required.' });
  return sessionId || null;
}

export function createDeliverablesRouter(linker: DeliverableLinker): Router {
  const router = Router();

  router.get('/', requireAuth, async (req, res, next) => {
    try {
      const sessionId = sessionIdOf(req, res);
      if (!sessionId) return;
      const found = await linker.folderFor(sessionId);
      if (!found.ok) {
        res.status(found.status).json({ error: found.error });
        return;
      }
      const files: ListedFile[] = [];
      await walk(found.folder, found.folder, files);
      // Newest first: what was just published is what the user is after.
      files.sort((a, b) => b.modified.localeCompare(a.modified));
      const folderHref = linker.href(sessionId, '', true);
      res.status(200).json({
        folder: found.folder,
        folderHref,
        folderUrl: linker.url(folderHref),
        entries: files.map((f) => {
          const href = linker.href(sessionId, f.path);
          return { ...f, href, url: linker.url(href) };
        }),
        ...(files.length >= LIST_LIMIT ? { truncated: true } : {}),
      });
    } catch (err) {
      next(err);
    }
  });

  router.get('/link', requireAuth, async (req, res, next) => {
    try {
      const sessionId = sessionIdOf(req, res);
      if (!sessionId) return;
      const requested = typeof req.query.path === 'string' ? req.query.path.trim() : '';
      if (!requested) {
        res.status(400).json({ error: 'Query param `path` is required.' });
        return;
      }
      const found = await linker.locate(sessionId, requested);
      if (!found) {
        res.status(404).json({ error: 'Not a deliverable of this session.' });
        return;
      }
      const href = linker.href(found.sessionId, found.relative, found.isDir);
      res.status(200).json({ href, url: linker.url(href), sessionId: found.sessionId, path: found.relative });
    } catch (err) {
      next(err);
    }
  });

  router.get('/:sessionId/:token{/*rest}', async (req, res, next) => {
    try {
      const sessionId = String(req.params.sessionId);
      if (!linker.verify(sessionId, String(req.params.token))) {
        res.status(404).json({ error: 'No such deliverable.' });
        return;
      }
      const rest = (req.params as { rest?: string[] }).rest ?? [];
      if (rest.some((s) => s === '..' || s === '.' || s.includes('\0') || s.includes('/') || s.includes('\\'))) {
        res.status(400).json({ error: 'Bad path.' });
        return;
      }
      const found = await linker.folderFor(sessionId);
      if (!found.ok) {
        res.status(found.status === 409 ? 404 : found.status).json({ error: found.error });
        return;
      }
      if (!rest.length && !(await fs.stat(found.folder).catch(() => null))) {
        sendGeneratedPage(req, res, 'index.html', directoryPage('Deliverables', []));
        return;
      }
      const target = rest.length ? await resolveExistingWithin(found.folder, path.join(found.folder, ...rest)) : found.folder;
      if (!target || !isWithin(found.folder, target)) {
        res.status(403).json({ error: 'Path is outside the deliverables folder.' });
        return;
      }
      const stat = await fs.stat(target);
      if (stat.isDirectory()) {
        // Relative links on the page need the folder's URL to end in a slash.
        if (!req.path.endsWith('/')) {
          const query = req.originalUrl.includes('?') ? req.originalUrl.slice(req.originalUrl.indexOf('?')) : '';
          res.redirect(301, `${req.baseUrl}${req.path}/${query}`);
          return;
        }
        const index = await resolveExistingWithin(found.folder, path.join(target, 'index.html')).catch((err) => {
          if (isNotFound(err)) return undefined;
          throw err;
        });
        if (index === null) {
          res.status(403).json({ error: 'Index is outside the deliverables folder.' });
          return;
        }
        if (index && await fs.stat(index).then((s) => s.isFile(), () => false)) {
          await sendRawFile(req, res, index, { scripts: req.query.scripts === '1' });
          return;
        }
        const dirents = await fs.readdir(target, { withFileTypes: true });
        const entries = await Promise.all(dirents
          .filter((d) => d.isDirectory() || d.isFile())
          .map(async (d) => ({
            name: d.name,
            type: d.isDirectory() ? 'dir' as const : 'file' as const,
            size: d.isFile() ? (await fs.stat(path.join(target, d.name)).catch(() => null))?.size : undefined,
          })));
        entries.sort((a, b) => (a.type === b.type ? a.name.localeCompare(b.name) : a.type === 'dir' ? -1 : 1));
        const title = rest.length ? `Deliverables / ${rest.join('/')}` : 'Deliverables';
        sendGeneratedPage(req, res, 'index.html', directoryPage(title, entries));
        return;
      }
      if (!stat.isFile()) {
        res.status(400).json({ error: 'Path is not a regular file.' });
        return;
      }
      await sendRawFile(req, res, target, {
        scripts: req.query.scripts === '1',
        download: req.query.download === '1',
        renderMarkdown: req.query.raw !== '1',
      });
    } catch (err) {
      if (isNotFound(err)) res.status(404).json({ error: 'No such deliverable.' });
      else next(err);
    }
  });

  return router;
}
