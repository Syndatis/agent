import { StateBasedAgentFactory } from '../../src/agents/StateBasedAgentFactory';
import type { HumanInputHandler } from '../../src/agents/StateBasedAgentFactory';
import BaseLLMExecutor from '../../src/classes/BaseLLMExecutor';
import { Response } from '../../src/classes/LLMExecutor';
import type { StateGraphConfig } from '../../src/types/state-machine';

/**
 * Inline HumanInTheLoop resolution.
 *
 * When the LLM in a Decision/llm state calls a transition tool whose target
 * is a `humanGated` (HumanInTheLoop) state, the human interaction must be
 * resolved INSIDE that tool call — before it returns — so the model receives
 * one coherent tool result describing the human's decision instead of a stray
 * follow-up completion fired for the state it just left while the human is
 * still choosing. These tests pin that behaviour:
 *   - requestInput fires exactly ONCE (inline; the main loop does not
 *     re-prompt when it later re-enters the state),
 *   - it fires DURING the transition tool call (the tool's result reflects the
 *     human's choice),
 *   - the `user`-echo "Selected: …" message is NOT injected mid-tool-loop
 *     (which would corrupt the assistant tool_call → tool_result ordering),
 *   - the human's choice drives the final state.
 */

/** Records each requestInput call and answers with a fixed option. */
class RecordingHumanInputHandler implements HumanInputHandler {
  public calls = 0;
  constructor(private readonly answer: string) {}
  async requestInput(): Promise<{ option: string; params?: Record<string, unknown> }> {
    this.calls++;
    return { option: this.answer };
  }
}

/**
 * Mock executor that simulates a Decision-state LLM calling the registered
 * transition tool that targets the HITL — exactly once. The inline HITL
 * resolution happens synchronously inside that tool call, so by the time
 * `execute()` returns, the human has already "answered".
 */
class TransitionFiringExecutor extends BaseLLMExecutor {
  public callsBeforeToolFired = -1;
  public toolResult: string | null = null;
  private fired = false;

  constructor(
    private readonly handler: RecordingHumanInputHandler,
    private readonly transitionToolName: string,
  ) {
    super();
  }

  async execute(_prompt: string): Promise<Response> {
    if (this.fired) {
      return { content: '', thinking: undefined, tool_calls: undefined };
    }
    this.fired = true;
    const tool = this.listTools().find((t) => t.name === this.transitionToolName);
    if (!tool) {
      throw new Error(
        `transition tool '${this.transitionToolName}' not registered; have: ` +
          this.listTools().map((t) => t.name).join(', '),
      );
    }
    // requestInput must NOT have run yet — it runs INSIDE the tool call.
    this.callsBeforeToolFired = this.handler.calls;
    const result = await tool.executor({});
    this.toolResult = typeof result === 'string' ? result : (result as { content: string }).content;
    return { content: this.toolResult ?? '', thinking: undefined, tool_calls: undefined };
  }
}

function buildConfig(): StateGraphConfig {
  return {
    name: 'inline-hitl-test',
    version: '1.0.0',
    initialState: 'decide',
    defaultHistoryMode: 'clear',
    states: [
      {
        type: 'Decision',
        name: 'decide',
        description: 'Decide whether human input is needed',
        mode: 'manual',
        decisionPrompt: 'Decide.',
        transitions: [
          { name: 'needs_input', target: 'gate', llmVisible: true, description: 'Ask the human' },
          { name: 'logged_in', target: 'done', llmVisible: true, description: 'Skip the gate' },
        ],
      },
      {
        type: 'HumanInTheLoop',
        name: 'gate',
        description: 'Human decision gate',
        prompt: 'Continue or abort?',
        options: [
          { name: 'continue', label: 'Continue', transition: 'done' },
          { name: 'abort', label: 'Abort', transition: 'aborted' },
        ],
      } as StateGraphConfig['states'][number],
      { type: 'End', name: 'done', description: 'Done' } as StateGraphConfig['states'][number],
      { type: 'End', name: 'aborted', description: 'Aborted' } as StateGraphConfig['states'][number],
    ],
  };
}

describe('StateMachineAgent — inline HumanInTheLoop resolution', () => {
  test('resolves the human input inside the transition tool and prompts exactly once', async () => {
    const handler = new RecordingHumanInputHandler('continue');
    const executor = new TransitionFiringExecutor(handler, 'needs_input');
    const factory = new StateBasedAgentFactory();
    const agent = factory.createAgent(buildConfig(), { executor, humanInputHandler: handler });

    await agent.execute();

    // Human chose 'continue' → gate's continue option targets 'done'.
    expect(agent.getCurrentState()).toBe('done');
    // Prompted exactly once — the inline pass gathered it; the main loop's
    // re-entry of the gate skipped the re-prompt (consumeInlineHumanGate).
    expect(handler.calls).toBe(1);
    // The prompt happened DURING the transition tool call, not before it.
    expect(executor.callsBeforeToolFired).toBe(0);
    // The transition tool's result reflects the resolved outcome.
    expect(executor.toolResult).toMatch(/human-in-the-loop/i);
    expect(executor.toolResult).toMatch(/done/);
    // The "Selected: …" user echo was suppressed during the inline pass, so
    // it never landed between the assistant tool_call and its tool result.
    const selectedEchoes = executor
      .getMessages()
      .filter((m) => m.role === 'user' && typeof m.content === 'string' && m.content.includes('Selected:'));
    expect(selectedEchoes).toHaveLength(0);
  });

  test('the human can drive an abort branch from the same gate', async () => {
    const handler = new RecordingHumanInputHandler('abort');
    const executor = new TransitionFiringExecutor(handler, 'needs_input');
    const factory = new StateBasedAgentFactory();
    const agent = factory.createAgent(buildConfig(), { executor, humanInputHandler: handler });

    await agent.execute();

    expect(agent.getCurrentState()).toBe('aborted');
    expect(handler.calls).toBe(1);
    expect(executor.toolResult).toMatch(/aborted/);
  });
});
