import { ConnectionService, getWorkspaceRegistry } from '@syndatis-agent/core/services';
import { Router } from 'express';

import { generateChatTitle, TitleGenerationError } from '../services/chat-title.js';
import type { ChatHistoryStore, RecentChatSummary } from '../services/ChatHistoryStore.js';
import { ChatSession } from '../sessions/ChatSession.js';
import { CodingSession } from '../sessions/CodingSession.js';
import type { SessionManager } from '../sessions/SessionManager.js';
import type { SessionSnapshot } from '../sessions/types.js';

import { requireAuth } from './auth.js';

/**
 * Chat history endpoints. Mounted at /api/chat-history.
 *
 * Reads from the same sqlite table that electron-app's chatHistory.ts
 * wrote to, so existing ~/.synagent/chat_history.db files are served
 * unchanged. The title-generation endpoint also consults the live
 * SessionManager so a chat that hasn't been persisted yet (e.g. a
 * brand-new session with no successful turn yet) can still be
 * titled.
 */
export function createChatHistoryRouter(
  store: ChatHistoryStore,
  sessionManager: SessionManager,
): Router {
  const router = Router();
  router.use(requireAuth);

  /**
   * `?limit=N`: the N most recent sessions, sub-sessions included.
   * `?roots=N` (wins over limit): the N most recently active top-level chats
   * and every session under them — see `recentRoots`.
   */
  router.get('/sessions', async (req, res, next) => {
    try {
      const rootCount = Number.parseInt(String(req.query.roots ?? ''), 10);
      if (Number.isFinite(rootCount) && rootCount > 0) {
        const all = withOpenChats(await store.listRecent(RECENT_WINDOW), sessionManager.listSessions());
        res.status(200).json({ sessions: recentRoots(all, rootCount) });
        return;
      }
      const raw = Number.parseInt(String(req.query.limit ?? '10'), 10);
      const limit = Number.isFinite(raw) && raw > 0 ? raw : 10;
      const sessions = withOpenChats(await store.listRecent(limit), sessionManager.listSessions()).slice(0, limit);
      res.status(200).json({ sessions });
    } catch (err) {
      next(err);
    }
  });

  /**
   * Move a chat to another project/task. The knowledge already recorded under
   * the old task stays where it was recorded: it was filed there because it
   * was true there, and re-filing a conversation is not a claim about its
   * knowledge.
   */
  router.patch('/sessions/:id/scope', async (req, res, next) => {
    try {
      const { projectId, taskId } = req.body ?? {};
      if (typeof projectId !== 'string' || !projectId.trim()) {
        res.status(400).json({ error: 'projectId is required.' });
        return;
      }
      const registry = getWorkspaceRegistry();
      if (!registry.getProject(projectId)) {
        res.status(404).json({ error: `No project '${projectId}'.` });
        return;
      }
      if (typeof taskId === 'string' && taskId.trim() && !registry.getTask(taskId)) {
        res.status(404).json({ error: `No task '${taskId}'.` });
        return;
      }
      const scope = registry.resolveScope({
        projectId,
        taskId: typeof taskId === 'string' ? taskId : undefined,
      });
      await store.setScope(req.params.id, scope);
      // And the loaded session, if there is one: its knowledge writes go by
      // the scope it holds in memory, not by the row.
      const live = sessionManager.getSession(req.params.id);
      if (live instanceof ChatSession || live instanceof CodingSession) live.setScope(scope);
      res.status(200).json({ scope });
    } catch (err) {
      next(err);
    }
  });

  /**
   * Repoint a chat at a different working directory (where its file/shell tools
   * operate). Persisted into agent_config.projectDirectory so a resume keeps it,
   * and applied to the live session for its next turn. Knowledge scope is the
   * project/task, not the directory, so it is unaffected.
   */
  router.patch('/sessions/:id/working-directory', async (req, res, next) => {
    try {
      const { directory } = req.body ?? {};
      if (typeof directory !== 'string' || !directory.trim()) {
        res.status(400).json({ error: 'directory must be a non-empty string.' });
        return;
      }
      const dir = directory.trim();
      await store.setWorkingDirectory(req.params.id, dir);
      const live = sessionManager.getSession(req.params.id);
      if (live instanceof ChatSession) live.setWorkingDirectory(dir);
      res.status(200).json({ directory: dir });
    } catch (err) {
      next(err);
    }
  });

  router.get('/sessions/:id', async (req, res, next) => {
    try {
      const history = await store.getHistory(req.params.id);
      res.status(200).json(history);
    } catch (err) {
      next(err);
    }
  });

  // Set a chat's title by hand. Distinct from the POST below, which asks
  // an LLM to invent one: this needs no connection and no transcript, so
  // it works on a session that has never run and on one whose connection
  // has since been deleted.
  router.put('/sessions/:id/title', async (req, res, next) => {
    try {
      const { title } = req.body ?? {};
      if (typeof title !== 'string' || !title.trim()) {
        res.status(400).json({ error: 'title must be a non-empty string.' });
        return;
      }
      const trimmed = title.trim();
      const id = req.params.id;

      // Update the live session when there is one, so its snapshot (and
      // anything watching the stream) reflects the new name immediately;
      // ChatSession.setTitle persists to the same store. Otherwise write
      // straight through to history.
      const live = sessionManager.getSession(id);
      if (live instanceof ChatSession || live instanceof CodingSession) {
        await live.setTitle(trimmed);
      } else {
        await store.setTitle(id, trimmed);
      }
      res.status(200).json({ sessionId: id, title: trimmed });
    } catch (err) {
      next(err);
    }
  });

  // Generate (or regenerate) a short human-friendly title for a chat.
  // Source preference: live in-memory ChatSession (most up-to-date)
  // → persisted history row → 400. Sampling falls back to whatever
  // signal exists (full transcript → first user msg → system prompt)
  // so even a freshly-created session can be titled.
  router.post('/sessions/:id/title', async (req, res, next) => {
    try {
      const id = req.params.id;

      type Source = {
        messages: Array<Record<string, unknown>>;
        connectionId?: string;
        systemPrompt?: string;
      };

      let source: Source | null = null;

      const live = sessionManager.getSession(id);
      if (live instanceof ChatSession) {
        source = {
          messages: live.getMessages() as unknown as Array<Record<string, unknown>>,
          connectionId: live.getConnectionId(),
          systemPrompt: undefined,
        };
      } else if (live instanceof CodingSession) {
        // generateChatTitle runs a CLI chat's title on the default text connection.
        source = {
          messages: live.recentMessages(Number.MAX_SAFE_INTEGER) as unknown as Array<Record<string, unknown>>,
          connectionId: live.getConnectionId() ?? await ConnectionService.getDefaultExecutorConnectionId(),
        };
      }

      if (!source || source.messages.length === 0 || !source.connectionId) {
        const history = await store.getHistory(id);
        const cfg = (history.agentConfig ?? {}) as Record<string, unknown>;
        const persisted: Source = {
          messages: history.messages ?? [],
          connectionId: typeof cfg.connectionId === 'string' ? cfg.connectionId : undefined,
          systemPrompt: typeof cfg.systemPrompt === 'string' ? cfg.systemPrompt : undefined,
        };
        // A delegated CLI session has no connection of its own; its title comes
        // from the default text connection, as a CLI chat's does.
        if (!persisted.connectionId && typeof cfg.externalProvider === 'string') {
          persisted.connectionId = await ConnectionService.getDefaultExecutorConnectionId();
        }
        // Prefer the source with the most signal: more messages wins;
        // fall back to whichever has a connectionId.
        if (!source) {
          source = persisted;
        } else if (persisted.messages.length > source.messages.length) {
          source = { ...persisted, connectionId: source.connectionId ?? persisted.connectionId };
        } else if (!source.connectionId) {
          source.connectionId = persisted.connectionId;
        }
        if (!source.systemPrompt) source.systemPrompt = persisted.systemPrompt;
      }

      if (!source.connectionId) {
        res
          .status(400)
          .json({ error: 'Session has no connectionId; cannot generate a title.' });
        return;
      }
      let title: string | null;
      try {
        title = await generateChatTitle(
          source.connectionId,
          source.messages,
          source.systemPrompt,
        );
      } catch (err) {
        // The model was asked and refused (out of credit, rate limited, down):
        // the provider's reason, not "An internal server error occurred."
        if (!(err instanceof TitleGenerationError)) throw err;
        res.status(502).json({ error: err.message, connectionId: err.connectionId });
        return;
      }
      if (!title) {
        res.status(502).json({
          error:
            'Could not generate a title (connection unavailable, nothing to summarise, or empty reply).',
        });
        return;
      }
      // Persist via setTitle if a row exists, otherwise the title
      // will land on the next persist() of the live session via
      // ChatSession.setTitle below.
      await store.setTitle(id, title);
      if (live instanceof ChatSession || live instanceof CodingSession) {
        await live.setTitle(title);
      }
      res.status(200).json({ sessionId: id, title });
    } catch (err) {
      next(err);
    }
  });

  return router;
}

