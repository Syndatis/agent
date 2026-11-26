/**
 * A chat has one tool per name: an MCP server whose tool has a plugin tool's
 * name (`find_symbol`) must not add it twice when the chat is rebuilt, since
 * gateways refuse a request with a duplicate tool name.
 */
import { ConnectionService } from '@syndatis-agent/core/services';

import { SessionManager } from '../../../src/sessions/SessionManager.js';

const tool = (name: string, from: string) => ({ name, description: from, parameters: [], executor: async () => from });

vi.mock('@syndatis-agent/core/services', () => ({
  ConnectionService: { getConnection: vi.fn(), createExecutor: vi.fn(), getDefaultConnectionId: vi.fn() },
  ConnectionInactiveError: class extends Error {},
  McpService: { readServers: () => [] },
  getWorkspaceRegistry: () => ({
    resolveScope: (scope?: { projectId?: string; taskId?: string }) => ({ projectId: scope?.projectId ?? 'general', taskId: scope?.taskId ?? 'general:default' }),
    getProject: (id: string) => ({ id, name: id }),
    getTask: (id: string) => ({ id, name: id }),
  }),
}));

vi.mock('@syndatis-agent/core/plugins', () => ({
  getNativePluginLoader: async () => ({
    getToolsForPlugin: (name: string) => (name === 'code-structure' ? [tool('find_symbol', 'plugin'), tool('list_symbols', 'plugin')] : undefined),
  }),
}));

vi.mock('@syndatis-agent/core/classes/MCPClientWrapper', () => ({
  MCPClientWrapper: class {
    async initializeClients() {}
    getToolsForServer(name: string) {
      return name === 'Serena' ? [tool('find_symbol', 'serena'), tool('search_for_pattern', 'serena')] : undefined;
    }
    async close() {}
  },
}));

const MockedConn = ConnectionService as unknown as Record<string, ReturnType<typeof vi.fn>>;

test("a built-in plugin's tool and an MCP server's of the same name make one tool, the plugin's", async () => {
  const tools = new Map<string, { description: string }>();
  const names: string[] = [];
  MockedConn.getConnection.mockResolvedValue({ id: 'c', provider: 'openai', model: 'm' });
  MockedConn.createExecutor.mockResolvedValue({
    setSystemPrompt: vi.fn(), setModel: vi.fn(), setParams: vi.fn(), getMessages: vi.fn(() => []), interrupt: vi.fn(),
    setInstrumentation: vi.fn(), setAutoPerformTool: vi.fn(),
    addTool: vi.fn((t: { name: string; description: string }) => { names.push(t.name); tools.set(t.name, t); }),
    getTool: vi.fn((name: string) => tools.get(name)),
  });
  const store = { write: vi.fn(), appendEvents: vi.fn(), readEvents: vi.fn(async () => []), readEventTail: vi.fn(async () => []), readEventsOfTypes: vi.fn(async () => []) };
  await new SessionManager({ getExecutionStatus: vi.fn() } as never, store as never).createChatSession({
    connectionId: 'c', nativePlugins: ['code-structure'], mcpServers: ['Serena'],
  });
  expect(names.filter((n) => n === 'find_symbol')).toHaveLength(1);
  expect(tools.get('find_symbol')?.description).toBe('plugin');
  expect(names).toEqual(expect.arrayContaining(['list_symbols', 'search_for_pattern']));
});
