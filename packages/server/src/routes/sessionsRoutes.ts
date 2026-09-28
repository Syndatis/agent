import type { Request } from 'express';
import { Router } from 'express';

import { executionSettings, validateCodingSettings } from '../services/execution-settings.js';
import { SessionConflictError } from '../sessions/Session.js';
import type { SessionManager } from '../sessions/SessionManager.js';
import { initSSE } from '../types/external-agent.js';

import { requireAuth } from './auth.js';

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
        case 'coding':
          if (!['claude-code', 'codex'].includes(params.provider)
            || typeof params.projectDirectory !== 'string' || !params.projectDirectory.trim()
            || (params.access !== undefined && !['read-only', 'workspace-write'].includes(params.access))
            || ['projectId', 'taskId', 'model', 'title'].some((key) => params[key] !== undefined && typeof params[key] !== 'string')) {
            res.status(400).json({ error: 'A coding provider, absolute projectDirectory, and valid access are required; optional fields must be strings.' });
            return;
          }
          sessionId = await manager.createCodingSession(params);
          break;
        case 'workflow':
          sessionId = await manager.createWorkflowSession(params);
          break;
        default:
          res.status(400).json({ error: `Unknown session type '${type}'.` });
          return;
      }
      res.status(201).json({ sessionId });
    } catch (err) {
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
      const { content, options } = req.body ?? {};
      if (typeof content !== 'string' || !content.trim()) {
        res.status(400).json({ error: 'content must be a non-empty string.' });
        return;
      }
      if (session.status === 'running' || session.status === 'waiting-input') {
        res.status(409).json({ error: 'Session is busy or awaiting input.' });
        return;
      }
      // Run asynchronously — return 202 once we've accepted the message.
      // The actual response arrives via SSE (message_assistant / done).
      void session.sendMessage(content, options).catch((err) => {
        console.warn(`[sessionsRoutes] sendMessage error for ${session.id}:`, err);
      });
      res.status(202).json({ accepted: true });
    } catch (err) {
      if (err instanceof SessionConflictError) { res.status(409).json({ error: err.message }); return; }
      next(err);
    }
  });

  router.post('/:id/input', (req, res) => {
    const session = manager.getSession(req.params.id);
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
      const session = manager.getSession(req.params.id);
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

  router.post('/:id/interrupt', (req, res) => {
    const session = manager.getSession(req.params.id);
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
    session.sseInstrumentation.registerClient(session.id, res, {
      replaySince,
      replayFilter: () => true,
    });

    // Belt-and-suspenders: if this run is paused awaiting human input,
    // re-surface the pending request to this freshly-subscribed client.
    // The original `human_input_required` event fires only once and can
    // scroll out of the bounded replay buffer on a long run, so a
    // reconnect / late open would otherwise show a paused workflow with no
    // input form. Sourced from the authoritative pending-input map.
    // Emitted last so it wins over any stale state in the replayed history.
    const pendingInputEvent = manager.getPendingHumanInputEvent(session.id);
    if (pendingInputEvent) {
      res.write(`data: ${JSON.stringify(pendingInputEvent)}\n\n`);
    }

    const onClose = () => {
      // Only THIS connection — other tabs viewing the session live on.
      session.sseInstrumentation.unregisterClient(session.id, res);
    };
    req.on('close', onClose);
    res.on('close', onClose);
  });

  return router;
}
