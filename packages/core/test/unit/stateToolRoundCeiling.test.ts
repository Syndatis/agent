import { afterEach, describe, expect, it, vi } from 'vitest';

import StateMachineAgent, {
  AgentState,
  DEFAULT_STATE_TOOL_ROUND_LIMIT,
} from '../../src/agents/StateMachineAgent.js';
import BaseLLMExecutor from '../../src/classes/BaseLLMExecutor.js';
import type { Response } from '../../src/classes/LLMExecutor.js';
import { InstrumentationEventType, type InstrumentationEvent } from '../../src/lib/instrumentation.js';

type Turn = (executor: ScriptedExecutor) => Promise<Response>;

/** Plays one scripted turn per prompt and records the budget it was given. */
class ScriptedExecutor extends BaseLLMExecutor {
  readonly seen: Array<{ prompt: string; count: number; limit: number | null }> = [];
  constructor(private readonly turns: Turn[]) {
    super();
  }

  async execute(prompt: string): Promise<Response> {
    const { count, limit } = this.getAutoToolRoundState();
    this.seen.push({ prompt, count, limit });
    const turn = this.turns.shift();
    return turn ? turn(this) : { content: 'idle' };
  }

  /** Invoke a registered tool the way the provider loop would. */
  async callTool(name: string): Promise<Response> {
    const tool = this.tools.find((t) => t.name === name);
    if (!tool) throw new Error(`no tool '${name}' registered; have ${this.tools.map((t) => t.name).join(', ')}`);
    await tool.executor({});
    return { content: '', tool_calls: [{ id: name, name, arguments: {} }] };
  }
}

function states(): AgentState[] {
  return [
    { name: 'A', description: 'first', type: 'llm', tools: [], prompt: 'do A', transitions: [{ name: 'go', target: 'B', description: 'to B', visibleToLLM: true }] },
    { name: 'B', description: 'second', type: 'llm', tools: [], prompt: 'do B', transitions: [{ name: 'finish', target: 'end', description: 'end', visibleToLLM: true }] },
    { name: 'end', description: 'terminal', type: 'auto', tools: [], transitions: [] },
  ];
}

afterEach(() => { vi.restoreAllMocks(); });

describe('tool-round ceiling per state visit', () => {
  it('starts the count over when a new state is entered', async () => {
    const executor = new ScriptedExecutor([
      async (e) => {
        // Pretend state A burnt seven rounds before transitioning.
        e.restoreAutoToolRoundState({ limit: e.getAutoToolRoundState().limit, count: 7 });
        return e.callTool('go');
      },
      async (e) => e.callTool('finish'),
    ]);
    const agent = new StateMachineAgent(states(), 'A', 10, [], executor, 'T');

    await agent.execute({});

    expect(agent.getCurrentState()).toBe('end');
    expect(executor.seen.map((s) => [s.prompt, s.count])).toEqual([['do A', 0], ['do B', 0]]);
  });

  it('defaults to a fixed per-state backstop rather than the workflow iteration count', () => {
    const executor = new ScriptedExecutor([]);
    new StateMachineAgent(states(), 'A', 10, [], executor, 'T');
    expect(executor.getAutoToolRoundState().limit).toBe(DEFAULT_STATE_TOOL_ROUND_LIMIT);
  });

  it('honours an explicit ceiling, including none at all', () => {
    const bounded = new ScriptedExecutor([]);
    new StateMachineAgent(states(), 'A', 10, [], bounded, 'T', undefined, undefined, false, 3);
    expect(bounded.getAutoToolRoundState().limit).toBe(3);

    const unbounded = new ScriptedExecutor([]);
    new StateMachineAgent(states(), 'A', 10, [], unbounded, 'T', undefined, undefined, false, null);
    expect(unbounded.getAutoToolRoundState().limit).toBeNull();
  });
});

describe('a failed turn is reported, not silently absorbed', () => {
  it('emits an execution error naming the state and warns on the console', async () => {
    const warn = vi.spyOn(console, 'warn').mockImplementation(() => undefined);
    const events: InstrumentationEvent[] = [];
    const executor = new ScriptedExecutor([
      async () => { throw new Error('prompt could not be built'); },
      async (e) => e.callTool('go'),
      async (e) => e.callTool('finish'),
    ]);
    const agent = new StateMachineAgent(states(), 'A', 10, [], executor, 'T', undefined, { emit: (e) => events.push(e) });

    await agent.execute({});

    expect(agent.getCurrentState()).toBe('end');
    const reported = events.filter((e) => e.type === InstrumentationEventType.PromptExecutionError);
    expect(reported).toEqual([
      expect.objectContaining({ data: expect.objectContaining({ error: 'prompt could not be built', state: 'A' }) }),
    ]);
    expect(warn).toHaveBeenCalledWith(expect.stringContaining("Turn failed in state 'A': prompt could not be built"));
  });
});
