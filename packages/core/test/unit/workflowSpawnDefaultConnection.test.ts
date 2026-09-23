/**
 * A workflow launched from a persona must receive the persona's connection
 * as its default. A `parallel: true` Foreach sizes its batches from that
 * connection's `maxParallel`; without it, it silently ran one element at a
 * time — measured on a 260-source internet-researcher run that took 2.9 h on
 * a connection allowing three at once.
 */
import { afterEach, describe, expect, it, vi } from 'vitest';

import { StateBasedAgentFactory } from '../../src/agents/StateBasedAgentFactory.js';
import { spawnWorkflowOnExecutor } from '../../src/agents/workflow-spawn.js';
import { createWorkflowTools } from '../../src/agents/workflow-tools.js';
import type { ConnectionConfig } from '../../src/types/connection.js';
import type { StateGraphConfig } from '../../src/types/state-machine.js';

const CONN: ConnectionConfig = { id: 'persona-conn', name: 'Persona', provider: 'openai-compatible', maxParallel: 3 };

const GRAPH: StateGraphConfig = {
  name: 'sweep',
  version: '1.0.0',
  initialState: 'done',
  states: [{ type: 'End', name: 'done', description: 'terminal' } as StateGraphConfig['states'][number]],
};

/** Just enough of an executor for the spawn path to snapshot and restore. */
function fakeExecutor(): any {
  return {
    listTools: () => [],
    getSystemPrompt: () => 'parent prompt',
    getMessages: () => [],
    getName: () => 'parent',
    clearTools: () => {},
    addTool: () => {},
    setSystemPrompt: () => {},
    clearMessages: () => {},
    addMessage: () => {},
    setName: () => {},
  };
}

/** Capture the options the child agent is created with; run it as a no-op. */
function spyOnChildCreation() {
  return vi.spyOn(StateBasedAgentFactory.prototype, 'createAgent').mockImplementation(
    () =>
      ({
        execute: async () => ({ content: 'swept' }),
        getStateParameters: () => new Map(),
        requestInterrupt: () => {},
      }) as any,
  );
}

afterEach(() => {
  vi.restoreAllMocks();
});

describe('a spawned workflow’s default connection', () => {
  it('reaches the child agent through spawnWorkflowOnExecutor', async () => {
    const spy = spyOnChildCreation();
    const result = await spawnWorkflowOnExecutor(fakeExecutor(), GRAPH, {}, { defaultConnection: CONN });
    expect(result.ok).toBe(true);
    expect(spy.mock.calls[0][1]).toMatchObject({ defaultConnection: CONN });
  });

  it('reaches it through a persona’s workflow tool, the in-process path', async () => {
    const spy = spyOnChildCreation();
    const [tool] = createWorkflowTools([{ workflowId: 'sweep', config: GRAPH, pinnedParams: {} }], {
      executor: fakeExecutor(),
      defaultConnection: CONN,
    });
    const out = JSON.parse(String(await tool.executor({})));
    expect(out.ok).toBe(true);
    expect(spy.mock.calls[0][1]).toMatchObject({ defaultConnection: CONN });
  });

  it('is absent, as before, when the caller has none', async () => {
    const spy = spyOnChildCreation();
    await spawnWorkflowOnExecutor(fakeExecutor(), GRAPH, {});
    expect(spy.mock.calls[0][1].defaultConnection).toBeUndefined();
  });
});
