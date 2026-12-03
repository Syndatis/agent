import { ConnectionService } from '@syndatis-agent/core/services';
import { isAgentProvider, type ConnectionConfig } from '@syndatis-agent/core/types/connection';
import type { AgentAuthStatus } from '@syndatis-agent/session-view';
import { Router } from 'express';

import { badRequest, notFound } from '../server/http-error.js';
import { getAgentAuth, invalidateAgentAuth } from '../services/agent/status.js';
import { keyUpdate, withoutKey, withStoredKey } from '../services/connection-keys.js';

import { requireAuth } from './auth.js';
import { handle, mountRegistryRoutes } from './registry-router.js';

/** What the form's "Check" button says: the reason when the check failed, never "signed in" for an agent that takes a key. */
function agentCheckMessage(auth: AgentAuthStatus): string {
  if (auth.provider === 'mistral-agents') return auth.authenticated ? 'The Mistral API key is set and the helper can start.' : auth.error ?? 'No Mistral API key.';
  return auth.authenticated ? 'The CLI is signed in.' : auth.error ?? 'The CLI is not signed in.';
}

/**
 * A Mistral Agents key lives on its connection, and the status page remembers
 * its answer for a while: a saved, changed or deleted connection must not be
 * answered with what was true before.
 */
const forgetAgentAuth = () => invalidateAgentAuth('mistral-agents');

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
      // The user asked, so look now; a Mistral Agents check reads the key the form holds, which is not on file yet for a new connection.
      const auth = await getAgentAuth(config.provider, { fresh: true, apiKey: config.apiKey });
      res.status(200).json({ success: auth.authenticated, response: agentCheckMessage(auth), auth, modalities: await ConnectionService.probeModalities(config) });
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
    create: async (body) => {
      const connection = withoutKey(await ConnectionService.createConnection(await withStoredKey(body as unknown as ConnectionConfig)));
      forgetAgentAuth();
      return { connection };
    },
    get: async (id) => {
      const connection = await ConnectionService.getConnection(id);
      return connection ? { connection: withoutKey(connection) } : null;
    },
    update: async (id, body) => {
      const connection = await ConnectionService.updateConnection(id, await keyUpdate(id, body as Partial<ConnectionConfig>));
      forgetAgentAuth();
      return connection ? { connection: withoutKey(connection) } : null;
    },
    remove: async (id) => {
      const removed = await ConnectionService.deleteConnection(id);
      forgetAgentAuth();
      return removed;
    },
    duplicate: async (id, newName) => {
      const connection = await ConnectionService.duplicateConnection(id, newName as string | undefined);
      forgetAgentAuth();
      return connection ? { connection: withoutKey(connection) } : null;
    },
    importJson: async (json) => {
      const connection = withoutKey(await ConnectionService.importConnection(json));
      forgetAgentAuth();
      return { connection };
    },
    exportJson: (id) => ConnectionService.exportConnection(id),
  });

  /** Activate or deactivate a connection without deleting it: `{ active: boolean }`. */
  router.put('/:id/active', handle(async (req, res) => {
    const active = (req.body ?? {}).active;
    if (typeof active !== 'boolean') throw badRequest('active (boolean) is required.');
    const connection = await ConnectionService.setConnectionActive(req.params.id as string, active);
    forgetAgentAuth();
    if (!connection) throw notFound(`Connection '${req.params.id}' not found.`);
    res.status(200).json({ connection: withoutKey(connection) });
  }));

  return router;
}
