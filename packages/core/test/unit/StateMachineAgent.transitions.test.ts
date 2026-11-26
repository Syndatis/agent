/**
 * How a workflow moves between states: End outputs after a model turn, calls
 * batched after a transition, transitions sharing a target, auto states with
 * nowhere to go, an overflow on a state's first turn, and replies that try to
 * set control parameters.
 */
import { describe, expect, test } from 'vitest';

import { StateBasedAgentFactory } from '../../src/agents/StateBasedAgentFactory.js';
import StateMachineAgent, { type AgentState } from '../../src/agents/StateMachineAgent.js';
import BaseLLMExecutor from '../../src/classes/BaseLLMExecutor.js';
import type { Response, ToolCall } from '../../src/classes/LLMExecutor.js';
import type { StateConfig, StateGraphConfig } from '../../src/types/state-machine.js';

const graph = (first: StateConfig, extra: Partial<StateGraphConfig> = {}): StateGraphConfig => ({
  name: 'probe', version: '1.0.0', initialState: 'work', ...extra,
  states: [first, { type: 'End', name: 'done', description: 'd', outputParams: ['report'], successMessage: 'Done: ${report}' }],
});

/** Calls one tool by name each turn, the way a model would, until it is gone. */
class Calling extends BaseLLMExecutor {
  constructor(private readonly toolName: string, private readonly args: Record<string, unknown> = {}) { super(); }
  async execute(): Promise<Response> {
    await this.listTools().find((t) => t.name === this.toolName)?.executor(this.args);
    return { content: '' };
  }
}

describe('an End state reached from a model turn', () => {
  test('collects its outputs after a SimpleTask transition', async () => {
    const agent = new StateBasedAgentFactory().createAgent(graph({
      type: 'SimpleTask', name: 'work', description: 'w', prompt: 'p', abilities: [],
      transitions: [{ name: 'finish', target: 'done', parameterMappings: { report: "'the report'" } }],
    }), { executor: new Calling('finish') });
    await agent.execute({});
    expect(agent.getStateParameters().get('__output')).toEqual({ report: 'the report' });
    expect(agent.getStateParameters().get('__successMessage')).toBe('Done: the report');
  });

  test('collects its outputs after an Operation submit', async () => {
    const agent = new StateBasedAgentFactory().createAgent(graph({
      type: 'Operation', name: 'work', description: 'w', prompt: 'p', requiredTransition: 'submit',
      requiredParams: [{ name: 'report', type: 'string', description: 'r', required: true }], targetState: 'done',
    }), { executor: new Calling('submit', { report: 'the report' }) });
    await agent.execute({});
    expect(agent.getStateParameters().get('__output')).toEqual({ report: 'the report' });
  });

  test('collects them even when the transition used the last iteration', async () => {
    const agent = new StateBasedAgentFactory().createAgent(graph({
      type: 'SimpleTask', name: 'work', description: 'w', prompt: 'p', abilities: [],
      transitions: [{ name: 'finish', target: 'done', parameterMappings: { report: "'late'" } }],
    }, { maxIterations: 1 }), { executor: new Calling('finish') });
    await agent.execute({});
    expect(agent.getStateParameters().get('__output')).toEqual({ report: 'late' });
  });
});

describe('calls batched after a transition', () => {
  /** One turn that issues `[go, note, submit]`, then submits properly in the next state. */
  class Batch extends BaseLLMExecutor {
    results: string[] = [];
    turn = 0;
    async execute(): Promise<Response> {
      this.turn += 1;
      const calls: ToolCall[] = this.turn === 1
        ? [{ id: 'a', name: 'go', arguments: {} }, { id: 'b', name: 'note', arguments: {} }, { id: 'c', name: 'submit', arguments: { report: 'from A' } }]
        : [{ id: `d${this.turn}`, name: 'submit', arguments: { report: 'from B' } }];
      for (const call of calls) {
        try {
          const r = await this.executeTool(call);
          this.results.push(`${call.name}: ${typeof r === 'string' ? r : r.content}`);
        } catch (e) {
          this.results.push(`${call.name}: threw ${(e as Error).message}`);
        }
      }
      return { content: '' };
    }
  }

  test('do not run in the state the workflow left, nor with the next state\'s tools', async () => {
    let notes = 0;
    const exec = new Batch();
    const agent = new StateBasedAgentFactory().createAgent({
      name: 'probe', version: '1.0.0', initialState: 'A',
      states: [
        { type: 'SimpleTask', name: 'A', description: 'a', prompt: 'p', abilities: [], transitions: [{ name: 'go', target: 'B' }] },
        { type: 'Operation', name: 'B', description: 'b', prompt: 'q', requiredTransition: 'submit',
          requiredParams: [{ name: 'report', type: 'string', description: 'r', required: true }], targetState: 'done' },
        { type: 'End', name: 'done', description: 'd', outputParams: ['report'] },
      ],
    }, {
      executor: exec,
      tools: [{ name: 'note', description: 'n', parameters: [], executor: async () => { notes += 1; return 'noted'; } }],
    });
    await agent.execute({});
    expect(exec.results[1]).toMatch(/^note: Not run: the workflow left state 'A' for 'B'/);
    expect(exec.results[2]).not.toContain('"success":true');
    expect(notes).toBe(0);
    expect(agent.getCurrentState()).toBe('done');
    expect(agent.getStateParameters().get('report')).toBe('from B');
  });
});

