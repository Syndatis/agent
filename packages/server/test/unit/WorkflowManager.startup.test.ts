import { beforeEach, describe, expect, test, vi } from 'vitest';

const mcp = vi.hoisted(() => ({
  initialize: vi.fn(async () => undefined),
  close: vi.fn(async () => undefined),
  constructor: vi.fn(),
}));

vi.mock('@syndatis-agent/core/classes/MCPClientWrapper', () => ({
  MCPClientWrapper: vi.fn(function MockMcpWrapper(names: string[]) {
    mcp.constructor(names);
    return {
      initializeClients: mcp.initialize,
      close: mcp.close,
    };
  }),
}));

import { WorkflowManager } from '../../src/services/WorkflowManager.js';

describe('WorkflowManager startup failures', () => {
  beforeEach(() => {
    vi.clearAllMocks();
  });

  test('rejects with the real setup error, leaves no ghost execution, and closes MCP clients', async () => {
    const manager = new WorkflowManager({ provider: 'openai' });
    const internals = manager as unknown as {
      loadWorkflowConfig: (path: string) => Promise<unknown>;
      selectMcpServersForAbilities: (abilities: Set<string>) => Promise<string[]>;
      createExecutor: () => Promise<never>;
      executions: Map<string, unknown>;
    };
    vi.spyOn(internals, 'loadWorkflowConfig').mockResolvedValue({
      name: 'startup-test',
      initialState: 'work',
      states: [{ name: 'work', type: 'llm', abilities: ['file:read'], transitions: [] }],
    });
    vi.spyOn(internals, 'selectMcpServersForAbilities').mockResolvedValue(['files']);
    vi.spyOn(internals, 'createExecutor').mockRejectedValue(new Error('connection configuration is invalid'));

    await expect(manager.startWorkflow('broken.json', {})).rejects.toThrow(
      'connection configuration is invalid',
    );
    expect(mcp.constructor).toHaveBeenCalledWith(['files']);
    expect(mcp.initialize).toHaveBeenCalledOnce();
    expect(mcp.close).toHaveBeenCalledOnce();
    expect(internals.executions.size).toBe(0);
  });
});
