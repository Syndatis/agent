import * as fs from 'fs/promises';
import * as os from 'os';
import * as path from 'path';

import { EnvService } from '@syndatis-agent/core/services';
import { Router, type Request, type Response } from 'express';

import type { SessionManager } from '../sessions/SessionManager.js';

import { requireAuth } from './auth.js';
import { sendRawFile } from './rawFile.js';

/**
 * Project filesystem browsing. Mounted at /api/project-files.
 *
 * Two consumers share these routes:
 *   1. The desktop `DirectoryPicker` — browses directories anywhere on
 *      the machine to let the user select a chat's project directory.
 *   2. The chat `ProjectFolderView` panel — lists directories and reads
 *      files *inside* a session's server-owned project directory.
 *
 * This is a local, single-user tool; the LLM already has full file/shell
 * abilities scoped to the same machine. Directory *listing* is therefore
 * unrestricted (needed to pick a project root). File *reads* require a
 * session id and derive the permitted root from that session. Callers cannot
 * choose or omit the security boundary.
 *
 * `/raw` serves a file's own bytes (content type, inline, ranges) for the
 * folder view's HTML/PDF preview and "open in a new tab"; see rawFile.ts for
 * the sandbox it goes out under.
 *
 * `/root` GET/PUT read and write the global default project directory
 * (`PROJECT_ROOT` in ~/.synagent/.env) that the chat launcher pre-fills.
 */

/** Max size (bytes) we will read + return inline. Larger → 'unsupported'. */
const MAX_READ_BYTES = 1024 * 1024; // 1 MB

/** Extension → Prism language hint for the folder-view text renderer. */
const LANGUAGE_BY_EXT: Record<string, string> = {
  '.ts': 'typescript', '.tsx': 'tsx', '.js': 'javascript', '.jsx': 'jsx',
  '.mjs': 'javascript', '.cjs': 'javascript', '.json': 'json', '.md': 'markdown',
  '.css': 'css', '.scss': 'scss', '.html': 'markup', '.xml': 'markup',
  '.yml': 'yaml', '.yaml': 'yaml', '.sh': 'bash', '.bash': 'bash', '.zsh': 'bash',
  '.py': 'python', '.rs': 'rust', '.go': 'go', '.java': 'java', '.c': 'c',
  '.h': 'c', '.cpp': 'cpp', '.hpp': 'cpp', '.cc': 'cpp', '.cs': 'csharp',
  '.rb': 'ruby', '.php': 'php', '.sql': 'sql', '.toml': 'toml', '.ini': 'ini',
  '.txt': 'text', '.log': 'text', '.env': 'bash',
};

/** Extension → image mime for inline image rendering. */
const IMAGE_MIME_BY_EXT: Record<string, string> = {
  '.png': 'image/png', '.jpg': 'image/jpeg', '.jpeg': 'image/jpeg',
  '.gif': 'image/gif', '.webp': 'image/webp', '.svg': 'image/svg+xml',
  '.bmp': 'image/bmp', '.ico': 'image/x-icon',
};

/** Expand a leading `~` and resolve to an absolute, normalized path. */
function resolveAbs(p: string): string {
  const expanded = p.startsWith('~')
    ? path.join(os.homedir(), p.slice(1))
    : p;
  return path.resolve(expanded);
}

/** True iff `child` is `root` or nested under it (both already absolute). */
export function isWithin(root: string, child: string): boolean {
  const rel = path.relative(root, child);
  return rel === '' || (!rel.startsWith('..') && !path.isAbsolute(rel));
}

export type SessionRootResult =
  | { ok: true; root: string }
  | { ok: false; status: number; error: string };

/**
 * The real path of a session's server-owned project directory. Chats and
 * coding sessions carry one; a workflow run does not.
 */
export async function sessionProjectRoot(manager: SessionManager, sessionId: string): Promise<SessionRootResult> {
  const session = manager.getSession(sessionId) ?? await manager.getOrResumeSession(sessionId);
  if (!session) return { ok: false, status: 404, error: `Session '${sessionId}' not found.` };
  const snapshot = session.getSnapshot();
  const configuredRoot = snapshot.metadata?.projectDirectory;
  if (snapshot.type !== 'chat' || typeof configuredRoot !== 'string' || !configuredRoot.trim()) {
    return { ok: false, status: 409, error: 'The session does not have a project directory.' };
  }
  return { ok: true, root: await fs.realpath(resolveAbs(configuredRoot)) };
}

async function projectRootForRequest(
  req: Request,
  res: Response,
  manager: SessionManager,
): Promise<string | null> {
  const sessionId = typeof req.query.sessionId === 'string' ? req.query.sessionId.trim() : '';
  if (!sessionId) {
    res.status(400).json({ error: 'Query param `sessionId` is required.' });
    return null;
  }
  const result = await sessionProjectRoot(manager, sessionId);
  if (!result.ok) {
    res.status(result.status).json({ error: result.error });
    return null;
  }
  return result.root;
}

export async function resolveExistingWithin(root: string, requestedPath: string): Promise<string | null> {
  const target = await fs.realpath(path.isAbsolute(requestedPath) || requestedPath.startsWith('~')
    ? resolveAbs(requestedPath)
    : path.resolve(root, requestedPath));
  return isWithin(root, target) ? target : null;
}

export function isNotFound(err: unknown): boolean {
  const code = (err as { code?: unknown } | null)?.code;
  return code === 'ENOENT' || code === 'ENOTDIR' || (err as { status?: unknown } | null)?.status === 404;
}