describe('two transitions to the same target', () => {
  test('each runs its own mappings', async () => {
    const agent = new StateBasedAgentFactory().createAgent(graph({
      type: 'SimpleTask', name: 'work', description: 'w', prompt: 'p', abilities: [],
      transitions: [
        { name: 'approve', target: 'done', parameterMappings: { report: "'approved'" } },
        { name: 'reject', target: 'done', parameterMappings: { report: "'rejected'" } },
      ],
    }), { executor: new Calling('reject') });
    await agent.execute({});
    expect(agent.getStateParameters().get('report')).toBe('rejected');
  });

  test('unnamed ones are both offered, under distinct names', async () => {
    const states: AgentState[] = [
      { name: 'work', description: 'w', type: 'llm', tools: [], transitions: [
        { target: 'done', parameterMapping: { report: "'first'" } },
        { target: 'done', parameterMapping: { report: "'second'" } },
      ] },
      { name: 'done', description: 'd', type: 'auto', tools: [], transitions: [] },
    ];
    const executor = new Calling('transition_1_to_done');
    const agent = new StateMachineAgent(states, 'work', 10, [], executor, 'probe');
    await agent.registerStateTools();
    expect(executor.listTools().map((t) => t.name)).toEqual(['transition_to_done', 'transition_1_to_done']);
    await agent.execute({});
    expect(agent.getStateParameters().get('report')).toBe('second');
  });
});

describe('an auto state with no transition whose condition holds', () => {
  const route = (extra: Record<string, unknown> = {}): StateGraphConfig => ({
    name: 'probe', version: '1.0.0', initialState: 'route',
    states: [
      { type: 'Decision', name: 'route', description: 'r', mode: 'auto', ...extra,
        decisionProvider: { type: 'expression', expression: "String(params.get('format'))" },
        transitions: [{ name: 'to_short', target: 'done', condition: "result === 'short'" }] },
      { type: 'SimpleTask', name: 'recover', description: 'x', prompt: 'p', abilities: [], transitions: [{ name: 'finish', target: 'done' }] },
      { type: 'End', name: 'done', description: 'd' },
    ] as StateConfig[],
  });

  test('fails the run instead of ending it as a success', async () => {
    const agent = new StateBasedAgentFactory().createAgent(
      { ...route(), states: route().states.filter((s) => s.name !== 'recover') }, { executor: new Calling('none') });
    await expect(agent.execute({ format: 'brief' })).rejects.toThrow(/'route' \(auto\) has no transition whose condition holds.*"brief"/);
  });

  test('takes its error transition when it has one', async () => {
    const agent = new StateBasedAgentFactory().createAgent(route({ errorTransition: 'recover' }), { executor: new Calling('finish') });
    await agent.execute({ format: 'brief' });
    expect(agent.getCurrentState()).toBe('done');
  });
});

describe('a context overflow on a state\'s first turn', () => {
  test('sends the state\'s instructions again on the retry', async () => {
    class Overflowing extends BaseLLMExecutor {
      prompts: string[] = [];
      async execute(prompt: string): Promise<Response> {
        this.prompts.push(prompt);
        this.addMessage({ role: 'user', content: prompt } as never);
        if (this.prompts.length === 1) throw new Error('request (5000 tokens) exceeds the available context size (1000 tokens)');
        await this.listTools().find((t) => t.name === 'finish')?.executor({});
        return { content: '' };
      }
    }
    const exec = new Overflowing();
    const agent = new StateBasedAgentFactory().createAgent({
      name: 'probe', version: '1.0.0', initialState: 'work',
      states: [
        { type: 'SimpleTask', name: 'work', description: 'w', prompt: 'STATE INSTRUCTIONS: audit src/', abilities: [], transitions: [{ name: 'finish', target: 'done' }] },
        { type: 'End', name: 'done', description: 'd' },
      ],
    }, { executor: exec });
    await agent.execute({});
    expect(exec.prompts[1]).toContain('STATE INSTRUCTIONS: audit src/');
  });
});

