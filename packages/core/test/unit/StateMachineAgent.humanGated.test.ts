import StateMachineAgent from '../../src/agents/StateMachineAgent';
import type { AgentState } from '../../src/agents/StateMachineAgent';
import BaseLLMExecutor from '../../src/classes/BaseLLMExecutor';
import { Response } from '../../src/classes/LLMExecutor';

// The executor must never be invoked for these auto/human-gated states —
// if it is, the test's premise (a HITL never hands control to an LLM) is
// violated, so we make execute() blow up loudly.
class GuardExecutor extends BaseLLMExecutor {
  public called = false;
  async execute(_prompt: string): Promise<Response> {
    this.called = true;
    throw new Error('LLM executor was invoked — a human-gated state leaked control to the model');
  }
}

const nextState: AgentState = {
  name: 'next_state',
  description: 'Where control would leak to (its prompt would run on an LLM).',
  type: 'llm',
  prompt: 'You are the next state. Do something.',
  tools: [],
  transitions: [],
};

describe('StateMachineAgent — human-gated states never auto-advance to an LLM', () => {
  test('a HITL whose input request fails ERRORS instead of falling through to the next state', async () => {
    const gate: AgentState = {
      name: 'gate',
      description: 'Human-gated state',
      type: 'auto',
      humanGated: true,
      tools: [],
      // Same shape the factory builds: human-only option, not LLM-visible.
      transitions: [{ name: 'continue', target: 'next_state', visibleToLLM: false }],
      // Simulate requestInput throwing (e.g. no active execution on resume):
      // the entry action fails WITHOUT setting `nextState`.
      entryActions: [async () => { throw new Error('could not request input'); }],
    };
    const executor = new GuardExecutor();
    const agent = new StateMachineAgent([gate, nextState], 'gate', 10, [], executor, 'T');

    await expect(agent.execute()).rejects.toThrow(/could not obtain a human selection/i);
    expect(executor.called).toBe(false); // control never reached the LLM
    expect(agent.getCurrentState()).toBe('gate'); // did not advance
  });

  test('the happy path still works: an explicit human selection advances normally', async () => {
    const gate: AgentState = {
      name: 'gate',
      description: 'Human-gated state',
      type: 'auto',
      humanGated: true,
      tools: [],
      transitions: [{ name: 'continue', target: 'next_state', visibleToLLM: false }],
      // The user "selected" continue: the entry action records nextState,
      // exactly as the real HITL entry action does after a response.
      entryActions: [async (params) => { params.set('nextState', 'next_state'); }],
    };
    // next_state here is terminal-ish (auto, no transitions) so the run ends
    // without needing the LLM.
    const terminalNext: AgentState = { ...nextState, type: 'auto', prompt: undefined };
    const executor = new GuardExecutor();
    const agent = new StateMachineAgent([gate, terminalNext], 'gate', 10, [], executor, 'T');

    await agent.execute();
    expect(agent.getCurrentState()).toBe('next_state');
    expect(executor.called).toBe(false);
  });

  test('a normal (non-human-gated) auto state still auto-advances via its default transition', async () => {
    const auto: AgentState = {
      name: 'auto1',
      description: 'plain auto state',
      type: 'auto',
      tools: [],
      transitions: [{ name: 'go', target: 'done', visibleToLLM: false }],
    };
    const done: AgentState = { name: 'done', description: 'end', type: 'auto', tools: [], transitions: [] };
    const agent = new StateMachineAgent([auto, done], 'auto1', 10, [], new GuardExecutor(), 'T');
    await agent.execute();
    expect(agent.getCurrentState()).toBe('done');
  });
});
