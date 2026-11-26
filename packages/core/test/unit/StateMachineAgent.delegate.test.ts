/**
 * Tests for the built-in `delegate` tool wired through
 * `skill:delegate`. The bug these guard against is silent state
 * corruption: a delegate tool that shares the parent's executor must
 * snapshot+restore tools, system prompt, and message history around
 * the child's run, otherwise the parent's next LLM tick sees the
 * child's leftover state and the run wedges.
 */

import { describe, test, expect } from 'vitest';

import {
  createDelegateTools,
  type DelegateContext,
} from '../../src/agents/workflow-delegate';
import BaseLLMExecutor from '../../src/classes/BaseLLMExecutor';
import type { Response, Tool, ToolCallMessage } from '../../src/classes/LLMExecutor';

function toolText(result: Awaited<ReturnType<Tool['executor']>>): string {
  return typeof result === 'string' ? result : result.content;
}

class TestExecutor extends BaseLLMExecutor {
  async execute(_prompt: string): Promise<Response> {
    // Required by the abstract base; not exercised in these tests.
    return { content: 'unused' };
  }
}

/**
 * Helper: a child-style routine that wipes the executor like a real
 * StateMachineAgent would (clearTools / clearMessages / overwrite the
 * system prompt). We stand in for the full StateBasedAgentFactory
 * machinery so the test stays focused on the snapshot/restore
 * contract.
 */
function makeWipingSpawn(executor: TestExecutor): DelegateContext['spawn'] {
  return async () => {
    executor.clearTools();
    executor.clearMessages();
    executor.setSystemPrompt('CHILD SYSTEM PROMPT');
    executor.addTool({
      name: 'child_tool',
      description: 'belongs to the child',
      parameters: [],
      executor: async () => 'child',
    });
    executor.addMessage({ role: 'assistant', content: 'child trace' });
    return { ok: true, output: { report: 'r' } };
  };
}

describe('workflow-delegate — basic tool surface', () => {
  test('returns empty list when state lacks skill:delegate', () => {
    const ctx: DelegateContext = {
      catalogue: [{ id: 'x', name: 'X' }],
      spawn: async () => ({ ok: true, output: {} }),
    };
    expect(createDelegateTools(ctx, ['file:read'])).toHaveLength(0);
  });

  test('returns empty list when catalogue is empty even with the ability', () => {
    const ctx: DelegateContext = { catalogue: [], spawn: async () => ({ ok: true, output: {} }) };
    expect(createDelegateTools(ctx, ['skill:delegate'])).toHaveLength(0);
  });

  test('returns empty list when context is null', () => {
    expect(createDelegateTools(null, ['skill:delegate'])).toHaveLength(0);
  });

  test('renders catalogue with input/output contracts in description', () => {
    const ctx: DelegateContext = {
      catalogue: [
        {
          id: 'researcher',
          name: 'File Researcher',
          description: 'extracts info',
          inputParameters: [
            { name: 'filePath', type: 'string', description: 'path', required: true },
            { name: 'topic', type: 'string', required: false },
          ],
          outputParameters: [{ name: 'report', type: 'string' }],
        },
      ],
      spawn: async () => ({ ok: true, output: {} }),
    };
    const [tool] = createDelegateTools(ctx, ['skill:delegate']);
    expect(tool.name).toBe('delegate');
    // The compact renderer omits the catalogue entry's `name` field
    // (only id, short description, and the in/out one-liner make it
    // into the description) — keeps the budget under OpenAI's 1024-
    // char tool-description cap. The id, the per-param shape, and
    // the required marker (`*`) are the contract surface we
    // assert on.
    const description = tool.description ?? '';
    expect(description).toContain('researcher');
    expect(description).toContain('extracts info');
    expect(description).toContain('filePath:str*');
    expect(description).toContain('report:str');
    // Stay within OpenAI's hard limit — regression guard.
    expect(description.length).toBeLessThanOrEqual(1024);
  });

  test('rejects workflows not in the catalogue whitelist', async () => {
    const ctx: DelegateContext = {
      catalogue: [{ id: 'allowed', name: 'A' }],
      spawn: async () => ({ ok: true, output: {} }),
    };
    const [tool] = createDelegateTools(ctx, ['skill:delegate']);
    const result = JSON.parse(toolText(await tool.executor({ workflow: 'forbidden', inputs: {} })));
    expect(result.ok).toBe(false);
    expect(result.error).toContain("'forbidden'");
    expect(result.error).toContain('allowed');
  });

  test('passes valid input through to spawn and returns its result verbatim', async () => {
    let captured: { id?: string; inputs?: Record<string, unknown> } = {};
    const ctx: DelegateContext = {
      catalogue: [{ id: 'researcher', name: 'R' }],
      spawn: async (id, inputs) => {
        captured = { id, inputs };
        return { ok: true, output: { report: 'hello' } };
      },
    };
    const [tool] = createDelegateTools(ctx, ['skill:delegate']);
    const result = JSON.parse(
      toolText(await tool.executor({ workflow: 'researcher', inputs: { filePath: '/a/b.ts' } })),
    );
    expect(captured.id).toBe('researcher');
    expect(captured.inputs).toEqual({ filePath: '/a/b.ts' });
    expect(result).toEqual({ ok: true, output: { report: 'hello' } });
  });

  test('reads `inputs` sent as a JSON string, and refuses one that is not an object', async () => {
    let captured: Record<string, unknown> | null = null;
    const ctx: DelegateContext = {
      catalogue: [{ id: 'r', name: 'R' }],
      spawn: async (_id, inputs) => {
        captured = inputs;
        return { ok: true, output: {} };
      },
    };
    const [tool] = createDelegateTools(ctx, ['skill:delegate']);
    await tool.executor({ workflow: 'r', inputs: '{"query":"q"}' });
    expect(captured).toEqual({ query: 'q' });

    captured = null;
    const refused = JSON.parse(String(await tool.executor({ workflow: 'r', inputs: 'not-an-object' })));
    expect(refused.ok).toBe(false);
    expect(captured).toBeNull();

    await tool.executor({ workflow: 'r' });
    expect(captured).toEqual({});
  });

  test('surfaces a thrown spawn error as ok=false', async () => {
    const ctx: DelegateContext = {
      catalogue: [{ id: 'r', name: 'R' }],
      spawn: async () => {
        throw new Error('child blew up');
      },
    };
    const [tool] = createDelegateTools(ctx, ['skill:delegate']);
    const result = JSON.parse(toolText(await tool.executor({ workflow: 'r', inputs: {} })));
    expect(result.ok).toBe(false);
    expect(result.error).toContain('child blew up');
  });
});