/** The store's own ceiling on a recent listing; what `?roots` selects from. */
const RECENT_WINDOW = 2000;

/**
 * The `n` most recently active top-level sessions and every session under
 * them, each chat followed by its sub-sessions. `chats` is newest first, and
 * a chat's activity is its subtree's: one whose delegate just ran is recent.
 * A capped row list let one chat's delegates fill it — the sidebar asked for
 * ten rows and got two chats and eight of their sub-sessions. As in the
 * sidebar's tree, a session whose parent is not listed is a root, and a parent
 * chain that loops stops where it would repeat.
 */
export function recentRoots(chats: RecentChatSummary[], n: number): RecentChatSummary[] {
  const byId = new Map(chats.map((chat) => [chat.sessionId, chat]));
  const rootOf = (chat: RecentChatSummary): string => {
    const seen = new Set([chat.sessionId]);
    let cursor = chat;
    while (cursor.parentSessionId && byId.has(cursor.parentSessionId) && !seen.has(cursor.parentSessionId)) {
      seen.add(cursor.parentSessionId);
      cursor = byId.get(cursor.parentSessionId)!;
    }
    return cursor.sessionId;
  };
  const roots = chats.map(rootOf);
  const rank = new Map<string, number>();
  for (const root of roots) {
    if (rank.size >= n) break;
    if (!rank.has(root)) rank.set(root, rank.size);
  }
  return chats
    .map((chat, i) => ({ chat, i, rank: rank.get(roots[i]) }))
    .filter((row): row is { chat: RecentChatSummary; i: number; rank: number } => row.rank !== undefined)
    .sort((a, b) => a.rank - b.rank || a.i - b.i)
    .map((row) => row.chat);
}

