import * as fs from 'fs/promises';
import * as path from 'path';

import { resolveDeliverablesDir } from '@syndatis-agent/core/services';
import { Router, type Request, type Response } from 'express';

import type { WorkingDirectory } from '../services/ChatHistoryStore.js';
import type { DeliverableLinker } from '../services/DeliverableLinks.js';

import { requireAuth } from './auth.js';
import { isNotFound, isWithin, resolveExistingWithin } from './projectFilesRoutes.js';
import { directoryPage, sendGeneratedPage, sendRawFile } from './rawFile.js';

/**
 * Deliverables: files runs publish for the user. Mounted at /api/deliverables.
 *
 *   GET /?sessionId=             what a session's folder holds, with links (auth)
 *   GET /link?sessionId=&path=   the link of one file or folder in it (auth)
 *   GET /recent?projectId=&limit= what the folders of every working directory
 *                                chats ran in hold, newest first; a folder is
 *                                filed under the project that used it last
 *                                (auth)
 *   GET /:session/:token/<path>  the file itself, or a folder's index.html or
 *                                listing (the token is the credential; see
 *                                DeliverableLinks.ts). An HTML page runs
 *                                its scripts (sandboxed) unless `?scripts=0`,
 *                                `?raw=1` shows markdown as source,
 *                                `?download=1` saves.
 */

/**
 * Deliverable pages run their scripts unless the link says `?scripts=0`. The
 * CSP sandbox keeps them in an opaque origin either way, and a default (not a
 * query flag) survives the page's own relative links.
 */
function scriptsWanted(req: Request): boolean {
  return req.query.scripts !== '0';
}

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

/**
 * Entries /recent returns at most. The clients sort and filter what they get
 * (by name, date, size), so a sort or filter has to cover every deliverable
 * there is, not just the newest few hundred. Every folder is walked whatever
 * the limit; only the answer grows.
 */
const RECENT_LIMIT = 1000;

interface FolderItem { path: string; isDir: boolean; size: number; modified: string }

/**
 * A deliverables folder's top level, newest first: a file as itself, a folder
 * (an HTML page with its assets) as one item with its total size and newest
 * change.
 */
async function topLevel(folder: string): Promise<FolderItem[]> {
  let entries;
  try {
    entries = await fs.readdir(folder, { withFileTypes: true });
  } catch {
    return [];
  }
  const items: FolderItem[] = [];
  for (const e of entries) {
    const full = path.join(folder, e.name);
    if (e.isFile()) {
      const stat = await fs.stat(full).catch(() => null);
      if (stat) items.push({ path: e.name, isDir: false, size: stat.size, modified: stat.mtime.toISOString() });
    } else if (e.isDirectory()) {
      const files: ListedFile[] = [];
      await walk(full, full, files);
      if (!files.length) continue;
      items.push({
        path: e.name,
        isDir: true,
        size: files.reduce((sum, f) => sum + f.size, 0),
        modified: files.reduce((newest, f) => (f.modified > newest ? f.modified : newest), files[0].modified),
      });
    }
  }
  return items.sort((a, b) => b.modified.localeCompare(a.modified));
}

interface RecentFolder { directory: string; projectId: string; sessionId: string; count: number; folderHref: string; folderUrl: string }
interface RecentDeliverable extends FolderItem { href: string; url: string; sessionId: string; directory: string; projectId: string }

/** Where chats ran, per project, with the session that used each directory last; newest first. */
export type WorkingDirectorySource = () => Promise<WorkingDirectory[]>;

function sessionIdOf(req: Request, res: Response): string | null {
  const sessionId = typeof req.query.sessionId === 'string' ? req.query.sessionId.trim() : '';
  if (!sessionId) res.status(400).json({ error: 'Query param `sessionId` is required.' });
  return sessionId || null;
}

export function createDeliverablesRouter(linker: DeliverableLinker, directories?: WorkingDirectorySource): Router {
  const router = Router();

  router.get('/recent', requireAuth, async (req, res, next) => {
    try {
      if (!directories) {
        res.status(501).json({ error: 'Working directories are not available on this server.' });
        return;
      }
      const projectId = typeof req.query.projectId === 'string' && req.query.projectId.trim() ? req.query.projectId.trim() : undefined;
      const requested = Number(req.query.limit);
      const limit = Number.isInteger(requested) && requested > 0 ? Math.min(requested, RECENT_LIMIT) : 50;
      const seen = new Set<string>();
      const folders: RecentFolder[] = [];
      const entries: RecentDeliverable[] = [];
      // A folder belongs to a directory, and chats of several projects may
      // have run in one (a checkout, or the server's own before chats got a
      // directory of their own). It is filed under the project whose chat
      // used it last, so it shows in one project, not every one that ever
      // touched it: the list is newest first and the first sighting wins.
      for (const dir of await directories()) {
        const folder = await resolveDeliverablesDir(dir.directory).catch(() => null);
        if (!folder || seen.has(folder)) continue;
        seen.add(folder);
        if (projectId && dir.projectId !== projectId) continue;
        const items = await topLevel(folder);
        if (!items.length) continue;
        const folderHref = linker.href(dir.sessionId, '', true);
        folders.push({ directory: dir.directory, projectId: dir.projectId, sessionId: dir.sessionId, count: items.length, folderHref, folderUrl: linker.url(folderHref) });
        for (const item of items) {
          const href = linker.href(dir.sessionId, item.path, item.isDir);
          entries.push({ ...item, href, url: linker.url(href), sessionId: dir.sessionId, directory: dir.directory, projectId: dir.projectId });
        }
      }
      entries.sort((a, b) => b.modified.localeCompare(a.modified));
      res.status(200).json({
        folders,
        entries: entries.slice(0, limit),
        ...(entries.length > limit ? { truncated: true, total: entries.length } : {}),
      });
    } catch (err) {
      next(err);
    }
  });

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
          await sendRawFile(req, res, index, { scripts: scriptsWanted(req) });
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
        scripts: scriptsWanted(req),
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
