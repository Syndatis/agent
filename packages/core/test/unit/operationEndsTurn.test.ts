/**
 * An Operation state's required-transition tool ends the model's turn once
 * it succeeds, like any transition tool. Before, the executor asked the model
 * for a follow-up in a state that was already over: one wasted round trip per
 * visit, and models kept working there (the skeptic made 55 more tool calls
 * after submitting its rebuttal, across two weeks of sessions).
 */
import { describe, expect, it } from 'vitest';

import { StateBasedAgentFactory } from '../../src/agents/StateBasedAgentFactory.js';
import type { Tool } from '../../src/classes/LLMExecutor.js';

function operationTool(): { tool: Tool; params: Map<string, unknown> } {
  const factory = new StateBasedAgentFactory();
  (factory as any).config = { name: 'wf', states: [] };
  const state = (factory as any).createOperationState({
    type: 'Operation',
    name: 'skeptic',
    description: 'rebut',
    prompt: 'rebut the case',
    requiredTransition: 'submit_rebuttal',
    requiredParams: [
      { name: 'skepticCase', type: 'string', description: 'rebuttal', required: true },
      { name: 'agreed', type: 'boolean', description: 'agreed', required: true },
    ],
    targetState: 'debateDecision',
  });
  const params = new Map<string, unknown>();
  // The last entry action wires the tool to the live params.
  const actions = state.entryActions as Array<(p: Map<string, unknown>, a: unknown) => Promise<void>>;
  void actions[actions.length - 1](params, {});
  return { tool: state.tools[0] as Tool, params };
}

describe('an Operation state’s submission', () => {
  it('ends the turn and commits the transition when it succeeds', async () => {
    const { tool, params } = operationTool();
    const result = (await tool.executor({ skepticCase: 'refuted', agreed: true })) as { content: string; endsTurn?: boolean };
    expect(result.endsTurn).toBe(true);
    expect(JSON.parse(result.content)).toEqual({ success: true, nextState: 'debateDecision' });
    expect(params.get('nextState')).toBe('debateDecision');
    expect(params.get('skepticCase')).toBe('refuted');
  });

  it('leaves the turn open when a required parameter is missing, so the model can fix it', async () => {
    const { tool, params } = operationTool();
    const result = await tool.executor({ skepticCase: 'refuted' });
    expect(typeof result).toBe('string');
    expect(JSON.parse(String(result))).toMatchObject({ success: false, error: 'Missing required parameter: agreed' });
    expect(params.has('nextState')).toBe(false);
  });
});
