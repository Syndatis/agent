import { describe, expect, it } from 'vitest';

import StateMachineAgent, {
  AgentState,
  MissingMemoryReferenceError,
} from '../../src/agents/StateMachineAgent.js';
import { findMissingMemoryRefs } from '../../src/agents/workflow-memory.js';
import BaseLLMExecutor from '../../src/classes/BaseLLMExecutor.js';
import type { Response } from '../../src/classes/LLMExecutor.js';

/** The prompt path never dispatches, so this is never asked to reply. */
class QuietExecutor extends BaseLLMExecutor {
  async execute(): Promise<Response> {
    return { content: '' };
  }
}

function agentWith(prompt: string): StateMachineAgent {
  const states: AgentState[] = [
    { name: 'reader', description: 'reads memory', prompt, tools: [], transitions: [], type: 'auto' },
  ];
  return new StateMachineAgent(states, 'reader', 10, [], new QuietExecutor(), 'Test');
}

describe('strict $memory() references', () => {
  describe('findMissingMemoryRefs', () => {
    it('reports a keyed reference nothing has written', () => {
      const a = agentWith('x');
      expect(findMissingMemoryRefs('Draft: $memory("draft_plan")', a.getWorkflowMemory())).toEqual([
        'draft_plan',
      ]);
    });

    it('is quiet once the key exists', () => {
      const a = agentWith('x');
      a.getWorkflowMemory().set('draft_plan', 'the draft');
      expect(findMissingMemoryRefs('Draft: $memory("draft_plan")', a.getWorkflowMemory())).toEqual([]);
    });

    it('ignores the no-arg dump, which legitimately renders an empty store', () => {
      const a = agentWith('x');
      expect(findMissingMemoryRefs('All: $memory()', a.getWorkflowMemory())).toEqual([]);
    });

    it('deduplicates and reports every distinct missing key', () => {
      const a = agentWith('x');
      const missing = findMissingMemoryRefs(
        '$memory("a") $memory("b") $memory("a")',
        a.getWorkflowMemory(),
      );
      expect(missing.sort()).toEqual(['a', 'b']);
    });

    it('handles single quotes too', () => {
      const a = agentWith('x');
      expect(findMissingMemoryRefs("$memory('k')", a.getWorkflowMemory())).toEqual(['k']);
    });
  });

  describe('enforcement at the state boundary', () => {
    it('fails the transition rather than rendering a placeholder', async () => {
      // The exact shape of the observed bug: one state wrote `doc_text_draft`,
      // the next read `draft_plan`, and the run continued into a state whose
      // central input was absent.
      const agent = agentWith('**Draft plan:**\n$memory("draft_plan")');
      agent.getWorkflowMemory().set('doc_text_draft', 'the real draft');

      await expect(agent.getPromptForState(agent.getStates()[0])).rejects.toThrow(
        MissingMemoryReferenceError,
      );
    });

    it('names the missing key AND what is actually in memory', async () => {
      const agent = agentWith('$memory("draft_plan")');
      agent.getWorkflowMemory().set('doc_text_draft', 'x');

      await expect(agent.getPromptForState(agent.getStates()[0])).rejects.toThrow(
        /draft_plan.*never written[\s\S]*doc_text_draft/,
      );
    });

    it('substitutes normally when the key is present', async () => {
      const agent = agentWith('Draft: $memory("draft_plan")');
      agent.getWorkflowMemory().set('draft_plan', 'THE DRAFT');
      await expect(agent.getPromptForState(agent.getStates()[0])).resolves.toBe('Draft: THE DRAFT');
    });

    it('can be turned off for a genuinely optional reference', async () => {
      const agent = agentWith('Draft: $memory("draft_plan")');
      agent.setStrictMemoryRefs(false);
      await expect(agent.getPromptForState(agent.getStates()[0])).resolves.toContain(
        '*not available*',
      );
    });

    it('is on by default', () => {
      expect(agentWith('x').isStrictMemoryRefs()).toBe(true);
    });
  });
});
