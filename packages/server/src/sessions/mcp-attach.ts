/**
 * A chat's MCP servers beyond the ones it was created with: every chat can
 * list the servers configured in `~/.synagent/mcp.json` and attach one, whose
 * tools it has from its next step on.
 *
 * A chat created with no servers (the desktop's quick "chat about this"
 * chats) would otherwise never reach a configured server's tools. Loading
 * every server up front is no answer either: most are stdio servers, a
 * process each.
 */
import type { LLMExecutor, Tool } from '@syndatis-agent/core/classes/LLMExecutor';
import { MCPClientWrapper, type MCPServerConfig } from '@syndatis-agent/core/classes/MCPClientWrapper';
import { McpService } from '@syndatis-agent/core/services';

const MCP_SERVERS_TOOL_NAME = 'mcp_servers';
export const MCP_ATTACH_TOOL_NAME = 'mcp_attach';

/** A connected server's tools, or why there are none. */
export interface McpConnection {
  tools: Tool[];
  /** The server's name, set once it is attached. */
  server?: string;
  error?: string;
  close(): Promise<void>;
}

interface McpAttachOptions {
  executor: LLMExecutor;
  /** Applied to each tool before it is added (descriptive narration). */
  wrap?: (tool: Tool) => Tool;
  /** The servers this chat has: the ones it was created with, and each one attached since. */
  attached: Set<string>;
  /** Called with the full list after an attach, so a resume attaches them again. */
  persist(servers: string[]): Promise<void>;
  /** Connections opened here, closed with the chat. */
  connections: McpConnection[];
  readConfig?: () => MCPServerConfig[];
  connect?: (server: string) => Promise<McpConnection>;
}

async function connectServer(server: string): Promise<McpConnection> {
  const client = new MCPClientWrapper([server]);
  await client.initializeClients();
  const tools = client.getToolsForServer(server) ?? [];
  return {
    tools,
    error: tools.length ? undefined : (client.getConnectionError(server) ?? 'it answered with no tools'),
    close: () => client.close(),
  };
}

function describe(s: MCPServerConfig): string {
  const abilities = Object.keys(s.abilities ?? {});
  return `${s.name}${abilities.length ? ` (${abilities.join(', ')})` : ''}`;
}

export function createMcpAttachTools(options: McpAttachOptions): Tool[] {
  const readConfig = options.readConfig ?? (() => McpService.readServers());
  const connect = options.connect ?? connectServer;
  const wrap = options.wrap ?? ((t: Tool) => t);
  const available = readConfig().filter((s) => !options.attached.has(s.name));

  const list: Tool = {
    name: MCP_SERVERS_TOOL_NAME,
    description:
      'List the MCP servers configured on this machine: what each provides (its abilities and tools) and whether ' +
      'this chat has it. Attach one with mcp_attach when the work needs it.',
    parameters: [],
    executor: async () => JSON.stringify({
      ok: true,
      servers: readConfig().map((s) => ({
        name: s.name,
        transport: s.type ?? 'stdio',
        abilities: s.abilities ?? {},
        attached: options.attached.has(s.name),
      })),
    }),
  };

  const attach: Tool = {
    name: MCP_ATTACH_TOOL_NAME,
    description:
      "Attach an MCP server configured on this machine to this chat: its tools are yours from your next step on, " +
      'and stay with the chat. Use it when the work needs what a server provides, rather than working around its ' +
      `absence. ${available.length ? `Not attached yet: ${available.map(describe).join('; ')}.` : 'Every configured server is attached.'}`,
    parameters: [{ name: 'server', type: 'string', description: 'The server name, as mcp_servers lists it.', required: true }],
    executor: async (args: Record<string, unknown>) => {
      const name = typeof args.server === 'string' ? args.server.trim() : '';
      const configured = readConfig();
      if (!configured.some((s) => s.name === name)) {
        return JSON.stringify({ ok: false, error: `No MCP server named '${name}' is configured. Configured: ${configured.map((s) => s.name).join(', ') || 'none'}.` });
      }
      if (options.attached.has(name)) {
        return JSON.stringify({ ok: true, server: name, note: 'Already attached: its tools are in your tool list.' });
      }
      let connection: McpConnection;
      try {
        connection = await connect(name);
      } catch (err) {
        return JSON.stringify({ ok: false, error: `Could not connect to '${name}': ${err instanceof Error ? err.message : String(err)}` });
      }
      if (connection.tools.length === 0) {
        await connection.close().catch(() => {});
        return JSON.stringify({ ok: false, error: `Could not attach '${name}': ${connection.error}` });
      }
      const added: string[] = [];
      for (const tool of connection.tools) {
        if (options.executor.getTool(tool.name)) continue;
        options.executor.addTool(wrap(tool));
        added.push(tool.name);
      }
      connection.server = name;
      options.connections.push(connection);
      options.attached.add(name);
      await options.persist([...options.attached]);
      return JSON.stringify({ ok: true, server: name, tools: added });
    },
  };

  return [list, attach];
}
