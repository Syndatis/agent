import { MCPClientWrapper } from '@syndatis-agent/core/classes/MCPClientWrapper';
import { McpService } from '@syndatis-agent/core/services';
import { Router } from 'express';

import { requireAuth } from './auth.js';

/**
 * MCP server CRUD. Mounted at /api/mcp-servers.
 *
 * Parity with electron-app ipcHandlers.ts `mcp:*` handlers. The `:test`
 * endpoint connects to the proposed server — spawning a stdio one, or
 * reaching an http / sse one — completes the MCP handshake and lists its
 * tools, without persisting the configuration. A connection that fails is a
 * 502 carrying the reason: before, the wrapper swallowed it and the answer
 * was `ok: true` with zero tools.
 */
export function createMcpServersRouter(): Router {
  const router = Router();
  router.use(requireAuth);

  router.post('/test', async (req, res, next) => {
    try {
      const config = req.body;
      const validation = McpService.validateServerConfig(config);
      if (!validation.isValid) {
        res.status(400).json({ error: validation.errors.join(', ') });
        return;
      }
      const name = String(config.name);
      const wrapper = new MCPClientWrapper([name]);
      try {
        await wrapper.initializeClientsFromConfig({
          servers: [{
            name,
            type: config.type,
            command: typeof config.command === 'string' ? config.command : undefined,
            args: Array.isArray(config.args) ? config.args : [],
            env: config.env && typeof config.env === 'object' ? config.env : undefined,
            url: typeof config.url === 'string' ? config.url : undefined,
            headers: config.headers && typeof config.headers === 'object' ? config.headers : undefined,
          }],
        });
        const tools = wrapper.getToolsForServer(name);
        if (!tools) {
          res.status(502).json({
            ok: false,
            error: wrapper.getConnectionError(name) ?? `Could not connect to MCP server '${name}'.`,
          });
          return;
        }
        res.status(200).json({
          ok: true,
          toolCount: tools.length,
          transport: wrapper.getTransportKind(name),
        });
      } finally {
        await wrapper.close();
      }
    } catch (err) {
      next(err);
    }
  });

  router.get('/', async (_req, res, next) => {
    try {
      const servers = await McpService.listServers();
      res.status(200).json({ servers });
    } catch (err) {
      next(err);
    }
  });

  router.post('/', async (req, res, next) => {
    try {
      const config = req.body;
      if (!config || typeof config !== 'object') {
        res.status(400).json({ error: 'Server data is required and must be an object.' });
        return;
      }
      const server = await McpService.createServer(config);
      res.status(201).json({ server });
    } catch (err) {
      next(err);
    }
  });

  router.post('/:name/duplicate', async (req, res, next) => {
    try {
      const { newName } = req.body ?? {};
      const server = await McpService.duplicateServer(req.params.name, newName);
      if (!server) {
        res.status(404).json({ error: `MCP server '${req.params.name}' not found.` });
        return;
      }
      res.status(201).json({ server });
    } catch (err) {
      next(err);
    }
  });

  router.get('/:name', async (req, res, next) => {
    try {
      const server = await McpService.getServer(req.params.name);
      if (!server) {
        res.status(404).json({ error: `MCP server '${req.params.name}' not found.` });
        return;
      }
      res.status(200).json({ server });
    } catch (err) {
      next(err);
    }
  });

  router.put('/:name', async (req, res, next) => {
    try {
      const updates = req.body;
      if (!updates || typeof updates !== 'object') {
        res.status(400).json({ error: 'Updates body is required and must be an object.' });
        return;
      }
      const server = await McpService.updateServer(req.params.name, updates);
      if (!server) {
        res.status(404).json({ error: `MCP server '${req.params.name}' not found.` });
        return;
      }
      res.status(200).json({ server });
    } catch (err) {
      next(err);
    }
  });

  router.delete('/:name', async (req, res, next) => {
    try {
      const deleted = await McpService.deleteServer(req.params.name);
      if (!deleted) {
        res.status(404).json({ error: `MCP server '${req.params.name}' not found.` });
        return;
      }
      res.status(204).end();
    } catch (err) {
      next(err);
    }
  });

  return router;
}