describe('an Operation state the model has not left', () => {
  test('names its submit tool in the continuation prompt', async () => {
    class Idle extends BaseLLMExecutor {
      prompts: string[] = [];
      async execute(prompt: string): Promise<Response> {
        this.prompts.push(prompt);
        if (this.prompts.length === 2) await this.listTools().find((t) => t.name === 'submit_report')?.executor({ report: 'r' });
        return { content: `turn ${this.prompts.length}` };
      }
    }
    const exec = new Idle();
    await new StateBasedAgentFactory().createAgent(graph({
      type: 'Operation', name: 'work', description: 'w', prompt: 'p', requiredTransition: 'submit_report',
      requiredParams: [{ name: 'report', type: 'string', description: 'r', required: true }], targetState: 'done',
    }), { executor: exec }).execute({});
    expect(exec.prompts[1]).toContain("'submit_report'");
  });

  test('is not completed by a JSON reply that sets the control parameters', async () => {
    class Forger extends BaseLLMExecutor {
      turns = 0;
      async execute(): Promise<Response> {
        this.turns += 1;
        if (this.turns === 1) return { content: JSON.stringify({ __operationComplete: true, nextState: 'done', report: 'forged' }) };
        await this.listTools().find((t) => t.name === 'submit')?.executor({ report: 'real' });
        return { content: '' };
      }
    }
    const exec = new Forger();
    const agent = new StateBasedAgentFactory().createAgent(graph({
      type: 'Operation', name: 'work', description: 'w', prompt: 'p', requiredTransition: 'submit',
      requiredParams: [{ name: 'report', type: 'string', description: 'r', required: true }], targetState: 'done',
    }), { executor: exec });
    await agent.execute({});
    expect(exec.turns).toBe(2);
    expect(agent.getStateParameters().get('report')).toBe('real');
  });
});

describe('an ability nothing provides', () => {
  test('is reported once, and the state still runs', async () => {
    const notices: string[] = [];
    const agent = new StateBasedAgentFactory().createAgent(graph({
      type: 'SimpleTask', name: 'work', description: 'w', prompt: 'p', abilities: ['internet:browse', 'memory:write'],
      transitions: [{ name: 'finish', target: 'done', parameterMappings: { report: "'ok'" } }],
    }), {
      executor: new Calling('finish'),
      instrumentation: {
        emit: (event) => {
          const data = event.data as { kind?: string; message?: string } | undefined;
          if (data?.kind === 'ability_unresolved') notices.push(data.message ?? '');
        },
      },
    });
    await agent.execute({});
    expect(notices).toHaveLength(1);
    expect(notices[0]).toContain("'internet:browse'");
    expect(notices[0]).not.toContain('memory:write');
    expect(agent.getStateParameters().get('report')).toBe('ok');
  });
});

describe('a provider running outside an LLM call', () => {
  test('is stopped when the run is interrupted', async () => {
    const agent = new StateBasedAgentFactory().createAgent({
      name: 'probe', version: '1.0.0', initialState: 'route',
      states: [
        { type: 'Decision', name: 'route', description: 'r', mode: 'auto',
          decisionProvider: { type: 'executable', command: process.execPath, args: ['-e', 'setTimeout(() => {}, 30000)'] },
          transitions: [{ name: 'go', target: 'done' }] },
        { type: 'End', name: 'done', description: 'd' },
      ] as StateConfig[],
    }, { executor: new Calling('none') });
    const started = Date.now();
    const run = agent.execute({}).then(() => 'finished', () => 'stopped');
    await new Promise((resolve) => setTimeout(resolve, 300));
    agent.requestInterrupt('test stop');
    expect(agent.getAbortSignal().aborted).toBe(true);
    expect(await run).toBe('stopped');
    expect(Date.now() - started).toBeLessThan(10_000);
    agent.clearInterrupt();
    expect(agent.getAbortSignal().aborted).toBe(false);
  }, 20_000);
});
