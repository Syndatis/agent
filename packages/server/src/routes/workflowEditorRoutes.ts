import type { Request } from 'express';
import { Router } from 'express';

import type { SessionManager } from '../sessions/SessionManager.js';
import { initSSE } from '../types/external-agent.js';

import { requireAuth } from './auth.js';

/**
 * LLM-driven workflow editor. Mounted at /api/workflow-editor.
 *
 * The editor session owns a draft StateGraphConfig plus an LLMExecutor
 * primed with structured edit tools. Mutations come through either the
 * LLM (sendMessage → tool calls) or direct edits from the desktop
 * property editor (POST /:id/edits). All changes broadcast over SSE so
 * the visual graph stays in sync.
 */
export function createWorkflowEditorRouter(manager: SessionManager): Router {
  const router = Router();
  router.use(requireAuth);

  router.post('/', async (req, res, next) => {
    try {
      const { connectionId, baseWorkflowId, draftName } = req.body ?? {};
      if (!connectionId || typeof connectionId !== 'string') {
        res.status(400).json({ error: 'connectionId is required and must be a string.' });
        return;
      }
      const id = await manager.createWorkflowEditorSession({
        connectionId,
        baseWorkflowId: typeof baseWorkflowId === 'string' ? baseWorkflowId : undefined,
        draftName: typeof draftName === 'string' ? draftName : undefined,
      });
      const session = manager.getEditorSession(id);
      res.status(201).json({ id, snapshot: session?.getSnapshot() });
    } catch (err) {
      next(err);
    }
  });

  router.get('/:id', (req, res) => {
    const session = manager.getEditorSession(req.params.id);
    if (!session) {
      res.status(404).json({ error: `Editor session '${req.params.id}' not found.` });
      return;
    }
    res.status(200).json({ snapshot: session.getSnapshot() });
  });

  router.post('/:id/messages', (req, res) => {
    const session = manager.getEditorSession(req.params.id);
    if (!session) {
      res.status(404).json({ error: `Editor session '${req.params.id}' not found.` });
      return;
    }
    const { content } = req.body ?? {};
    if (!content || typeof content !== 'string') {
      res.status(400).json({ error: 'content must be a non-empty string.' });
      return;
    }
    void session.sendMessage(content).catch((err) => {
      console.warn(`[workflowEditorRoutes] sendMessage failed for ${session.id}:`, err);
    });
    res.status(202).json({ accepted: true });
  });

  router.post('/:id/edits', (req, res) => {
    const session = manager.getEditorSession(req.params.id);
    if (!session) {
      res.status(404).json({ error: `Editor session '${req.params.id}' not found.` });
      return;
    }
    const { tool, args } = req.body ?? {};
    if (!tool || typeof tool !== 'string') {
      res.status(400).json({ error: 'tool name is required.' });
      return;
    }
    try {
      const result = session.applyDirectEdit(tool, (args ?? {}) as Record<string, unknown>);
      res.status(result.success ? 200 : 400).json(result);
    } catch (err) {
      const message = err instanceof Error ? err.message : String(err);
      res.status(400).json({ error: message });
    }
  });

  router.post('/:id/draft', (req, res) => {
    const session = manager.getEditorSession(req.params.id);
    if (!session) {
      res.status(404).json({ error: `Editor session '${req.params.id}' not found.` });
      return;
    }
    const { config } = req.body ?? {};
    if (!config || typeof config !== 'object') {
      res.status(400).json({ error: 'config is required and must be an object.' });
      return;
    }
    session.setDraft(config);
    res.status(200).json({ snapshot: session.getSnapshot() });
  });

  router.post('/:id/save', async (req, res, next) => {
    try {
      const session = manager.getEditorSession(req.params.id);
      if (!session) {
        res.status(404).json({ error: `Editor session '${req.params.id}' not found.` });
        return;
      }
      const { id } = req.body ?? {};
      const { id: finalId, path: filePath } = await session.save(typeof id === 'string' ? id : undefined);
      res.status(200).json({ id: finalId, path: filePath, snapshot: session.getSnapshot() });
    } catch (err) {
      next(err);
    }
  });

  router.post('/:id/test-run', async (req, res, next) => {
    try {
      const session = manager.getEditorSession(req.params.id);
      if (!session) {
        res.status(404).json({ error: `Editor session '${req.params.id}' not found.` });
        return;
      }
      const { params, title, connectionId, model, effort } = req.body ?? {};
      const sessionId = await manager.testRunEditorDraft(req.params.id, {
        params: params && typeof params === 'object' ? (params as Record<string, unknown>) : undefined,
        title: typeof title === 'string' ? title : undefined,
        connectionId: typeof connectionId === 'string' ? connectionId : undefined,
        model, effort,
      });
      res.status(201).json({ sessionId });
    } catch (err) {
      next(err);
    }
  });

  router.delete('/:id', async (req, res) => {
    const ok = await manager.deleteEditorSession(req.params.id);
    if (!ok) {
      res.status(404).json({ error: `Editor session '${req.params.id}' not found.` });
      return;
    }
    res.status(204).end();
  });

  router.get('/:id/stream', (req: Request, res) => {
    const editorSessionId = typeof req.params.id === 'string' ? req.params.id : req.params.id[0];
    const session = manager.getEditorSession(editorSessionId);
    if (!session) {
      res.status(404).json({ error: `Editor session '${editorSessionId}' not found.` });
      return;
    }
    initSSE(res);

    const history = session.sseInstrumentation.getRecentEvents(1000);
    for (const event of history) {
      res.write(`data: ${JSON.stringify(event)}\n\n`);
    }
    session.sseInstrumentation.registerClient(session.id, res);

    const onClose = () => {
      session.sseInstrumentation.unregisterClient(session.id, res);
    };
    req.on('close', onClose);
    res.on('close', onClose);
  });

  return router;
}
