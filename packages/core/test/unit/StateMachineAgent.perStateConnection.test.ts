import { describe, it, expect, vi, afterEach } from 'vitest';

import StateMachineAgent, { AgentState } from '../../src/agents/StateMachineAgent';
import BaseLLMExecutor from '../../src/classes/BaseLLMExecutor';
import { Response } from '../../src/classes/LLMExecutor';
import { ConnectionService } from '../../src/services/ConnectionService';

/**
 * Executor that records the prompts it receives and, when a transition tool
 * named `transitionName` is registered, "calls" it (driving the state
 * transition) exactly as the real auto-perform loop would. Each instance is
 * tagged so a test can prove WHICH executor ran a given state.
 */
class TaggedExecutor extends BaseLLMExecutor {
  public prompts: string[] = [];
  constructor(
    public readonly tag: string,
    private readonly transitionName: string | string[] | null,
  ) {
    super();
  }

  async execute(prompt: string): Promise<Response> {
    this.prompts.push(prompt);
    this.messages.push({ role: 'user', content: prompt });
    const nextTransition = Array.isArray(this.transitionName)
      ? this.transitionName[this.prompts.length - 1]
      : this.transitionName;
    const tool = nextTransition ? this.tools.find((t) => t.name === nextTransition) : undefined;
    if (tool) {
      const tc = { name: tool.name, id: `${this.tag}_1`, arguments: {} };
      this.messages.push({ role: 'assistant', content: `[${this.tag}]`, tool_calls: [tc] });
      const result = await tool.executor({});
      this.messages.push({
        role: 'tool',
        tool_call_id: tc.id,
        content: typeof result === 'string' ? result : result.content,
      });
    }
    const content = `done ${this.tag}`;
    this.messages.push({ role: 'assistant', content });
    return { content };
  }
}

afterEach(() => {
  vi.restoreAllMocks();
});

describe('per-state connection override', () => {
  it('routes each state to the executor built from its connectionId', async () => {
    const mockA = new TaggedExecutor('A', ['aToB', 'aToEnd']);
    const mockB = new TaggedExecutor('B', 'bToA');
    const base = new TaggedExecutor('BASE', null);

    vi.spyOn(ConnectionService, 'getConnection').mockImplementation(async (id: string) => ({
      id,
      name: id,
      provider: 'openai',
    }) as any);
    const createSpy = vi
      .spyOn(ConnectionService, 'createExecutor')
      .mockImplementation(async (conn: any) => (conn.id === 'connA' ? mockA : mockB) as any);

    const states: AgentState[] = [
      {
        name: 'A',
        description: 'State A',
        type: 'llm',
        tools: [],
        prompt: 'PROMPT_A body',
        connectionId: 'connA',
        transitions: [
          { name: 'aToB', target: 'B', visibleToLLM: true, description: 'go B' },
          { name: 'aToEnd', target: 'END', visibleToLLM: true, description: 'finish' },
        ],
      },
      {
        name: 'B',
        description: 'State B',
        type: 'llm',
        tools: [],
        prompt: 'PROMPT_B body',
        connectionId: 'connB',
        transitions: [{ name: 'bToA', target: 'A', visibleToLLM: true, description: 'go A' }],
      },
      { name: 'END', description: 'Done', type: 'auto', tools: [], transitions: [] },
    ];

    const agent = new StateMachineAgent(states, 'A', 50, [], base, 'PerStateConnTest');
    await agent.execute({});

    // State A ran on connA's executor, State B on connB's — and neither on the base.
    expect(mockA.prompts.some((p) => p.includes('PROMPT_A'))).toBe(true);
    expect(mockA.prompts.some((p) => p.includes('PROMPT_B'))).toBe(false);
    expect(mockB.prompts.some((p) => p.includes('PROMPT_B'))).toBe(true);
    expect(mockB.prompts.some((p) => p.includes('PROMPT_A'))).toBe(false);
    expect(base.prompts).toHaveLength(0);
    expect(agent.getCurrentState()).toBe('END');
    expect(mockA.prompts.filter((p) => p.includes('PROMPT_A'))).toHaveLength(2);

    // The A → B → A loop resolves connA once and reuses that executor when A
    // is entered again. A cache miss on re-entry would make this count 3.
    expect(createSpy).toHaveBeenCalledTimes(2);

    // Literal (non-${param}) connection ids attribute to the workflow itself,
    // so those log rows stay unchipped.
    expect(mockA.getName()).toBe('PerStateConnTest');
    expect(mockB.getName()).toBe('PerStateConnTest');
  });

  it('names a ${param} per-state executor after its role for log attribution', async () => {
    const primaryExec = new TaggedExecutor('P', 'toReview');
    const secondaryExec = new TaggedExecutor('S', 'done');
    const base = new TaggedExecutor('BASE', null);

    vi.spyOn(ConnectionService, 'getConnection').mockImplementation(async (id: string) => ({
      id,
      name: id,
      provider: 'openai',
    }) as any);
    vi.spyOn(ConnectionService, 'createExecutor').mockImplementation(async (conn: any) =>
      (conn.id === 'main-conn' ? primaryExec : secondaryExec) as any,
    );

    const states: AgentState[] = [
      {
        name: 'edit',
        description: 'edit',
        type: 'llm',
        tools: [],
        prompt: 'edit',
        connectionId: '${mainConnection}',
        transitions: [{ name: 'toReview', target: 'review', visibleToLLM: true, description: 'go' }],
      },
      {
        name: 'review',
        description: 'review',
        type: 'llm',
        tools: [],
        prompt: 'review',
        connectionId: '${secondaryConnection}',
        transitions: [{ name: 'done', target: 'END', visibleToLLM: true, description: 'end' }],
      },
      { name: 'END', description: 'Done', type: 'auto', tools: [], transitions: [] },
    ];

    const agent = new StateMachineAgent(states, 'edit', 50, [], base, 'coding-council');
    await agent.execute({ mainConnection: 'main-conn', secondaryConnection: 'sec-conn' });

    // `${mainConnection}` normalises to "primary"; `${secondaryConnection}` → "secondary".
    expect(primaryExec.getName()).toBe('primary');
    expect(secondaryExec.getName()).toBe('secondary');
  });

  it('resolves a ${param} connectionId against run parameters', async () => {
    const mock = new TaggedExecutor('P', 'done');
    const base = new TaggedExecutor('BASE', null);

    const getSpy = vi
      .spyOn(ConnectionService, 'getConnection')
      .mockImplementation(async (id: string) => ({ id, name: id, provider: 'openai' }) as any);
    vi.spyOn(ConnectionService, 'createExecutor').mockImplementation(async () => mock as any);

    const states: AgentState[] = [
      {
        name: 'work',
        description: 'work',
        type: 'llm',
        tools: [],
        prompt: 'do work',
        connectionId: '${mainConnection}',
        transitions: [{ name: 'done', target: 'END', visibleToLLM: true, description: 'end' }],
      },
      { name: 'END', description: 'Done', type: 'auto', tools: [], transitions: [] },
    ];

    const agent = new StateMachineAgent(states, 'work', 50, [], base, 'TemplateConnTest');
    await agent.execute({ mainConnection: 'my-real-conn' });

    // The ${mainConnection} template resolved to the param value before lookup.
    expect(getSpy).toHaveBeenCalledWith('my-real-conn');
    expect(mock.prompts.length).toBeGreaterThan(0);
    expect(base.prompts).toHaveLength(0);
  });
});
