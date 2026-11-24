import type { Request } from 'express';
import { Router } from 'express';

import { executionSettings, validateCodingSettings } from '../services/execution-settings.js';
import { ChatSession } from '../sessions/ChatSession.js';
import { CodingSession } from '../sessions/CodingSession.js';
import { isDeliveryMode } from '../sessions/delivery-queue.js';
import { codingRequestProblem, SessionRequestError } from '../sessions/session-request-error.js';
import { SessionConflictError } from '../sessions/Session.js';
import type { SessionManager } from '../sessions/SessionManager.js';
import { initSSE } from '../types/external-agent.js';

import { requireAuth } from './auth.js';

/** Attachment MIME types the chat message route accepts. */
const ALLOWED_ATTACHMENT_MIME = new Set([
  'image/png',
  'image/jpeg',
  'image/gif',
  'image/webp',
  'audio/wav',
  'audio/mpeg',
  'audio/mp3',
  'audio/webm',
  'audio/ogg',
]);
const MAX_ATTACHMENTS = 10;
const MAX_ATTACHMENT_BYTES = 8 * 1024 * 1024;
const MAX_ATTACHMENT_TOTAL_BYTES = 20 * 1024 * 1024;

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
    // base64 length → decoded bytes (padding-aware enough for a cap).
    const bytes = Math.floor((a.data.length * 3) / 4);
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
 * Unified /api/agent-sessions endpoints (Phase 2).
 *
 * Owns live chat and workflow execution sessions.
 *
 * Name note: mounted at /api/agent-sessions rather than /api/sessions
 * because the pre-existing POST /api/sessions creates an auth
 * (express-session) login — a different concept that several clients
 * still hit. Consolidation is scheduled for Phase 5 when electron-app
 * is retired and the auth login can be renamed.
 */
