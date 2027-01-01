import { ACCEPTED_ATTACHMENT_TYPES, ATTACHMENT_LIMITS, base64Bytes } from '@syndatis-agent/session-view';
import type { Request } from 'express';
import { Router } from 'express';

import { badRequest, conflict, HttpError, notFound } from '../server/http-error.js';
import { initSSE, isClosed, sendSSE } from '../server/sse.js';
import { executionSettings, validateCodingSettings } from '../services/execution-settings.js';
import { withPersonaDefaults } from '../services/persona-chat-params.js';
import { ChatSession } from '../sessions/ChatSession.js';
import { CodingSession } from '../sessions/CodingSession.js';
import { isDeliveryMode } from '../sessions/delivery-queue.js';
import { codingRequestProblem, SessionRequestError } from '../sessions/session-request-error.js';
import { SessionConflictError } from '../sessions/Session.js';
import type { SessionManager } from '../sessions/SessionManager.js';
import { WorkflowSession } from '../sessions/WorkflowSession.js';

import { requireAuth } from './auth.js';

/** Attachment MIME types the chat message route accepts: the clients check the same list. */
const ALLOWED_ATTACHMENT_MIME = new Set(ACCEPTED_ATTACHMENT_TYPES);
const MAX_ATTACHMENTS = ATTACHMENT_LIMITS.files;
const MAX_ATTACHMENT_BYTES = ATTACHMENT_LIMITS.fileBytes;
const MAX_ATTACHMENT_TOTAL_BYTES = ATTACHMENT_LIMITS.totalBytes;

/** Validate the `attachments` array of a chat message. Never throws. */
export function validateAttachments(value: unknown): { ok: boolean; error?: string } {
  if (value === undefined || value === null) return { ok: true };
  if (!Array.isArray(value)) return { ok: false, error: 'attachments must be an array.' };
  if (value.length > MAX_ATTACHMENTS) {
    return { ok: false, error: `At most ${MAX_ATTACHMENTS} attachments per message.` };
  }
  let total = 0;
  for (const item of value) {
    if (!item || typeof item !== 'object') {
      return { ok: false, error: 'Each attachment must be an object.' };
    }
    const a = item as Record<string, unknown>;
    if (typeof a.data !== 'string' || !a.data) {
      return { ok: false, error: 'Each attachment needs a base64 `data` string.' };
    }
    if (typeof a.mimeType !== 'string' || !ALLOWED_ATTACHMENT_MIME.has(a.mimeType)) {
      return {
        ok: false,
        error: `Unsupported attachment type '${String(a.mimeType)}'. Allowed: ${[...ALLOWED_ATTACHMENT_MIME].join(', ')}.`,
      };
    }
    const bytes = base64Bytes(a.data);
    if (bytes > MAX_ATTACHMENT_BYTES) {
      return { ok: false, error: `Attachment '${String(a.name ?? a.mimeType)}' exceeds the ${MAX_ATTACHMENT_BYTES / 1024 / 1024}MB per-file limit.` };
    }
    total += bytes;
  }
  if (total > MAX_ATTACHMENT_TOTAL_BYTES) {
    return { ok: false, error: `Attachments exceed the ${MAX_ATTACHMENT_TOTAL_BYTES / 1024 / 1024}MB total limit.` };
  }
  return { ok: true };
}

/**
 * The /api/agent-sessions endpoints: live chat, coding and workflow sessions.
 * Mounted there rather than at /api/sessions, which is the auth login
 * (express-session).
 *
 * Express 5 hands a rejected handler to the last error handler, which answers
 * an error carrying a 4xx `status` (`SessionRequestError`, `HttpError`) with
 * its message, so handlers throw rather than catch.
 */