/**
 * The saved chats plus any open chat not saved yet. A chat is written at its
 * first message, so one started empty from a project or task button was
 * missing from the list its client refreshes right after creating it — and
 * nothing refreshed that list again once the first message went in.
 */
export function withOpenChats(saved: RecentChatSummary[], open: SessionSnapshot[]): RecentChatSummary[] {
  const known = new Set(saved.map((chat) => chat.sessionId));
  const unsaved: RecentChatSummary[] = open
    .filter((session) => session.type === 'chat' && !known.has(session.id))
    .map((session) => {
      const meta = session.metadata ?? {};
      const text = (key: string) => (typeof meta[key] === 'string' ? (meta[key] as string) : undefined);
      return {
        sessionId: session.id,
        ...(session.title ? { title: session.title } : {}),
        ...(text('model') ? { modelName: text('model') } : {}),
        createdAt: session.createdAt,
        updatedAt: session.updatedAt,
        ...(text('projectDirectory') ? { projectDirectory: text('projectDirectory') } : {}),
        ...(text('projectId') ? { projectId: text('projectId') } : {}),
        ...(text('taskId') ? { taskId: text('taskId') } : {}),
        ...(text('parentSessionId') ? { parentSessionId: text('parentSessionId') } : {}),
        ...(reflectionTarget(meta.reflectionOf) ? { reflectionOf: reflectionTarget(meta.reflectionOf) } : {}),
      };
    });
  return [...unsaved, ...saved].sort((a, b) => instant(b.updatedAt ?? b.createdAt) - instant(a.updatedAt ?? a.createdAt));
}

/** A live reflection chat's target, as its snapshot metadata carries it. */
function reflectionTarget(value: unknown): RecentChatSummary['reflectionOf'] {
  const target = value as { id?: unknown; title?: unknown } | undefined;
  return target && typeof target.id === 'string' && target.id
    ? { id: target.id, title: typeof target.title === 'string' ? target.title : '' }
    : undefined;
}

/** The store writes `2026-09-29 20:12:46.452` (UTC); a live session writes ISO. */
function instant(value: string): number {
  return Date.parse(value.includes('T') ? value : `${value.replace(' ', 'T')}Z`) || 0;
}