describe('workflow-delegate — executor isolation invariant', () => {
  // This test documents the snapshot/restore contract enforced by
  // StateBasedAgentFactory.buildDelegateContext (the `finally` block
  // that re-mounts the parent's tools/messages/system prompt). The
  // unit-level guarantee here is just that the helper's executor APIs
  // are reversible — full integration coverage of the snapshot+
  // restore wiring lives in the integration suite.
  test('captured tool list survives a wipe-and-restore cycle', () => {
    const executor = new TestExecutor();
    const parentTool: Tool = {
      name: 'parent_tool',
      description: 'parent only',
      parameters: [],
      executor: async () => 'parent',
    };
    executor.addTool(parentTool);
    executor.setSystemPrompt('PARENT SYSTEM PROMPT');
    const userMsg: ToolCallMessage = {
      role: 'assistant',
      tool_calls: [{ id: 'c1', name: 'noop', arguments: {} }],
    };
    executor.addMessage(userMsg);

    // Snapshot exactly the way buildDelegateContext does.
    const savedTools = executor.listTools();
    const savedSystemPrompt = executor.getSystemPrompt();
    const savedMessages = executor.getMessages().slice();

    // Child clobbers everything.
    executor.clearTools();
    executor.clearMessages();
    executor.setSystemPrompt('CHILD SYSTEM PROMPT');
    executor.addTool({
      name: 'child_tool',
      description: 'child',
      parameters: [],
      executor: async () => 'child',
    });
    executor.addMessage({ role: 'assistant', content: 'child trace' });

    // Mid-flight: parent's state is gone.
    expect(executor.listTools().map((t) => t.name)).toEqual(['child_tool']);
    expect(executor.getSystemPrompt()).toBe('CHILD SYSTEM PROMPT');
    expect(executor.getMessages()).toHaveLength(1);

    // Restore (the finally block).
    executor.clearTools();
    for (const t of savedTools) executor.addTool(t);
    executor.setSystemPrompt(savedSystemPrompt ?? '');
    executor.clearMessages();
    for (const m of savedMessages) executor.addMessage(m);

    // Parent state is back, byte-for-byte.
    expect(executor.listTools().map((t) => t.name)).toEqual(['parent_tool']);
    expect(executor.getSystemPrompt()).toBe('PARENT SYSTEM PROMPT');
    expect(executor.getMessages()).toHaveLength(1);
    expect(executor.getMessages()[0]).toBe(userMsg);
  });

  test('snapshot is taken by-value, not by-reference (mutation safety)', () => {
    const executor = new TestExecutor();
    executor.addTool({
      name: 'parent_tool',
      description: '',
      parameters: [],
      executor: async () => '',
    });
    const savedTools = executor.listTools();
    // Child mutates: clearTools wipes the executor's internal map.
    executor.clearTools();
    // The captured snapshot must NOT be empty — the test guards
    // against the implementer using a live reference to the
    // executor's tool map.
    expect(savedTools.map((t) => t.name)).toEqual(['parent_tool']);
  });

  // Smoke check that the `makeWipingSpawn` helper does what we'd
  // expect a real child to do, so the integration-shaped scenarios
  // above mean what they look like they mean.
  test('makeWipingSpawn helper actually wipes the executor', async () => {
    const executor = new TestExecutor();
    executor.addTool({
      name: 'parent_tool',
      description: '',
      parameters: [],
      executor: async () => '',
    });
    const spawn = makeWipingSpawn(executor);
    await spawn('any', {});
    expect(executor.listTools().map((t) => t.name)).toEqual(['child_tool']);
    expect(executor.getSystemPrompt()).toBe('CHILD SYSTEM PROMPT');
  });
});
