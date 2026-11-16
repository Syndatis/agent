import { ConnectionService } from '@syndatis-agent/core/services';
import { isAgentProvider } from '@syndatis-agent/core/types/connection';
import { Router } from 'express';

import { getAgentAuth } from '../services/agent/status.js';

import { requireAuth } from './auth.js';

/**
 * Connection CRUD. Mounted at /api/connections.
 *
 * Parity with electron-app ipcHandlers.ts `connections:*` handlers.
 * Ordering note: specific paths (/test, /import) must precede /:id
 * routes so Express does not treat them as ids.
 */
export function createConnectionsRouter(): Router {
  const router = Router();
  router.use(requireAuth);

  router.post('/test', async (req, res, next) => {
    try {
      const config = req.body;
      if (!config || typeof config !== 'object') {
        res.status(400).json({ error: 'Connection data is required and must be an object.' });
        return;
      }
      if (isAgentProvider(config.provider)) {
        const auth = await getAgentAuth(config.provider);
        res.status(200).json({ success: auth.authenticated, response: auth.authenticated ? 'The CLI is signed in.' : 'The CLI is not signed in.', auth, modalities: await ConnectionService.probeModalities(config) });
        return;
      }
      const result = await ConnectionService.testConnection(config);
      res.status(200).json(result);
    } catch (err) {
      next(err);
    }
  });

  router.post('/import', async (req, res, next) => {
    try {
      const { json } = req.body ?? {};
      if (!json || typeof json !== 'string') {
        res.status(400).json({ error: 'Request body must be { json: string }.' });
        return;
      }
      const connection = await ConnectionService.importConnection(json);
      res.status(201).json({ connection });
    } catch (err) {
      next(err);
    }
  });

  // Default-connection selection (the "starred" connection the server uses
  // for housekeeping generation — titles, iterative progress narration).
  // Declared before `/:id` so "default" is never parsed as an id.
  router.get('/default', (_req, res) => {
    res.status(200).json({ id: ConnectionService.getDefaultConnectionId() ?? null });
  });

  router.put('/default', async (req, res, next) => {
    try {
      const { id } = req.body ?? {};
      if (id !== null && typeof id !== 'string') {
        res.status(400).json({ error: 'Body must be { id: string | null }.' });
        return;
      }
      await ConnectionService.setDefaultConnectionId(id ?? null);
      res.status(200).json({ id: ConnectionService.getDefaultConnectionId() ?? null });
    } catch (err) {
      next(err);
    }
  });

  // The default native connection: what workflows, personas and one-shot
  // requests run on. Chosen apart from the star, which may be a CLI
  // connection. `effectiveId` and `source` say what is used when nothing
  // usable is chosen.
  router.get('/default-native', async (_req, res, next) => {
    try {
      const { chosenId, effectiveId, source } = await ConnectionService.resolveDefaultNative();
      res.status(200).json({ id: chosenId, effectiveId, source });
    } catch (err) {
      next(err);
    }
  });

  router.put('/default-native', async (req, res, next) => {
    try {
      const { id } = req.body ?? {};
      if (id !== null && typeof id !== 'string') {
        res.status(400).json({ error: 'Body must be { id: string | null }.' });
        return;
      }
      await ConnectionService.setDefaultNativeConnectionId(id ?? null);
      const { chosenId, effectiveId, source } = await ConnectionService.resolveDefaultNative();
      res.status(200).json({ id: chosenId, effectiveId, source });
    } catch (err) {
      next(err);
    }
  });

  router.get('/', async (_req, res, next) => {
    try {
      const connections = await ConnectionService.listConnections();
      res.status(200).json({ connections });
    } catch (err) {
      next(err);
    }
  });

  router.post('/', async (req, res, next) => {
    try {
      const config = req.body;
      if (!config || typeof config !== 'object') {
        res.status(400).json({ error: 'Connection data is required and must be an object.' });
        return;
      }
      const connection = await ConnectionService.createConnection(config);
      res.status(201).json({ connection });
    } catch (err) {
      next(err);
    }
  });

  router.get('/:id/export', async (req, res, next) => {
    try {
      const json = await ConnectionService.exportConnection(req.params.id);
      res.status(200).json({ json });
    } catch (err) {
      next(err);
    }
  });

  router.post('/:id/duplicate', async (req, res, next) => {
    try {
      const { newName } = req.body ?? {};
      const connection = await ConnectionService.duplicateConnection(req.params.id, newName);
      if (!connection) {
        res.status(404).json({ error: `Connection '${req.params.id}' not found.` });
        return;
      }
      res.status(201).json({ connection });
    } catch (err) {
      next(err);
    }
  });

  router.get('/:id', async (req, res, next) => {
    try {
      const connection = await ConnectionService.getConnection(req.params.id);
      if (!connection) {
        res.status(404).json({ error: `Connection '${req.params.id}' not found.` });
        return;
      }
      res.status(200).json({ connection });
    } catch (err) {
      next(err);
    }
  });

  router.put('/:id', async (req, res, next) => {
    try {
      const updates = req.body;
      if (!updates || typeof updates !== 'object') {
        res.status(400).json({ error: 'Updates body is required and must be an object.' });
        return;
      }
      const connection = await ConnectionService.updateConnection(req.params.id, updates);
      if (!connection) {
        res.status(404).json({ error: `Connection '${req.params.id}' not found.` });
        return;
      }
      res.status(200).json({ connection });
    } catch (err) {
      next(err);
    }
  });

  /** Activate or deactivate a connection without deleting it: `{ active: boolean }`. */
  router.put('/:id/active', async (req, res, next) => {
    try {
      const active = (req.body ?? {}).active;
      if (typeof active !== 'boolean') {
        res.status(400).json({ error: 'active (boolean) is required.' });
        return;
      }
      const connection = await ConnectionService.setConnectionActive(req.params.id, active);
      if (!connection) {
        res.status(404).json({ error: `Connection '${req.params.id}' not found.` });
        return;
      }
      res.status(200).json({ connection });
    } catch (err) {
      next(err);
    }
  });

  router.delete('/:id', async (req, res, next) => {
    try {
      const deleted = await ConnectionService.deleteConnection(req.params.id);
      if (!deleted) {
        res.status(404).json({ error: `Connection '${req.params.id}' not found.` });
        return;
      }
      res.status(204).end();
    } catch (err) {
      next(err);
    }
  });

  return router;
}
