import { getNativePluginLoader } from '@syndatis-agent/core/plugins';
import { Router } from 'express';

import { requireAuth } from './auth.js';

/**
 * Native plugin discovery. Mounted at /api/plugins.
 *
 * Returns lightweight manifests for the in-process plugins that are
 * loaded in this server. Clients (the desktop launcher, the CLI)
 * use this list to let the user attach plugin tools to a chat
 * session, mirroring how /api/mcp-servers powers MCP selection.
 */
export function createPluginsRouter(): Router {
  const router = Router();
  router.use(requireAuth);

  router.get('/', async (_req, res, next) => {
    try {
      const loader = await getNativePluginLoader();
      res.status(200).json({ plugins: loader.listPlugins() });
    } catch (err) {
      next(err);
    }
  });

  return router;
}