/** Heuristic: a NUL byte in the first chunk marks the buffer as binary. */
function looksBinary(buf: Buffer): boolean {
  const n = Math.min(buf.length, 8000);
  for (let i = 0; i < n; i++) {
    if (buf[i] === 0) return true;
  }
  return false;
}

export function createProjectFilesRouter(manager: SessionManager): Router {
  const router = Router();
  router.use(requireAuth);

  // Global default project directory (PROJECT_ROOT). Declared before the
  // generic routes for clarity; ordering is not strictly required since
  // paths differ.
  router.get('/root', (_req, res) => {
    res.status(200).json({ path: EnvService.get('PROJECT_ROOT') ?? null });
  });

  router.put('/root', (req, res) => {
    const { path: p } = req.body ?? {};
    if (p !== null && typeof p !== 'string') {
      res.status(400).json({ error: 'Body must be { path: string | null }.' });
      return;
    }
    EnvService.set('PROJECT_ROOT', p ? resolveAbs(p) : null);
    res.status(200).json({ path: EnvService.get('PROJECT_ROOT') ?? null });
  });

  // Without sessionId this is the authenticated directory picker. With a
  // session id it is the project panel and is confined to the server-owned
  // project root, including through symlinks.
  router.get('/list', async (req, res, next) => {
    try {
      const sessionScoped = typeof req.query.sessionId === 'string';
      const projectRoot = sessionScoped ? await projectRootForRequest(req, res, manager) : null;
      if (sessionScoped && !projectRoot) return;
      const raw = typeof req.query.path === 'string' && req.query.path.trim()
        ? req.query.path.trim()
        : projectRoot ?? os.homedir();
      const dir = projectRoot
        ? await resolveExistingWithin(projectRoot, raw)
        : resolveAbs(raw);
      if (!dir) {
        res.status(403).json({ error: 'Path is outside the permitted project root.' });
        return;
      }
      const dirents = await fs.readdir(dir, { withFileTypes: true });
      const entries = await Promise.all(
        dirents.map(async (d) => {
          const full = path.join(dir, d.name);
          let size: number | undefined;
          const isDir = d.isDirectory();
          if (!isDir) {
            try {
              size = (await fs.stat(full)).size;
            } catch {
              /* unreadable entry — size stays undefined */
            }
          }
          return { name: d.name, path: full, type: isDir ? 'dir' : 'file', size };
        }),
      );
      // Directories first, then files; each alphabetical, case-insensitive.
      entries.sort((a, b) => {
        if (a.type !== b.type) return a.type === 'dir' ? -1 : 1;
        return a.name.localeCompare(b.name, undefined, { sensitivity: 'base' });
      });
      res.status(200).json({ path: dir, parent: path.dirname(dir), entries });
    } catch (err) {
      next(err);
    }
  });

  // Read a single file. The permitted root always comes from session state.
  router.get('/read', async (req, res, next) => {
    try {
      const raw = typeof req.query.path === 'string' ? req.query.path.trim() : '';
      if (!raw) {
        res.status(400).json({ error: 'Query param `path` is required.' });
        return;
      }
      const root = await projectRootForRequest(req, res, manager);
      if (!root) return;
      const file = await resolveExistingWithin(root, raw);
      if (!file) {
        res.status(403).json({ error: 'Path is outside the permitted project root.' });
        return;
      }

      const stat = await fs.stat(file);
      if (!stat.isFile()) {
        res.status(400).json({ error: 'Path is not a regular file.' });
        return;
      }

      const ext = path.extname(file).toLowerCase();
      const imageMime = IMAGE_MIME_BY_EXT[ext];
      if (imageMime) {
        if (stat.size > MAX_READ_BYTES) {
          res.status(200).json({ kind: 'unsupported', reason: 'too-large', size: stat.size });
          return;
        }
        const buf = await fs.readFile(file);
        const dataUrl = `data:${imageMime};base64,${buf.toString('base64')}`;
        res.status(200).json({ kind: 'image', mime: imageMime, dataUrl });
        return;
      }

      if (stat.size > MAX_READ_BYTES) {
        res.status(200).json({ kind: 'unsupported', reason: 'too-large', size: stat.size });
        return;
      }
      const buf = await fs.readFile(file);
      if (looksBinary(buf)) {
        res.status(200).json({ kind: 'unsupported', reason: 'binary', size: stat.size });
        return;
      }
      res.status(200).json({
        kind: 'text',
        content: buf.toString('utf-8'),
        language: LANGUAGE_BY_EXT[ext] ?? 'text',
      });
    } catch (err) {
      next(err);
    }
  });

  // A file's own bytes, for a browser to render. Same confinement as /read;
  // streamed up to 50 MB, with range requests honoured.
  router.get('/raw', async (req, res, next) => {
    try {
      const raw = typeof req.query.path === 'string' ? req.query.path.trim() : '';
      if (!raw) {
        res.status(400).json({ error: 'Query param `path` is required.' });
        return;
      }
      const root = await projectRootForRequest(req, res, manager);
      if (!root) return;
      const file = await resolveExistingWithin(root, raw);
      if (!file) {
        res.status(403).json({ error: 'Path is outside the permitted project root.' });
        return;
      }
      if (!(await fs.stat(file)).isFile()) {
        res.status(400).json({ error: 'Path is not a regular file.' });
        return;
      }
      await sendRawFile(req, res, file, {
        download: req.query.download === '1',
        renderMarkdown: req.query.render === '1',
      });
    } catch (err) {
      if (isNotFound(err)) res.status(404).json({ error: 'No such file.' });
      else next(err);
    }
  });

  return router;
}
