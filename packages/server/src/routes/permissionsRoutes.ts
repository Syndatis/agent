import { ConnectionService } from '@syndatis-agent/core/services';
import { isAgentProvider } from '@syndatis-agent/core/types/connection';
import { permissionAssistantPrompt, validatePack, validateSettings } from '@syndatis-agent/permissions';
import { Router } from 'express';

import { initSSE, sendSSE } from '../server/sse.js';
import { nativePermissions, type NativePermissions } from '../services/NativePermissions.js';
import type { SessionManager } from '../sessions/SessionManager.js';

import { requireAuth } from './auth.js';

export function createPermissionsRouter(manager: Pick<SessionManager, 'createChatSession' | 'getOrResumeSession'>, permissions: NativePermissions = nativePermissions): Router {
  const router = Router();
  router.use(requireAuth);
  router.get('/', async (_req, res) => { res.json(await permissions.getSettings()); });
  router.put('/', async (req, res) => {
    // Only a refused setting is the caller's fault; a failed write (a full disk) goes to the last error handler.
    try { validateSettings(req.body); }
    catch (error) { res.status(400).json({ error: (error as Error).message }); return; }
    res.json(await permissions.saveSettings(req.body));
  });
  router.get('/pending', (_req, res) => { res.json(permissions.snapshot()); });
  router.post('/pending/:id', (req, res) => {
    if (typeof req.body?.allow !== 'boolean') { res.status(400).json({ error: 'allow must be a boolean.' }); return; }
    if (!permissions.decide(req.params.id as string, req.body.allow)) { res.status(409).json({ error: 'This approval is no longer pending.' }); return; }
    res.json({ ok: true });
  });
  router.get('/stream', (_req, res) => {
    initSSE(res);
    const send = (data: ReturnType<NativePermissions['snapshot']>) => { if (!sendSSE(res, { type: 'permission_approvals', data })) unsubscribe(); };
    const unsubscribe = permissions.subscribe(send);
    send(permissions.snapshot());
    res.on('close', unsubscribe);
  });
  router.post('/assistant', async (req, res) => {
    let pack: ReturnType<typeof validatePack>;
    try { pack = validatePack(req.body?.pack); }
    catch (error) { res.status(400).json({ error: (error as Error).message }); return; }
    const connectionId = typeof req.body?.connectionId === 'string' ? req.body.connectionId : await ConnectionService.getDefaultExecutorConnectionId();
    if (!connectionId) { res.status(400).json({ error: 'Configure a native text connection for the permission assistant.' }); return; }
    const connection = await ConnectionService.getConnection(connectionId);
    if (!connection || isAgentProvider(connection.provider)) { res.status(400).json({ error: 'The permission assistant needs a native text connection.' }); return; }
    const id = await manager.createChatSession({ connectionId, title: 'Permission assistant', systemPrompt: permissionAssistantPrompt(pack), nativePlugins: [], mcpServers: [], workflows: [] });
    res.status(201).json({ id });
  });
  router.get('/assistant/:id/draft', async (req, res) => {
    const session = await manager.getOrResumeSession(req.params.id as string);
    if (!session || session.type !== 'chat') { res.status(404).json({ error: 'Permission assistant chat not found.' }); return; }
    if (session.status === 'running' || session.status === 'waiting-input') { res.status(409).json({ error: 'Wait for the assistant to finish its draft.' }); return; }
    const blocks = [...(session.lastAssistantText() ?? '').matchAll(/```json\s*([\s\S]*?)```/g)];
    if (!blocks.length) { res.status(409).json({ error: 'Ask the assistant to show its complete final pack in a fenced json block.' }); return; }
    try { res.json({ pack: validatePack(JSON.parse(blocks[blocks.length - 1][1])), reviewRequired: true }); }
    catch { res.status(400).json({ error: 'The latest JSON draft is invalid. Ask the assistant to correct it.' }); }
  });
  return router;
}
