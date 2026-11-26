import { ConnectionService } from '@syndatis-agent/core/services';
import { isAgentProvider, type ConnectionConfig } from '@syndatis-agent/core/types/connection';
import { Router } from 'express';

import { badRequest, notFound } from '../server/http-error.js';
import { getAgentAuth } from '../services/agent/status.js';
import { keyUpdate, withoutKey, withStoredKey } from '../services/connection-keys.js';

import { requireAuth } from './auth.js';
import { handle, mountRegistryRoutes } from './registry-router.js';

/**
 * Connection CRUD. Mounted at /api/connections.
 *
 * Saved API keys go out as a placeholder (`services/connection-keys.ts`),
 * which every route here reads back as "the key on file"; export keeps the
 * key. Ordering note: specific paths (/test, /default) must precede /:id
 * routes so Express does not treat them as ids.
 */
export function createConnectionsRouter(): Router {
  const router = Router();
  router.use(requireAuth);

  router.post('/test', handle(async (req, res) => {
    const body: unknown = req.body;
    if (!body || typeof body !== 'object') throw badRequest('Connection data is required and must be an object.');
    const config = await withStoredKey(body as ConnectionConfig);
    if (isAgentProvider(config.provider)) {
      const auth = await getAgentAuth(config.provider);
      res.status(200).json({ success: auth.authenticated, response: auth.authenticated ? 'The CLI is signed in.' : 'The CLI is not signed in.', auth, modalities: await ConnectionService.probeModalities(config) });
      return;
    }
    res.status(200).json(await ConnectionService.testConnection(config));
  }));

  // Default-connection selection (the "starred" connection the server uses
  // for housekeeping generation — titles, iterative progress narration).
  // Declared before `/:id` so "default" is never parsed as an id.
  router.get('/default', (_req, res) => {
    res.status(200).json({ id: ConnectionService.getDefaultConnectionId() ?? null });
  });

  router.put('/default', handle(async (req, res) => {
    const { id } = req.body ?? {};
    if (id !== null && typeof id !== 'string') throw badRequest('Body must be { id: string | null }.');
    await ConnectionService.setDefaultConnectionId(id ?? null);
    res.status(200).json({ id: ConnectionService.getDefaultConnectionId() ?? null });
  }));

  // The default native connection: what workflows, personas and one-shot
  // requests run on. Chosen apart from the star, which may be a CLI
  // connection. `effectiveId` and `source` say what is used when nothing
  // usable is chosen.
  router.get('/default-native', async (_req, res) => {
    const { chosenId, effectiveId, source } = await ConnectionService.resolveDefaultNative();
    res.status(200).json({ id: chosenId, effectiveId, source });
  });

  router.put('/default-native', handle(async (req, res) => {
    const { id } = req.body ?? {};
    if (id !== null && typeof id !== 'string') throw badRequest('Body must be { id: string | null }.');
    await ConnectionService.setDefaultNativeConnectionId(id ?? null);
    const { chosenId, effectiveId, source } = await ConnectionService.resolveDefaultNative();
    res.status(200).json({ id: chosenId, effectiveId, source });
  }));

  mountRegistryRoutes(router, {
    noun: 'Connection',
    list: async () => ({ connections: (await ConnectionService.listConnections()).map((c) => withoutKey(c)) }),
    create: async (body) => ({
      connection: withoutKey(await ConnectionService.createConnection(await withStoredKey(body as unknown as ConnectionConfig))),
    }),
    get: async (id) => {
      const connection = await ConnectionService.getConnection(id);
      return connection ? { connection: withoutKey(connection) } : null;
    },
    update: async (id, body) => {
      const connection = await ConnectionService.updateConnection(id, await keyUpdate(id, body as Partial<ConnectionConfig>));
      return connection ? { connection: withoutKey(connection) } : null;
    },
    remove: (id) => ConnectionService.deleteConnection(id),
    duplicate: async (id, newName) => {
      const connection = await ConnectionService.duplicateConnection(id, newName as string | undefined);
      return connection ? { connection: withoutKey(connection) } : null;
    },
    importJson: async (json) => ({ connection: withoutKey(await ConnectionService.importConnection(json)) }),
    exportJson: (id) => ConnectionService.exportConnection(id),
  });

  /** Activate or deactivate a connection without deleting it: `{ active: boolean }`. */
  router.put('/:id/active', handle(async (req, res) => {
    const active = (req.body ?? {}).active;
    if (typeof active !== 'boolean') throw badRequest('active (boolean) is required.');
    const connection = await ConnectionService.setConnectionActive(req.params.id as string, active);
    if (!connection) throw notFound(`Connection '${req.params.id}' not found.`);
    res.status(200).json({ connection: withoutKey(connection) });
  }));

  return router;
}
