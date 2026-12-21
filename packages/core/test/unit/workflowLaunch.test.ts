import { afterEach, beforeEach, describe, expect, test, vi } from 'vitest';

import { mcpServersForWorkflow, persistentMemoryKeyFor, workflowAbilities, workflowIdOf, workflowUsesAbilities } from '../../src/agents/workflow-launch.js';
import { McpService } from '../../src/services/McpService.js';
import { WorkflowMemoryStore } from '../../src/services/WorkflowMemoryStore.js';

/**
 * A workflow's persistent memory is keyed by its registry id. Memory an
 * earlier version stored under the workflow's name is carried over once, so
 * renaming the key leaves nothing behind.
 */
describe('persistent memory key', () => {
  let files: Map<string, Record<string, string>>;
  beforeEach(() => {
    files = new Map();
    vi.spyOn(WorkflowMemoryStore, 'load').mockImplementation(async (key) => ({ ...(files.get(key) ?? {}) }));
    vi.spyOn(WorkflowMemoryStore, 'save').mockImplementation(async (key, obj) => { files.set(key, { ...obj }); });
  });
  afterEach(() => vi.restoreAllMocks());

  const memory = { scope: 'workflow' as const };

  test('the id is the registry id, a file\'s own id, or its file name', () => {
    expect(workflowIdOf({}, 'code-review')).toBe('code-review');
    expect(workflowIdOf({ id: 'reviewer' }, '/work/workflows/other.json')).toBe('reviewer');
    expect(workflowIdOf({}, '/work/workflows/other.json')).toBe('other');
  });

  test('memory under the old name-based key is copied to the id key once', async () => {
    files.set(WorkflowMemoryStore.computeKey('Code Review', memory)!, { finding: 'kept' });
    const key = await persistentMemoryKeyFor({ name: 'Code Review', persistentMemory: memory }, 'code-review', undefined);
    expect(key).toBe('code-review');
    expect(files.get('code-review')).toEqual({ finding: 'kept' });

    // The id key has memory of its own now: an older name copy never overwrites it.
    files.set('code-review', { finding: 'newer' });
    await persistentMemoryKeyFor({ name: 'Code Review', persistentMemory: memory }, 'code-review', undefined);
    expect(files.get('code-review')).toEqual({ finding: 'newer' });
  });

  test('a workflow whose name is its id copies nothing', async () => {
    await persistentMemoryKeyFor({ name: 'code-review', persistentMemory: memory }, 'code-review', undefined);
    expect(WorkflowMemoryStore.save).not.toHaveBeenCalled();
  });

  test('a project-scoped key needs a project directory', async () => {
    expect(await persistentMemoryKeyFor({ name: 'x', persistentMemory: { scope: 'workflow+project' } }, 'x', undefined)).toBeUndefined();
    expect(await persistentMemoryKeyFor({ name: 'X', persistentMemory: { scope: 'workflow+project' } }, 'x', '/work/project')).toMatch(/^x__[0-9a-f]{12}$/);
  });
});

describe('the MCP servers a run brings up', () => {
  afterEach(() => vi.restoreAllMocks());

  const config = {
    states: [
      { name: 'read', abilities: ['file:read'] },
      { name: 'council', agents: [{ abilities: ['internet:fetch'] }] },
    ],
  };

  test('abilities come from the states and from a ParallelSubagents state\'s agents', () => {
    expect([...workflowAbilities(config)].sort()).toEqual(['file:read', 'internet:fetch']);
    expect(workflowUsesAbilities(config)).toBe(true);
    expect(workflowUsesAbilities({ states: [{ name: 'plain' }] })).toBe(false);
    // Abilities only a ParallelSubagents agent declares still bring servers up.
    expect(workflowUsesAbilities({ states: [{ name: 'council', agents: [{ abilities: ['internet:fetch'] }] }] })).toBe(true);
  });

  test('servers serving a used ability, or declaring none, are picked; the connection\'s own list wins', () => {
    vi.spyOn(McpService, 'readServers').mockReturnValue([
      { name: 'files', abilities: { 'file:read': ['fs_read'] } },
      { name: 'web', abilities: { 'internet:fetch': ['fetch'] } },
      { name: 'gpu', abilities: { 'gpu:profile': ['profile'] } },
      { name: 'legacy' },
    ] as never);
    expect(mcpServersForWorkflow(config)).toEqual(['files', 'web', 'legacy']);
    expect(mcpServersForWorkflow(config, ['pinned'])).toEqual(['pinned']);
    expect(mcpServersForWorkflow({ states: [{ name: 'plain' }] }, ['pinned'])).toEqual([]);
  });

  test('skips MCP servers that require code:activate-project unless the workflow requests it', async () => {
    vi.spyOn(McpService, 'readServers').mockReturnValue([
      { name: 'Serena', abilities: { 'code:activate-project': ['activate_project'], 'file:search': ['search_for_pattern'] } },
      { name: 'plain-search', abilities: { 'file:search': ['grep'] } },
    ] as never);

    expect(mcpServersForWorkflow({ states: [{ name: 'review', abilities: ['file:search'] }] })).toEqual(['plain-search']);
    expect(mcpServersForWorkflow({ states: [{ name: 'review', abilities: ['file:search', 'code:activate-project'] }] }))
      .toEqual(['Serena', 'plain-search']);

    const { AbilityRegistry } = await import('../../src/abilities/AbilityRegistry.js');
    const registry = new AbilityRegistry();
    registry.registerServerAbilities('Serena', [
      { ability: 'code:activate-project', tools: ['activate_project'] },
      { ability: 'file:search', tools: ['search_for_pattern'] },
    ]);
    const noop = async () => 'ok';
    registry.registerTool({ name: 'activate_project', description: '', parameters: [], executor: noop }, 'Serena', ['code:activate-project']);
    registry.registerTool({ name: 'search_for_pattern', description: '', parameters: [], executor: noop }, 'Serena', ['file:search']);
    registry.registerTool({ name: 'fs_grep', description: '', parameters: [], executor: noop }, 'file-system', ['file:search']);

    expect(registry.getToolsForAbilities(['file:search']).map((t) => t.tool.name)).toEqual(['fs_grep']);
    expect(registry.getToolsForAbilities(['file:search', 'code:activate-project']).map((t) => t.tool.name).sort())
      .toEqual(['activate_project', 'fs_grep', 'search_for_pattern']);
  });
});
