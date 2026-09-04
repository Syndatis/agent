import { ConnectionService, StateMachineGeneratorService } from '@syndatis-agent/core/services';
import { Router } from 'express';

import { requireAuth } from './auth.js';

/**
 * State-machine generation endpoints. Mounted at /api/state-machines.
 *
 * Parity with electron-app `state-machine:generate` IPC handler.
 * The existing service returns a full StateGraphConfig — we return it
 * verbatim under { config } so the client can hand it to the editor.
 */
export function createStateMachinesRouter(): Router {
  const router = Router();
  router.use(requireAuth);

  router.post('/generate', async (req, res, next) => {
    try {
      const { query, connectionId, mcpServers } = req.body ?? {};
      if (!query || typeof query !== 'string') {
        res.status(400).json({ error: 'query is required and must be a string.' });
        return;
      }
      if (!connectionId || typeof connectionId !== 'string') {
        res.status(400).json({ error: 'connectionId is required and must be a string.' });
        return;
      }
      if (mcpServers !== undefined && !Array.isArray(mcpServers)) {
        res.status(400).json({ error: 'mcpServers must be an array of strings if provided.' });
        return;
      }

      const connection = await ConnectionService.getConnection(connectionId);
      if (!connection) {
        res.status(404).json({ error: `Connection '${connectionId}' not found.` });
        return;
      }

      const config = await StateMachineGeneratorService.generateStateMachine(
        query,
        connection,
        mcpServers,
      );
      res.status(200).json({ config });
    } catch (err) {
      next(err);
    }
  });

  return router;
}
