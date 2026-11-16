import { Router, type Request, type Response } from 'express';

import { isTodoListAddress, type TodoInvalidation, type TodoService } from '../services/TodoService.js';
import { initSSE } from '../types/external-agent.js';

import { requireAuth } from './auth.js';

const SESSION_ID = /^[A-Za-z0-9_.-]{1,200}$/;

/** How many lists one stream may follow: a session's own, its task's and its project's, with room to spare. */
const MAX_STREAM_LISTS = 8;

/**
 * The TODO lists, for clients. Mounted at /api/todos, authenticated. Read
 * only: there is no write route, and a list changes through the `todo_*`
 * tools alone.
 *
 *  - `GET /?sessionId=<id>`   the list that session works in, as a snapshot
 *                             carrying `rev`. A delegate's list is its
 *                             caller's; `focus` is then its assignment element.
 *                             `scopes` names the lists the session can look
 *                             at (its own, its task's, its project's), each
 *                             with its address and counts.
 *  - `GET /scopes?sessionId=<id>` those `scopes` (and `list`, `focus`) alone.
 *  - `GET /list?list=<address>` one list by address, same snapshot, without
 *                             `focus` or `scopes`.
 *  - `GET /stream?list=<address>` (repeatable, or `?sessionId=`) invalidations
 *                             for those lists as server-sent events, each
 *                             `{list, rev}` and nothing more.
 *  - `GET /health`            what the startup sweep found: the lists on
 *                             file whose owner is gone (`orphans`, nothing
 *                             of which is removed), the lists kept on
 *                             purpose (`detached`), and the names whose list
 *                             is being removed (`tombstones`). `/api/health`
 *                             carries the counts alone.
 *
 * A client never builds an address: it reads one from `list` or `scopes`.
 *
 * How a client stays right: subscribe to the stream first, then load the
 * snapshot; ignore an invalidation at or below the snapshot's `rev`, refetch
 * on a newer one, and load a fresh snapshot after every reconnect. The stream
 * opens with each list's current `{list, rev}`, so a client that reconnects
 * learns at once whether it missed anything. Nothing is replayed: there are
 * no patches, and these are not session events (the session log and what it
 * keeps are untouched). When a followed list is removed (its task or project
 * was deleted) the stream ends: the list's revisions start over, which no
 * invalidation could say, and the reconnect loads what is there now.
 */
export function createTodosRouter(todos: TodoService): Router {
  const router = Router();
  router.use(requireAuth);

  router.get('/health', (_req, res) => {
    const sweep = todos.orphanReport();
    res.status(200).json({
      swept: !!sweep,
      ...(sweep ? { sweptAt: sweep.at, lists: sweep.lists, orphans: sweep.orphans, ...(sweep.error ? { error: sweep.error } : {}) } : { orphans: [] }),
      detached: todos.detachedLists(),
      tombstones: todos.tombstones(),
    });
  });

  const sessionOf = (req: Request, res: Response): string | undefined => {
    const { sessionId } = req.query;
    if (typeof sessionId === 'string' && SESSION_ID.test(sessionId)) return sessionId;
    res.status(400).json({ error: 'Name the session: ?sessionId=<session id>.' });
    return undefined;
  };

  /** The lists a request names by address; answers 400 itself when one is not an address. `undefined`: none was named. */
  const listsOf = (req: Request, res: Response): string[] | undefined | null => {
    const { list } = req.query;
    if (list === undefined) return undefined;
    const named = Array.isArray(list) ? list : [list];
    if (named.length > 0 && named.length <= MAX_STREAM_LISTS && named.every(isTodoListAddress)) return [...new Set(named)];
    res.status(400).json({ error: `list must be session:<id>, task:<project>:<task> or project:<id> (at most ${MAX_STREAM_LISTS}).` });
    return null;
  };

  router.get('/', async (req, res, next) => {
    try {
      const sessionId = sessionOf(req, res);
      if (!sessionId) return;
      res.setHeader('Cache-Control', 'no-store');
      res.json(await todos.snapshotFor(sessionId));
    } catch (err) {
      next(err);
    }
  });

  router.get('/scopes', async (req, res, next) => {
    try {
      const sessionId = sessionOf(req, res);
      if (!sessionId) return;
      res.setHeader('Cache-Control', 'no-store');
      res.json(await todos.scopesFor(sessionId));
    } catch (err) {
      next(err);
    }
  });

  router.get('/list', async (req, res, next) => {
    try {
      const lists = listsOf(req, res);
      if (lists === null) return;
      if (lists?.length !== 1) { res.status(400).json({ error: 'Name one list: ?list=<address>.' }); return; }
      res.setHeader('Cache-Control', 'no-store');
      res.json(await todos.snapshot(lists[0]));
    } catch (err) {
      next(err);
    }
  });

  router.get('/stream', async (req, res, next) => {
    let opening: TodoInvalidation[];
    try {
      let lists = listsOf(req, res);
      if (lists === null) return;
      if (!lists) {
        const sessionId = sessionOf(req, res);
        if (!sessionId) return;
        lists = [(await todos.listFor(sessionId)).list];
      }
      opening = [];
      for (const list of lists) opening.push({ list, rev: await todos.revision(list) });
    } catch (err) {
      next(err);
      return;
    }
    initSSE(res);
    const send = (change: TodoInvalidation) => {
      if (!res.writableEnded) res.write(`data: ${JSON.stringify({ list: change.list, rev: change.rev })}\n\n`);
    };
    let closed = false;
    const unsubscribe: Array<() => void> = [];
    const close = () => {
      if (closed) return;
      closed = true;
      for (const stop of unsubscribe) stop();
    };
    // A followed list was removed: end the stream, so the client reconnects and reads what is there now.
    const end = () => {
      close();
      if (!res.writableEnded) res.end();
    };
    // Subscribed before the opening lines are written: a write landing between
    // the two is announced as well, and a client drops what is not newer.
    for (const { list } of opening) unsubscribe.push(todos.subscribe(list, send, end));
    req.on('close', close);
    res.on('close', close);
    for (const change of opening) send(change);
  });

  return router;
}