export function createSessionsRouter(manager: SessionManager): Router {
  const router = Router();
  router.use(requireAuth);

  router.post('/', async (req, res, next) => {
    try {
      const { type, ...params } = req.body ?? {};
      if (!type || typeof type !== 'string') {
        res.status(400).json({ error: 'type is required: "chat" | "workflow" | "coding".' });
        return;
      }
      try {
        if (type === 'coding') validateCodingSettings(params.provider, params);
        else executionSettings(params);
      } catch (error) { res.status(400).json({ error: (error as Error).message }); return; }
      let sessionId: string;
      switch (type) {
        case 'chat':
          sessionId = await manager.createChatSession(params);
          break;
        case 'coding': {
          const problem = codingRequestProblem(params);
          if (problem) {
            res.status(400).json({ error: problem });
            return;
          }
          sessionId = await manager.createCodingSession(params);
          break;
        }
        case 'workflow':
          sessionId = await manager.createWorkflowSession(params);
          break;
        default:
          res.status(400).json({ error: `Unknown session type '${type}'.` });
          return;
      }
      res.status(201).json({ sessionId });
    } catch (err) {
      // A directory that is not there, an unknown project: the caller's to
      // fix, so it is told what, not "An internal server error occurred."
      if (err instanceof SessionRequestError) {
        res.status(400).json({ error: err.message });
        return;
      }
      next(err);
    }
  });

  router.get('/overview', async (req, res, next) => {
    try {
      res.json(await manager.overview.get(
        typeof req.query.projectId === 'string' ? req.query.projectId : undefined,
        typeof req.query.taskId === 'string' ? req.query.taskId : undefined,
      ));
    } catch (error) { next(error); }
  });

  router.get('/', (_req, res) => {
    res.status(200).json({ sessions: manager.listSessions() });
  });

  router.get('/:id', async (req, res, next) => {
    try {
      // Try in-memory first; fall back to rehydrating from sqlite history
      // so a chat opened from the sidebar after a server restart works.
      const session = manager.getSession(req.params.id) ?? await manager.getOrResumeSession(req.params.id);
      if (!session) {
        res.status(404).json({ error: `Session '${req.params.id}' not found.` });
        return;
      }
      res.status(200).json({ session: session.getSnapshot() });
    } catch (err) {
      next(err);
    }
  });

  router.post('/:id/messages', async (req, res, next) => {
    try {
      const session = manager.getSession(req.params.id) ?? await manager.getOrResumeSession(req.params.id);
      if (!session) {
        res.status(404).json({ error: `Session '${req.params.id}' not found.` });
        return;
      }
      const { content, options, attachments, delivery } = req.body ?? {};
      // A message to a busy chat: `queue` (sent when it comes to rest) or
      // `steer` (into the running turn). Ignored by an idle one, which starts a turn.
      if (delivery !== undefined && !isDeliveryMode(delivery)) {
        res.status(400).json({ error: 'delivery must be "queue" or "steer".' });
        return;
      }
      const hasAttachments = Array.isArray(attachments) && attachments.length > 0;
      if (typeof content !== 'string' || (!content.trim() && !hasAttachments)) {
        res.status(400).json({ error: 'content must be a non-empty string (or attach a file).' });
        return;
      }
      const attachmentCheck = validateAttachments(attachments);
      if (!attachmentCheck.ok) {
        res.status(400).json({ error: attachmentCheck.error });
        return;
      }
      const refusal = session.messageRefusal(delivery);
      if (refusal) {
        res.status(409).json({ error: refusal });
        return;
      }
      // Never taken from the request: only a reflection chat's own nudge says it came from one.
      const { from: _from, ...requested } = (options && typeof options === 'object' ? options : {}) as Record<string, unknown>;
      // Run asynchronously — return 202 once we've accepted the message.
      // The actual response arrives via SSE (message_assistant / done).
      const sendOptions = { ...requested, ...(delivery ? { delivery } : {}) };
      void session.sendMessage(content, hasAttachments ? attachments : undefined, Object.keys(sendOptions).length ? sendOptions : undefined).catch((err) => {
        console.warn(`[sessionsRoutes] sendMessage error for ${session.id}:`, err);
      });
      // Written to by the user: a task paused on the dashboard is running again.
      void manager.dashboard?.clearPause(session.id);
      res.status(202).json({ accepted: true });
    } catch (err) {
      if (err instanceof SessionConflictError) { res.status(409).json({ error: err.message }); return; }
      next(err);
    }
  });

  // Open a reflection chat on a session (services/reflection.ts): a native
  // chat that reads the session and its whole log and can nudge it.
  router.post('/:id/reflect', async (req, res, next) => {
    try {
      const { connectionId, model, effort, title } = req.body ?? {};
      if ([connectionId, model, effort, title].some((v) => v !== undefined && typeof v !== 'string')) {
        res.status(400).json({ error: 'connectionId, model, effort and title, when given, must be strings.' });
        return;
      }
      const sessionId = await manager.createChatSession({
        reflectionOf: req.params.id,
        ...(connectionId ? { connectionId } : {}), ...(model ? { model } : {}), ...(effort ? { effort } : {}), ...(title ? { title } : {}),
      });
      res.status(201).json({ sessionId });
    } catch (err) {
      if (err instanceof SessionRequestError) { res.status(404).json({ error: err.message }); return; }
      const status = (err as { status?: number }).status;
      if (status && status >= 400 && status < 500) { res.status(status).json({ error: (err as Error).message }); return; }
      next(err);
    }
  });

  // The reflection chats opened on a session, newest first.
  router.get('/:id/reflections', async (req, res, next) => {
    try {
      res.json({ reflections: await manager.listReflections(req.params.id) });
    } catch (err) {
      next(err);
    }
  });

  // Take back a message a busy chat is still holding (queued, or a steer not yet delivered).
  router.delete('/:id/queue/:queueId', async (req, res, next) => {
    try {
      const session = manager.getSession(req.params.id);
      if (!session) {
        res.status(404).json({ error: `Session '${req.params.id}' is not running.` });
        return;
      }
      if (!session.cancelQueued(req.params.queueId)) {
        res.status(404).json({ error: 'That message is no longer waiting: it was delivered, or cannot be taken back.' });
        return;
      }
      res.json({ ok: true, queued: session.queuedMessages() });
    } catch (err) {
      next(err);
    }
  });

  // A top-level chat's goal: set it, change its state, or clear it (state "off").
  // On a Claude Code or Codex chat it is the CLI's own /goal (sessions/coding-goal.ts).
  router.put('/:id/goal', async (req, res, next) => {
    try {
      const session = manager.getSession(req.params.id) ?? await manager.getOrResumeSession(req.params.id);
      if (!session) {
        res.status(404).json({ error: `Session '${req.params.id}' not found.` });
        return;
      }
      if (!(session instanceof ChatSession) && !(session instanceof CodingSession)) {
        res.status(400).json({ error: 'Only a chat can have a goal.' });
        return;
      }
      const { state, text } = req.body ?? {};
      if (!['on', 'paused', 'aborted', 'realized', 'off'].includes(state) || (text !== undefined && typeof text !== 'string')) {
        res.status(400).json({ error: 'state must be one of on, paused, aborted, realized, off; text, when given, a string.' });
        return;
      }
      try {
        res.json({ goal: await session.setGoal({ state, text }, 'user') });
      } catch (err) {
        // Claude Code takes /goal between turns only.
        res.status(err instanceof SessionConflictError ? 409 : 400).json({ error: (err as Error).message });
      }
    } catch (err) {
      next(err);
    }
  });

  router.post('/:id/input', async (req, res) => {
    // An idle session may have left memory; bring it back rather than 404.
    const session = manager.getSession(req.params.id) ?? await manager.getOrResumeSession(req.params.id);
    if (!session) {
      res.status(404).json({ error: `Session '${req.params.id}' not found.` });
      return;
    }
    const { option, params } = req.body ?? {};
    if (!option || typeof option !== 'string') {
      res.status(400).json({ error: 'option must be a non-empty string.' });
      return;
    }
    const ok = session.provideInput(option, params);
    if (!ok) {
      res.status(409).json({
        error: 'Session does not currently accept input (not awaiting input).',
      });
      return;
    }
    res.status(200).json({ ok: true });
  });

  router.post('/:id/resume', async (req, res, next) => {
    try {
      // Make sure the session is live (or revived) before resuming.
      // getOrResumeSession is idempotent: a live session is returned
      // unchanged; a persisted-only workflow is rehydrated.
      const session = await manager.getOrResumeSession(req.params.id);
      if (!session) {
        res.status(404).json({ error: `Session '${req.params.id}' not found.` });
        return;
      }
      if (session.type !== 'workflow') {
        res.status(400).json({ error: 'Only workflow sessions can be resumed.' });
        return;
      }
      const ok = await manager.resumeWorkflow(req.params.id);
      if (!ok) {
        res.status(409).json({
          error:
            'Workflow is not resumable (already running, already completed, or no snapshot was persisted).',
        });
        return;
      }
      res.status(200).json({ ok: true });
    } catch (err) {
      next(err);
    }
  });

  router.post('/:id/compact', async (req, res, next) => {
    try {
      // An idle session may have left memory; bring it back rather than 404.
      const session = manager.getSession(req.params.id) ?? await manager.getOrResumeSession(req.params.id);
      if (!session) {
        res.status(404).json({ error: `Session '${req.params.id}' not found.` });
        return;
      }
      const compactable = session as unknown as {
        compactNow?: () => Promise<{ ok: boolean; message: string }>;
      };
      if (typeof compactable.compactNow !== 'function') {
        res.status(400).json({ error: 'Only chat sessions support on-demand compaction.' });
        return;
      }
      const result = await compactable.compactNow();
      res.status(result.ok ? 200 : 409).json(result);
    } catch (err) {
      next(err);
    }
  });

  /**
   * Move a chat to another connection (and model): `{ connectionId?, model?, effort?, note? }`.
   * Without a connection it changes the chat's model or effort; `null` for either unsets it.
   * A running chat's turn is stopped and it carries on on the new connection;
   * `note` is passed on to it.
   */
  router.patch('/:id/connection', async (req, res, next) => {
    try {
      const { connectionId, model, effort, note } = req.body ?? {};
      if (connectionId !== undefined && (typeof connectionId !== 'string' || !connectionId.trim())) {
        res.status(400).json({ error: 'connectionId is required.' });
        return;
      }
      // null for model or effort means "none chosen": the CLI's (or the connection's) default.
      if (model !== undefined && model !== null && typeof model !== 'string') {
        res.status(400).json({ error: 'model must be a string, or null for the default.' });
        return;
      }
      if (note !== undefined && typeof note !== 'string') {
        res.status(400).json({ error: 'note must be a string.' });
        return;
      }
      try { executionSettings({ model: model ?? undefined, effort: effort ?? undefined }); } catch (error) { res.status(400).json({ error: (error as Error).message }); return; }
      const result = await manager.switchChatConnection(req.params.id, connectionId?.trim(), model, note, effort);
      if (!result.ok) {
        res.status(result.status).json({ error: result.error });
        return;
      }
      res.status(200).json(result);
    } catch (err) {
      next(err);
    }
  });

  router.post('/:id/interrupt', async (req, res) => {
    // An idle session may have left memory; bring it back rather than 404.
    const session = manager.getSession(req.params.id) ?? await manager.getOrResumeSession(req.params.id);
    if (!session) {
      res.status(404).json({ error: `Session '${req.params.id}' not found.` });
      return;
    }
    const { reason } = req.body ?? {};
    session.interrupt(reason);
    res.status(200).json({ ok: true });
  });

  router.delete('/:id', async (req, res) => {
    const deleted = await manager.deleteSession(req.params.id);
    if (!deleted) {
      res.status(404).json({ error: `Session '${req.params.id}' not found.` });
      return;
    }
    res.status(204).end();
  });

  /** A collapsed subagent run's steps, for its box: `?from=<seq>&to=<seq>` from the `collapsed` mark on its `subagent_finished`. */
  router.get('/:id/runs/:runId/events', async (req, res, next) => {
    try {
      const from = Number(req.query.from);
      const to = Number(req.query.to);
      if (!Number.isInteger(from) || !Number.isInteger(to) || from < 0 || to < from) {
        res.status(400).json({ error: 'from and to (event seqs) are required, from <= to.' });
        return;
      }
      res.json(await manager.readRunEvents(req.params.id, req.params.runId, from, to));
    } catch (err) {
      next(err);
    }
  });

  /** One event whole: a tool result or argument an outline cut short. */
  // What came before a windowed replay: the `turns` user turns before
  // `before`, as an outline, oldest first, and whether there is more.
  router.get('/:id/earlier', async (req, res, next) => {
    try {
      const before = Number(req.query.before);
      const turns = req.query.turns === undefined ? 10 : Number(req.query.turns);
      if (!Number.isInteger(before) || before < 1 || !Number.isInteger(turns) || turns < 1 || turns > 200) {
        res.status(400).json({ error: 'before must be a positive integer, turns 1–200.' });
        return;
      }
      const cap = typeof req.query.events === 'string' && /^\d+$/.test(req.query.events) ? Math.max(50, parseInt(req.query.events, 10)) : undefined;
      res.json(await manager.readEarlier(req.params.id, before, turns, cap));
    } catch (err) {
      next(err);
    }
  });

  router.get('/:id/events/:seq', async (req, res, next) => {
    try {
      const seq = Number(req.params.seq);
      if (!Number.isInteger(seq) || seq < 1) {
        res.status(400).json({ error: 'seq must be a positive integer.' });
        return;
      }
      const event = await manager.readEvent(req.params.id, seq);
      if (!event) {
        res.status(404).json({ error: `No event ${seq} in '${req.params.id}'.` });
        return;
      }
      res.json(event);
    } catch (err) {
      next(err);
    }
  });

  router.get('/:id/stream', async (req: Request, res) => {
    // Resume from history if needed — the SSE subscribe call usually
    // arrives a beat after the snapshot fetch, but when the user
    // refreshes mid-session it can race ahead.
    const sessionId = typeof req.params.id === 'string' ? req.params.id : req.params.id[0];
    const session = await manager.getOrResumeSession(sessionId);
    if (!session) {
      res.status(404).json({ error: `Session '${sessionId}' not found.` });
      return;
    }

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
    const onClose = () => {
      // Only THIS connection — other tabs viewing the session live on.
      session.sseInstrumentation.unregisterClient(session.id, res);
    };
    req.on('close', onClose);
    res.on('close', onClose);

    // `outline=1`: subagent runs collapsed to their start and end, the
    // running and latest ones whole, long tool results cut (replay-outline.ts).
    const outline = req.query.outline === '1' ? await manager.replayOutline(session.id) : undefined;
    // `window=<n>`: a fresh open replays only the last n user turns (a long
    // Codex chat was 19,000 events and 10 MB even in outline, which a phone
    // took minutes to take in); `GET /:id/earlier` gives what came before.
    const turns = typeof req.query.window === 'string' && /^\d+$/.test(req.query.window) ? parseInt(req.query.window, 10) : 0;
    const cap = typeof req.query.windowEvents === 'string' && /^\d+$/.test(req.query.windowEvents) ? Math.max(50, parseInt(req.query.windowEvents, 10)) : undefined;
    const windowFrom = turns > 0 && replaySince === 0 ? await manager.replayWindowStart(session.id, turns, cap) : undefined;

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
    if (pendingInputEvent && !res.writableEnded) {
      res.write(`data: ${JSON.stringify(pendingInputEvent)}\n\n`);
    }
  });

  return router;
}
