import { ConnectionService } from '@syndatis-agent/core/services';
import { isAgentProvider } from '@syndatis-agent/core/types/connection';
import { Router } from 'express';

import { activeAgentLogin, cancelAgentLogin, getAgentLogin, startAgentLogin } from '../services/agent/login.js';
import { getAgentAuth } from '../services/agent/status.js';
import { getAgentUsage } from '../services/agent/usage.js';

import { requireAuth } from './auth.js';

export function createAgentConnectionsRouter(): Router {
  const router = Router();
  router.use(requireAuth);
  router.use('/:id/agent', async (req, res, next) => {
    try {
      const connection = await ConnectionService.getConnection(req.params.id);
      if (!connection) { res.status(404).json({ error: 'Connection not found.' }); return; }
      if (!isAgentProvider(connection.provider)) { res.status(400).json({ error: 'This is not a CLI connection.' }); return; }
      res.locals.agentProvider = connection.provider;
      next();
    } catch (error) { next(error); }
  });
  router.get('/:id/agent', async (req, res, next) => {
    try {
      const auth = await getAgentAuth(res.locals.agentProvider);
      const usage = req.query.usage === '1' ? await getAgentUsage(res.locals.agentProvider) : undefined;
      // A sign-in under way for this CLI goes with the status, so a panel
      // opened again can show its link and cancel it instead of starting another.
      const login = activeAgentLogin(res.locals.agentProvider);
      res.json({ auth, ...(usage ? { usage } : {}), ...(login ? { login } : {}) });
    } catch (error) { next(error); }
  });
  router.post('/:id/agent/login', async (_req, res, next) => {
    try { res.status(202).json({ login: await startAgentLogin(res.locals.agentProvider) }); } catch (error) { next(error); }
  });
  for (const method of ['get', 'delete'] as const) {
    router[method]('/:id/agent/login/:loginId', async (req, res, next) => {
      try {
        const login = getAgentLogin(req.params.loginId);
        if (!login || login.provider !== res.locals.agentProvider) { res.status(404).json({ error: 'Login not found.' }); return; }
        res.json({ login: method === 'delete' ? await cancelAgentLogin(login.id) : login });
      } catch (error) { next(error); }
    });
  }
  return router;
}
