import path from 'node:path';

import { ConnectionService, getWorkspaceRegistry } from '@syndatis-agent/core/services';
import { Router } from 'express';

import { badRequest, conflict, notFound } from '../server/http-error.js';
import { generateChatTitle, TitleGenerationError } from '../services/chat-title.js';
import type { ChatHistoryStore, RecentChatSummary } from '../services/ChatHistoryStore.js';
import type { SessionStore } from '../services/SessionStore.js';
import { storedTimeMs } from '../services/sqlite-time.js';
import { ChatSession } from '../sessions/ChatSession.js';
import { CodingSession } from '../sessions/CodingSession.js';
import { sessionDirectory } from '../sessions/session-request-error.js';
import { SessionConflictError } from '../sessions/Session.js';
import type { SessionManager } from '../sessions/SessionManager.js';
import type { SessionSnapshot } from '../sessions/types.js';
import { WorkflowSession } from '../sessions/WorkflowSession.js';

import { requireAuth } from './auth.js';

/**
 * Chat history endpoints, read from ~/.synagent/chat_history.db. Mounted at
 * /api/chat-history. The title-generation endpoint also consults the live
 * SessionManager so a chat that hasn't been persisted yet (e.g. a
 * brand-new session with no successful turn yet) can still be
 * titled.
 */
