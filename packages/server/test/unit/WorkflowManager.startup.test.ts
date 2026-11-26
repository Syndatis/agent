import { McpService } from '@syndatis-agent/core/services';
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
      createExecutor: () => Promise<never>;
      executions: Map<string, unknown>;
    };
    vi.spyOn(internals, 'loadWorkflowConfig').mockResolvedValue({
      name: 'startup-test',
      initialState: 'work',
      states: [{ name: 'work', type: 'llm', abilities: ['file:read'], transitions: [] }],
    });
    vi.spyOn(McpService, 'readServers').mockReturnValue([{ name: 'files' }]);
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

describe('WorkflowManager renaming and re-filing', () => {
  test('a loaded run is re-filed in its row, its execution and its agent; a stored one in its row', async () => {
    const manager = new WorkflowManager({ provider: 'openai' });
    const store = { updateWorkflowStatus: vi.fn().mockResolvedValue(undefined) };
    manager.setSessionStore(store as never);
    const agent = { setWorkspaceScope: vi.fn() };
    const execution: Record<string, unknown> = { executionId: 'exec_live', agent, workspaceScope: { projectId: 'general', taskId: 'general:default' } };
    (manager as unknown as { executions: Map<string, unknown> }).executions.set('exec_live', execution);
    const scope = { projectId: 'proj-a', taskId: 'proj-a:default' };

    await manager.refileExecution('exec_live', scope);
    expect(store.updateWorkflowStatus).toHaveBeenCalledWith('exec_live', scope);
    expect(execution.workspaceScope).toEqual(scope);
    expect(agent.setWorkspaceScope).toHaveBeenCalledWith(scope);

    await manager.refileExecution('exec_stored', scope);
    expect(store.updateWorkflowStatus).toHaveBeenCalledWith('exec_stored', scope);
    await manager.renameExecution('exec_stored', 'Nightly review');
    expect(store.updateWorkflowStatus).toHaveBeenCalledWith('exec_stored', { title: 'Nightly review' });
  });
});
