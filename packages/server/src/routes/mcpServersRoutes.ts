import { MCPClientWrapper } from '@syndatis-agent/core/classes/MCPClientWrapper';
import { McpService } from '@syndatis-agent/core/services';
import { Router } from 'express';

import { badRequest } from '../server/http-error.js';
import { withoutSecrets, withStoredSecrets } from '../services/mcp-secrets.js';

import { requireAuth } from './auth.js';
import { handle, mountRegistryRoutes } from './registry-router.js';

type NewServer = Parameters<typeof McpService.createServer>[0];
type ServerUpdates = Parameters<typeof McpService.updateServer>[1];

/**
 * MCP server CRUD. Mounted at /api/mcp-servers; an entry is named by its
 * `name`. The `/test` endpoint connects to the proposed server (spawning a
 * stdio one, or reaching an http / sse one), completes the MCP handshake
 * and lists its tools, without saving the configuration. A connection that
 * fails is a 502 carrying the reason. `env` and `headers` values go out as
 * placeholders and come back as the values on file (services/mcp-secrets.ts).
 */
export function createMcpServersRouter(): Router {
  const router = Router();
  router.use(requireAuth);

  router.post('/test', handle(async (req, res) => {
    const config = await withStoredSecrets(req.body ?? {});
    const validation = McpService.validateServerConfig(config);
    if (!validation.isValid) throw badRequest(validation.errors.join(', '));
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
      res.status(200).json({ ok: true, toolCount: tools.length, transport: wrapper.getTransportKind(name) });
    } finally {
      await wrapper.close();
    }
  }));

  mountRegistryRoutes(router, {
    noun: 'MCP server',
    list: async () => ({ servers: (await McpService.listServers()).map((s) => withoutSecrets(s)) }),
    create: async (body) => ({
      server: withoutSecrets(await McpService.createServer(await withStoredSecrets(body) as unknown as NewServer)),
    }),
    get: async (name) => {
      const server = await McpService.getServer(name);
      return server ? { server: withoutSecrets(server) } : null;
    },
    update: async (name, body) => {
      const server = await McpService.updateServer(name, await withStoredSecrets(body) as ServerUpdates);
      return server ? { server: withoutSecrets(server) } : null;
    },
    remove: (name) => McpService.deleteServer(name),
    duplicate: async (name, newName) => {
      const server = await McpService.duplicateServer(name, newName as string | undefined);
      return server ? { server: withoutSecrets(server) } : null;
    },
  });

  return router;
}