export function createChatHistoryRouter(
  store: ChatHistoryStore,
  sessionManager: SessionManager,
  workflows?: Pick<SessionStore, 'getWorkflow' | 'updateWorkflowStatus'>,
): Router {
  const router = Router();
  router.use(requireAuth);

  /**
   * `?limit=N`: the N most recent sessions, sub-sessions included.
   * `?roots=N` (wins over limit): the N most recently active top-level chats
   * and every session under them — see `recentRoots`.
   */
  router.get('/sessions', async (req, res) => {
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
  });

  /**
   * What a rename or a re-file reaches: an open chat (it holds its title and
   * scope in memory and saves them itself), an open workflow run (likewise,
   * through the workflow manager, which also re-files its execution), a
   * stored chat row, or a stored workflow run.
   */
  const target = async (id: string): Promise<
    | { kind: 'live'; session: ChatSession | CodingSession }
    | { kind: 'live-workflow'; session: WorkflowSession }
    | { kind: 'chat' }
    | { kind: 'workflow' }
  > => {
    const live = sessionManager.getSession(id);
    if (live instanceof ChatSession || live instanceof CodingSession) return { kind: 'live', session: live };
    if (live instanceof WorkflowSession) return { kind: 'live-workflow', session: live };
    if (live) throw conflict(`A ${live.type} session cannot be renamed or moved.`);
    if ((await store.listSessionHeads([id])).length > 0) return { kind: 'chat' };
    if (workflows && await workflows.getWorkflow(id)) return { kind: 'workflow' };
    throw notFound(`No session '${id}'.`);
  };

  /**
   * Move a chat or a workflow run to another project/task. The knowledge
   * already recorded under the old task stays where it was recorded: it was
   * filed there because it was true there, and re-filing a conversation is
   * not a claim about its knowledge.
   */
  router.patch('/sessions/:id/scope', async (req, res) => {
    const { projectId, taskId } = req.body ?? {};
    if (typeof projectId !== 'string' || !projectId.trim()) throw badRequest('projectId is required.');
    const registry = getWorkspaceRegistry();
    if (!registry.getProject(projectId)) throw notFound(`No project '${projectId}'.`);
    if (typeof taskId === 'string' && taskId.trim() && !registry.getTask(taskId)) throw notFound(`No task '${taskId}'.`);
    const scope = registry.resolveScope({
      projectId,
      taskId: typeof taskId === 'string' ? taskId : undefined,
    });
    const found = await target(req.params.id);
    if (found.kind === 'workflow') {
      await workflows!.updateWorkflowStatus(req.params.id, { projectId: scope.projectId, taskId: scope.taskId });
    } else if (found.kind === 'live-workflow') {
      await found.session.setScope(scope);
    } else {
      await store.setScope(req.params.id, scope);
      // And the loaded session: its knowledge writes go by the scope it
      // holds in memory, not by the row.
      if (found.kind === 'live') found.session.setScope(scope);
    }
    res.status(200).json({ scope });
  });

  /**
   * Repoint a chat at a different working directory (where its file/shell tools
   * operate). Persisted into agent_config.projectDirectory so a resume keeps it,
   * and applied to the live session for its next turn. Knowledge scope is the
   * project/task, not the directory, so it is unaffected. The directory is
   * checked as session creation checks it: an absolute path to a directory
   * this server can open.
   */
  router.patch('/sessions/:id/working-directory', async (req, res) => {
    const { directory } = req.body ?? {};
    if (typeof directory !== 'string' || !directory.trim()) throw badRequest('directory must be a non-empty string.');
    const dir = directory.trim();
    if (!path.isAbsolute(dir)) throw badRequest(`'${dir}' is not an absolute path.`);
    await sessionDirectory(dir);
    // A loaded session reads its directory from memory, so one that cannot
    // be repointed would keep working where it was while the row says otherwise.
    const live = sessionManager.getSession(req.params.id) as { setWorkingDirectory?: (directory: string) => void } | undefined;
    if (live && typeof live.setWorkingDirectory !== 'function') {
      throw conflict('This session cannot change its working directory while it is open. Stop it and try again once it has been closed.');
    }
    // The loaded session first: one that refuses (a CLI chat mid-run) leaves the row as it was.
    try {
      live?.setWorkingDirectory?.(dir);
    } catch (err) {
      throw err instanceof SessionConflictError ? conflict(err.message) : err;
    }
    await store.setWorkingDirectory(req.params.id, dir);
    res.status(200).json({ directory: dir });
  });

  router.get('/sessions/:id', async (req, res) => {
    res.status(200).json(await store.getHistory(req.params.id));
  });

  // Set a chat's or a workflow run's title by hand. Distinct from the POST
  // below, which asks an LLM to invent one: this needs no connection and no
  // transcript, so it works on a session that has never run and on one whose
  // connection has since been deleted.
  router.put('/sessions/:id/title', async (req, res) => {
    const { title } = req.body ?? {};
    if (typeof title !== 'string' || !title.trim()) throw badRequest('title must be a non-empty string.');
    const trimmed = title.trim();
    const id = req.params.id;
    const found = await target(id);
    // An open chat's snapshot (and anything watching its stream) shows the
    // new name at once; its setTitle saves to the same store.
    if (found.kind === 'live' || found.kind === 'live-workflow') await found.session.setTitle(trimmed);
    else if (found.kind === 'chat') await store.setTitle(id, trimmed);
    else await workflows!.updateWorkflowStatus(id, { title: trimmed });
    res.status(200).json({ sessionId: id, title: trimmed });
  });

  // Generate (or regenerate) a short human-friendly title for a chat.
  // Source preference: live in-memory ChatSession (most up-to-date)
  // → persisted history row → 400. Sampling falls back to whatever
  // signal exists (full transcript → first user msg → system prompt)
  // so even a freshly-created session can be titled.
  router.post('/sessions/:id/title', async (req, res) => {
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

    if (!source.connectionId) throw badRequest('Session has no connectionId; cannot generate a title.');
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
  return [...unsaved, ...saved].sort((a, b) => storedTimeMs(b.updatedAt ?? b.createdAt) - storedTimeMs(a.updatedAt ?? a.createdAt));
}

/** A live reflection chat's target, as its snapshot metadata carries it. */
function reflectionTarget(value: unknown): RecentChatSummary['reflectionOf'] {
  const target = value as { id?: unknown; title?: unknown } | undefined;
  return target && typeof target.id === 'string' && target.id
    ? { id: target.id, title: typeof target.title === 'string' ? target.title : '' }
    : undefined;
}