export function createSessionsRouter(manager: SessionManager): Router {
  const router = Router();
  router.use(requireAuth);

  /** The session, live or brought back from the store (an idle one may have left memory), or 404. */
  const sessionOr404 = async (id: string) => {
    const session = await manager.getOrResumeSession(id);
    if (!session) throw notFound(`Session '${id}' not found.`);
    return session;
  };

  router.post('/', async (req, res) => {
    const { type, ...params } = req.body ?? {};
    if (!type || typeof type !== 'string') throw badRequest('type is required: "chat" | "workflow" | "coding".');
    try {
      if (type === 'coding') validateCodingSettings(params.provider, params);
      else executionSettings(params);
    } catch (error) { throw badRequest((error as Error).message); }
    let sessionId: string;
    switch (type) {
      case 'chat':
        sessionId = await manager.createChatSession(await withPersonaDefaults(params));
        break;
      case 'coding': {
        const problem = codingRequestProblem(params);
        if (problem) throw badRequest(problem);
        sessionId = await manager.createCodingSession(params);
        break;
      }
      case 'workflow':
        sessionId = await manager.createWorkflowSession(params);
        break;
      default:
        throw badRequest(`Unknown session type '${type}'.`);
    }
    res.status(201).json({ sessionId });
  });

  router.get('/overview', async (req, res) => {
    res.json(await manager.overview.get(
      typeof req.query.projectId === 'string' ? req.query.projectId : undefined,
      typeof req.query.taskId === 'string' ? req.query.taskId : undefined,
    ));
  });

  router.get('/', (_req, res) => {
    res.status(200).json({ sessions: manager.listSessions() });
  });

  router.get('/:id', async (req, res) => {
    // A chat opened from the sidebar after a restart is brought back from the store.
    const session = await sessionOr404(req.params.id);
    res.status(200).json({ session: session.getSnapshot() });
  });

  // When it started, how many turns it has run, its connection, project and task.
  router.get('/:id/info', async (req, res) => {
    const info = await manager.sessionInfo(req.params.id);
    if (!info) throw notFound(`Session '${req.params.id}' not found.`);
    res.json({ info });
  });

  router.post('/:id/messages', async (req, res) => {
    const session = await sessionOr404(req.params.id);
    const { content, options, attachments, delivery } = req.body ?? {};
    // A message to a busy chat: `queue` (sent when it comes to rest) or
    // `steer` (into the running turn). Ignored by an idle one, which starts a turn.
    if (delivery !== undefined && !isDeliveryMode(delivery)) throw badRequest('delivery must be "queue" or "steer".');
    const hasAttachments = Array.isArray(attachments) && attachments.length > 0;
    if (typeof content !== 'string' || (!content.trim() && !hasAttachments)) {
      throw badRequest('content must be a non-empty string (or attach a file).');
    }
    const attachmentCheck = validateAttachments(attachments);
    if (!attachmentCheck.ok) throw badRequest(attachmentCheck.error ?? 'Invalid attachments.');
    const refusal = session.messageRefusal(delivery);
    if (refusal) throw conflict(refusal);
    // Never taken from the request: only a reflection chat's own nudge or the
    // server's session-messaging service says where a message came from.
    const { from: _from, fromSessionId: _fromSessionId, hops: _hops, ...requested } = (options && typeof options === 'object' ? options : {}) as Record<string, unknown>;
    // Run asynchronously — return 202 once we've accepted the message.
    // The actual response arrives via SSE (message_assistant / done).
    const sendOptions = { ...requested, ...(delivery ? { delivery } : {}) };
    try {
      void session.sendMessage(content, hasAttachments ? attachments : undefined, Object.keys(sendOptions).length ? sendOptions : undefined).catch((err) => {
        console.warn(`[sessionsRoutes] sendMessage error for ${session.id}:`, err);
      });
    } catch (err) {
      throw err instanceof SessionConflictError ? conflict(err.message) : err;
    }
    // Written to by the user: a task paused on the dashboard is running again.
    void manager.dashboard?.clearPause(session.id);
    res.status(202).json({ accepted: true });
  });

  // Open a reflection chat on a session (services/reflection.ts): a native
  // chat that reads the session and its whole log and can nudge it.
  router.post('/:id/reflect', async (req, res) => {
    const { connectionId, model, effort, title } = req.body ?? {};
    if ([connectionId, model, effort, title].some((v) => v !== undefined && typeof v !== 'string')) {
      throw badRequest('connectionId, model, effort and title, when given, must be strings.');
    }
    try {
      const sessionId = await manager.createChatSession({
        reflectionOf: req.params.id,
        ...(connectionId ? { connectionId } : {}), ...(model ? { model } : {}), ...(effort ? { effort } : {}), ...(title ? { title } : {}),
      });
      res.status(201).json({ sessionId });
    } catch (err) {
      // The session to reflect on is not there.
      throw err instanceof SessionRequestError ? notFound(err.message) : err;
    }
  });

  // The reflection chats opened on a session, newest first.
  router.get('/:id/reflections', async (req, res) => {
    res.json({ reflections: await manager.listReflections(req.params.id) });
  });

  // Open a followup chat from a session (services/followup.ts): runs on any
  // chosen connection, reads the previous session's status and full log without
  // nudging, includes previous connection info in its system prompt, and
  // optionally asks the previous model for a handoff note first.
  router.post('/:id/followup', async (req, res) => {
    const { connectionId, model, effort, title, handoffNote } = req.body ?? {};
    if ([connectionId, model, effort, title].some((v) => v !== undefined && typeof v !== 'string')) {
      throw badRequest('connectionId, model, effort and title, when given, must be strings.');
    }
    if (handoffNote !== undefined && typeof handoffNote !== 'boolean') {
      throw badRequest('handoffNote, when given, must be a boolean.');
    }
    try { executionSettings({ model, effort }); } catch (error) { throw badRequest((error as Error).message); }
    const sessionId = await manager.createChatSession({
      followupOf: req.params.id,
      ...(connectionId ? { connectionId } : {}),
      ...(model ? { model } : {}),
      ...(effort ? { effort } : {}),
      ...(title ? { title } : {}),
      ...(handoffNote === true ? { handoffNote: true } : {}),
    });
    res.status(201).json({ sessionId });
  });

  // The followup chats opened from a session, newest first.
  router.get('/:id/followups', async (req, res) => {
    res.json({ followups: await manager.listFollowups(req.params.id) });
  });

  // Take back a message a busy chat is still holding (queued, or a steer not yet delivered).
  router.delete('/:id/queue/:queueId', (req, res) => {
    const session = manager.getSession(req.params.id);
    if (!session) throw notFound(`Session '${req.params.id}' is not running.`);
    if (!session.cancelQueued(req.params.queueId)) {
      throw notFound('That message is no longer waiting: it was delivered, or cannot be taken back.');
    }
    res.json({ ok: true, queued: session.queuedMessages() });
  });

  // A top-level chat's goal: set it, change its state, or clear it (state "off").
  // On a Claude Code or Codex chat it is the CLI's own /goal, on Mistral Agents the server's (sessions/coding-goal.ts).
  router.put('/:id/goal', async (req, res) => {
    const session = await sessionOr404(req.params.id);
    if (!(session instanceof ChatSession) && !(session instanceof CodingSession)) throw badRequest('Only a chat can have a goal.');
    const { state, text } = req.body ?? {};
    if (!['on', 'paused', 'aborted', 'realized', 'off'].includes(state) || (text !== undefined && typeof text !== 'string')) {
      throw badRequest('state must be one of on, paused, aborted, realized, off; text, when given, a string.');
    }
    let goal;
    try {
      goal = await session.setGoal({ state, text }, 'user');
    } catch (err) {
      // Claude Code takes /goal between turns only.
      throw new HttpError(err instanceof SessionConflictError ? 409 : 400, (err as Error).message);
    }
    // A CLI chat's goal turned on starts work at once (Claude Code's /goal, a
    // Codex or Mistral Agents goal run): a task paused on the dashboard is running again. A
    // native chat's goal waits for a reminder, which a paused task does not get.
    if (session instanceof CodingSession && state === 'on') void manager.dashboard?.clearPause(session.id);
    res.json({ goal });
  });

  router.post('/:id/input', async (req, res) => {
    const session = await sessionOr404(req.params.id);
    const { option, options, params } = req.body ?? {};
    // A question that takes several options is answered with all of them.
    if (options !== undefined) {
      if (!Array.isArray(options) || options.length === 0 || options.some((name) => typeof name !== 'string' || !name)) {
        throw badRequest('options must be a non-empty array of non-empty strings.');
      }
      if (!session.provideChoices(options)) throw conflict('Session does not currently accept these choices (not awaiting a several-choice question).');
      res.status(200).json({ ok: true });
      return;
    }
    if (!option || typeof option !== 'string') throw badRequest('option must be a non-empty string.');
    if (!session.provideInput(option, params)) throw conflict('Session does not currently accept input (not awaiting input).');
    res.status(200).json({ ok: true });
  });

  router.post('/:id/resume', async (req, res) => {
    // Live, or a stored workflow brought back, before it is resumed.
    const session = await sessionOr404(req.params.id);
    if (session.type !== 'workflow') throw badRequest('Only workflow sessions can be resumed.');
    // A run started during this boot has a session id of its own; the
    // workflow manager knows it by its execution id.
    const executionId = session instanceof WorkflowSession ? session.executionId : req.params.id;
    if (!(await manager.resumeWorkflow(executionId))) {
      throw conflict('Workflow is not resumable (already running, already completed, or no snapshot was persisted).');
    }
    // Resumed by the user: a task paused on the dashboard is running again.
    void manager.dashboard?.clearPause(session.id);
    res.status(200).json({ ok: true });
  });

  router.post('/:id/compact', async (req, res) => {
    const session = await sessionOr404(req.params.id);
    const compactable = session as unknown as {
      compactNow?: () => Promise<{ ok: boolean; message: string }>;
    };
    if (typeof compactable.compactNow !== 'function') throw badRequest('Only chat sessions support on-demand compaction.');
    const result = await compactable.compactNow();
    // `error` as well as `message`: clients read a refusal's reason from `error`.
    res.status(result.ok ? 200 : 409).json(result.ok ? result : { ...result, error: result.message });
  });

  /**
   * Move a chat to another connection (and model): `{ connectionId?, model?, effort?, note? }`.
   * Without a connection it changes the chat's model or effort; `null` for either unsets it.
   * A running chat's turn is stopped and it carries on on the new connection;
   * `note` is passed on to it.
   */
  router.patch('/:id/connection', async (req, res) => {
    const { connectionId, model, effort, note } = req.body ?? {};
    if (connectionId !== undefined && (typeof connectionId !== 'string' || !connectionId.trim())) {
      throw badRequest('connectionId is required.');
    }
    // null for model or effort means "none chosen": the CLI's (or the connection's) default.
    if (model !== undefined && model !== null && typeof model !== 'string') throw badRequest('model must be a string, or null for the default.');
    if (note !== undefined && typeof note !== 'string') throw badRequest('note must be a string.');
    try { executionSettings({ model: model ?? undefined, effort: effort ?? undefined }); } catch (error) { throw badRequest((error as Error).message); }
    const result = await manager.switchChatConnection(req.params.id, connectionId?.trim(), model, note, effort);
    if (!result.ok) throw new HttpError(result.status, result.error);
    res.status(200).json(result);
  });

  router.post('/:id/interrupt', async (req, res) => {
    const session = await sessionOr404(req.params.id);
    const { reason } = req.body ?? {};
    session.interrupt(reason);
    res.status(200).json({ ok: true });
  });

  router.delete('/:id', async (req, res) => {
    if (!(await manager.deleteSession(req.params.id))) throw notFound(`Session '${req.params.id}' not found.`);
    res.status(204).end();
  });

  /** A collapsed subagent run's steps, for its box: `?from=<seq>&to=<seq>` from the `collapsed` mark on its `subagent_finished`. */
  router.get('/:id/runs/:runId/events', async (req, res) => {
    const from = Number(req.query.from);
    const to = Number(req.query.to);
    if (!Number.isInteger(from) || !Number.isInteger(to) || from < 0 || to < from) {
      throw badRequest('from and to (event seqs) are required, from <= to.');
    }
    res.json(await manager.readRunEvents(req.params.id, req.params.runId, from, to));
  });

  // What came before a windowed replay: the `turns` user turns before
  // `before`, as an outline, oldest first, and whether there is more.
  router.get('/:id/earlier', async (req, res) => {
    const before = Number(req.query.before);
    const turns = req.query.turns === undefined ? 10 : Number(req.query.turns);
    if (!Number.isInteger(before) || before < 1 || !Number.isInteger(turns) || turns < 1 || turns > 200) {
      throw badRequest('before must be a positive integer, turns 1–200.');
    }
    const cap = typeof req.query.events === 'string' && /^\d+$/.test(req.query.events) ? Math.max(50, parseInt(req.query.events, 10)) : undefined;
    res.json(await manager.readEarlier(req.params.id, before, turns, cap));
  });

  /** One event whole: a tool result or argument an outline cut short. */
  router.get('/:id/events/:seq', async (req, res) => {
    const seq = Number(req.params.seq);
    if (!Number.isInteger(seq) || seq < 1) throw badRequest('seq must be a positive integer.');
    const event = await manager.readEvent(req.params.id, seq);
    if (!event) throw notFound(`No event ${seq} in '${req.params.id}'.`);
    res.json(event);
  });

  router.get('/:id/stream', async (req: Request, res) => {
    // Resume from history if needed — the SSE subscribe call usually
    // arrives a beat after the snapshot fetch, but when the user
    // refreshes mid-session it can race ahead.
    const session = await sessionOr404(typeof req.params.id === 'string' ? req.params.id : req.params.id[0]);

    // The client may have left while the session was being loaded.
    if (isClosed(res)) return;
    initSSE(res);

    // Replay buffered history so late-connecting clients catch up — this is
    // the only persistence the sub-workflow sub-window has. Events carry
    // monotonic `id:` lines, so a browser auto-reconnect sends
    // `Last-Event-ID` and resumes exactly where the stream dropped instead
    // of re-receiving (or worse, missing) everything. Fresh opens (no
    // header) replay the whole buffer; transcript messages replayed this
    // way are deduped client-side against the snapshot seed. Token deltas
    // never enter the buffer (see SSEStreamInstrumentation.recordEvent).
    const lastEventId =
      req.headers['last-event-id'] ??
      (typeof req.query.last_event_id === 'string' ? req.query.last_event_id : undefined);
    const replaySince =
      typeof lastEventId === 'string' && /^\d+$/.test(lastEventId)
        ? parseInt(lastEventId, 10)
        : 0;
    // `outline=1`: subagent runs collapsed to their start and end, the
    // running and latest ones whole, long tool results cut (replay-outline.ts).
    const outline = req.query.outline === '1' ? await manager.replayOutline(session.id) : undefined;
    // `window=<n>`: a fresh open replays only the last n user turns, since a
    // long chat with no subagent runs to collapse stays large even in
    // outline; `GET /:id/earlier` gives what came before.
    const turns = typeof req.query.window === 'string' && /^\d+$/.test(req.query.window) ? parseInt(req.query.window, 10) : 0;
    const cap = typeof req.query.windowEvents === 'string' && /^\d+$/.test(req.query.windowEvents) ? Math.max(50, parseInt(req.query.windowEvents, 10)) : undefined;
    const windowFrom = turns > 0 && replaySince === 0 ? await manager.replayWindowStart(session.id, turns, cap) : undefined;
    // A client gone during those reads must not be registered: its `close`
    // has fired already. registerClient removes the client when it closes later.
    if (isClosed(res)) return;

    // The replay reads older events from the store, so it is awaited: what
    // follows must arrive after it, not in the middle of the history.
    await session.sseInstrumentation.registerClient(session.id, res, {
      replaySince,
      replayFilter: () => true,
      replayStatus: () => session.status,
      replayState: () => session.replayState(),
      outline,
      ...(windowFrom ? { windowFrom } : {}),
    });

    // Re-read what the server keeps a copy of (a CLI chat's goal); a change arrives as an event.
    try { session.refreshOnOpen(); } catch { /* best effort */ }

    // Belt-and-suspenders: if this run is paused awaiting human input,
    // re-surface the pending request to this freshly-subscribed client.
    // The original `human_input_required` event fires only once and can
    // scroll out of the bounded replay buffer on a long run, so a
    // reconnect / late open would otherwise show a paused workflow with no
    // input form. Sourced from the authoritative pending-input map.
    // Emitted last so it wins over any stale state in the replayed history.
    const pendingInputEvent = manager.getPendingHumanInputEvent(session.id);
    if (pendingInputEvent) sendSSE(res, pendingInputEvent);
  });

  return router;
}
