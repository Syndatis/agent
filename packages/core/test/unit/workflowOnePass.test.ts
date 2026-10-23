/**
 * The one-pass HumanInTheLoop handler that lets a persona-subagent run an
 * iterative workflow (e.g. the coding council) off a shared executor, with
 * NO human present. The subagent's tool-call `request` IS the human answer:
 * the handler feeds it to the opening HITL, and ends the pass when the
 * workflow loops back to await the next one.
 */
import { describe, expect, it } from 'vitest';

import {
  MAX_SPAWNED_WORKFLOW_TOOL_ROUNDS,
  MAX_ANSWERED_PROMPTS,
  SPAWNED_WORKFLOW_STATE_TOOL_ROUNDS,
  makeOnePassInputHandler,
  renderTranscript,
  spawnWorkflowOnExecutor,
  WorkflowPassComplete,
  type AnswerAsHuman,
} from '../../src/agents/workflow-spawn.js';

const askOption = {
  name: 'ask',
  label: 'Submit request',
  requiredParams: [{ name: 'query', type: 'text', label: 'Your request', required: true }],
};

describe('makeOnePassInputHandler', () => {
  it('answers the first HITL with the request, filling the text param', async () => {
    const handler = makeOnePassInputHandler('review the auth module');
    const res = await handler.requestInput('What next?', [askOption]);
    expect(res.option).toBe('ask');
    expect(res.params).toEqual({ query: 'review the auth module' });
  });

  it('ends the pass when the workflow loops back to a second HITL', async () => {
    const handler = makeOnePassInputHandler('go');
    await handler.requestInput('What next?', [askOption]);
    await expect(handler.requestInput('And now?', [askOption])).rejects.toBeInstanceOf(
      WorkflowPassComplete,
    );
  });

  it('fills the first param even when it is a plain string type', async () => {
    const handler = makeOnePassInputHandler('the task');
    const res = await handler.requestInput('?', [
      { name: 'go', label: 'Go', requiredParams: [{ name: 'q', type: 'string', label: 'Q' }] },
    ]);
    expect(res.params).toEqual({ q: 'the task' });
  });

  it('still selects the option when it takes no params', async () => {
    const handler = makeOnePassInputHandler('x');
    const res = await handler.requestInput('?', [{ name: 'proceed', label: 'Proceed' }]);
    expect(res.option).toBe('proceed');
    expect(res.params).toEqual({});
  });

  it('ends immediately if the first HITL offers no options', async () => {
    const handler = makeOnePassInputHandler('x');
    await expect(handler.requestInput('?', [])).rejects.toBeInstanceOf(WorkflowPassComplete);
  });
});

describe('renderTranscript', () => {
  it('renders roles and content, and names tool calls', () => {
    const out = renderTranscript([
      { role: 'user', content: 'do the thing' },
      { role: 'assistant', tool_calls: [{ name: 'run_coding_council' }] },
      { role: 'tool', content: 'result text' },
      { role: 'assistant', content: '' }, // empty content is dropped
    ]);
    expect(out).toContain('user: do the thing');
    expect(out).toContain('assistant → called: run_coding_council');
    expect(out).toContain('tool: result text');
  });

  it('keeps the most recent turns within budget and marks the elision', () => {
    const msgs = Array.from({ length: 50 }, (_, i) => ({ role: 'user', content: `line ${i}` }));
    const out = renderTranscript(msgs, 60);
    expect(out.startsWith('[…earlier turns omitted…]')).toBe(true);
    expect(out).toContain('line 49'); // the tail is kept
    expect(out).not.toContain('line 0'); // the head is dropped
  });
});

// A minimal iterative workflow: one HumanInTheLoop that loops back to itself.
// With no human, the answerer drives it — and decides when to stop.
const loopWorkflow = {
  name: 'test-loop',
  version: '1.0.0',
  initialState: 'awaitInput',
  maxIterations: 100,
  states: [
    {
      type: 'HumanInTheLoop',
      name: 'awaitInput',
      prompt: 'What next?',
      options: [
        {
          name: 'go',
          label: 'Go',
          transition: 'awaitInput',
          requiredParams: [{ name: 'query', type: 'text', label: 'Q', required: true }],
        },
      ],
    },
  ],
} as any;

async function noopExecutor() {
  const { default: BaseLLMExecutor } = await import('../../src/classes/BaseLLMExecutor.js');
  class Noop extends BaseLLMExecutor {
    async execute() {
      return { content: '' } as any;
    }
  }
  return new Noop() as any;
}

describe('answerAsHuman via spawnWorkflowOnExecutor', () => {
  it('gives the child a fresh budget and restores the parent budget exactly', async () => {
    const executor = await noopExecutor();
    executor.restoreAutoToolRoundState({ limit: 40, count: 17 });
    let childBudget: { limit: number | null; count: number } | undefined;

    const result = await spawnWorkflowOnExecutor(executor, loopWorkflow, {}, {
      answerAsHuman: async () => {
        childBudget = executor.getAutoToolRoundState();
        return { done: true };
      },
    });

    expect(result.ok).toBe(true);
    expect(childBudget).toEqual({ limit: 100, count: 0 });
    expect(executor.getAutoToolRoundState()).toEqual({ limit: 40, count: 17 });
  });

  it('gives a subagent-owned workflow the per-state backstop and restores the unlimited parent', async () => {
    // The subagent's own turn stays unlimited, but a workflow state that
    // never stops calling tools must be cut off — nothing else ends it.
    const executor = await noopExecutor();
    executor.restoreAutoToolRoundState({ limit: null, count: 37 });
    let childBudget: { limit: number | null; count: number } | undefined;

    const result = await spawnWorkflowOnExecutor(executor, loopWorkflow, {}, {
      answerAsHuman: async () => {
        childBudget = executor.getAutoToolRoundState();
        return { done: true };
      },
    });

    expect(result.ok).toBe(true);
    expect(childBudget).toEqual({ limit: SPAWNED_WORKFLOW_STATE_TOOL_ROUNDS, count: 0 });
    expect(executor.getAutoToolRoundState()).toEqual({ limit: null, count: 37 });
  });

  it('caps huge workflow iteration budgets at the spawned-workflow ceiling', async () => {
    const executor = await noopExecutor();
    executor.restoreAutoToolRoundState({ limit: 40, count: 2 });
    const huge = { ...loopWorkflow, maxIterations: 1_000_000 };
    let childLimit: number | null | undefined;

    await spawnWorkflowOnExecutor(executor, huge, {}, {
      answerAsHuman: async () => {
        childLimit = executor.getAutoToolRoundState().limit;
        return { done: true };
      },
    });

    expect(childLimit).toBe(MAX_SPAWNED_WORKFLOW_TOOL_ROUNDS);
    expect(executor.getAutoToolRoundState()).toEqual({ limit: 40, count: 2 });
  });

  it('a SimpleTask runs and takes its transition; with freshHistory it sees its own prompt, not the caller\'s chat', async () => {
    const { default: BaseLLMExecutor } = await import('../../src/classes/BaseLLMExecutor.js');
    class TransitionExecutor extends BaseLLMExecutor {
      seen: string[] = [];
      prompts: string[] = [];
      override async execute(prompt: string) {
        this.seen = this.getMessages().map((m) => String(m.content ?? ''));
        this.prompts.push(prompt);
        await this.executeTool({ id: 't1', name: 'go', arguments: {} });
        return { content: 'OK' };
      }
    }
    const workflow = {
      name: 'probe-simpletask',
      version: '1.0.0',
      initialState: 'a',
      states: [
        { type: 'SimpleTask', name: 'a', description: '', prompt: 'Say OK.', abilities: [], transitions: [{ name: 'go', target: 'end', description: 'move on' }] },
        { type: 'End', name: 'end', description: '' },
      ],
    } as any;
    const caller = [
      { role: 'user', content: 'Commit the KDA prefill work on a new branch.' },
      { role: 'assistant', content: '', tool_calls: [{ id: 'c1', name: 'run_adhoc_workflow', arguments: {} }] },
    ];

    const executor = new TransitionExecutor();
    for (const m of caller) executor.addMessage(m as never);
    const result = await spawnWorkflowOnExecutor(executor, workflow, {}, { freshHistory: true });

    if (!result.ok) throw new Error(result.error);
    expect(JSON.parse(String(result.output.__result))).toMatchObject({ result: 'OK' });
    expect(executor.prompts.join('\n')).toContain('Say OK.');
    expect(executor.seen.join('\n')).not.toContain('KDA prefill');
    expect(executor.getMessages()).toEqual(caller);
  });

  it('lets a child Operation transition run even when the parent budget is exhausted', async () => {
    const { default: BaseLLMExecutor } = await import('../../src/classes/BaseLLMExecutor.js');
    class OperationExecutor extends BaseLLMExecutor {
      submitted = false;
      override async execute() {
        const call = { id: 'proof-1', name: 'submit_proof', arguments: { proverCase: 'proved' } };
        const limited = this.beginAutoToolRound([call]);
        if (limited) return limited;
        await this.executeTool(call);
        this.submitted = true;
        return { content: 'proof submitted' };
      }
    }
    const executor = new OperationExecutor();
    executor.restoreAutoToolRoundState({ limit: 40, count: 40 });
    const workflow = {
      name: 'proof-workflow',
      version: '1.0.0',
      initialState: 'prove',
      maxIterations: 10,
      states: [
        {
          type: 'Operation',
          name: 'prove',
          prompt: 'Call submit_proof',
          requiredTransition: 'submit_proof',
          requiredParams: [{ name: 'proverCase', type: 'string', required: true }],
          targetState: 'done',
        },
        { type: 'End', name: 'done', outputParams: ['proverCase'] },
      ],
    } as any;

    const result = await spawnWorkflowOnExecutor(executor, workflow, {});

    expect(result.ok).toBe(true);
    expect(executor.submitted).toBe(true);
    expect(executor.getAutoToolRoundState()).toEqual({ limit: 40, count: 40 });
  });

  it('lets the answerer drive multiple HITL rounds and end the run when done', async () => {
    let lastRound = 0;
    const answerer: AnswerAsHuman = async (r) => {
      lastRound = r.round;
      return r.round >= 3 ? { done: true } : { option: 'go', params: { query: `pass ${r.round}` } };
    };
    const result = await spawnWorkflowOnExecutor(await noopExecutor(), loopWorkflow, {}, {
      answerAsHuman: answerer,
    });
    expect(result.ok).toBe(true);
    // Answered rounds 1 and 2, ended on round 3 — more than the old one-pass handler could.
    expect(lastRound).toBe(3);
  });

  it('force-ends at the prompt cap if the answerer never declares done', async () => {
    let calls = 0;
    const answerer: AnswerAsHuman = async () => {
      calls += 1;
      return { option: 'go', params: { query: 'again' } };
    };
    const result = await spawnWorkflowOnExecutor(await noopExecutor(), loopWorkflow, {}, {
      answerAsHuman: answerer,
    });
    expect(result.ok).toBe(true);
    expect(calls).toBe(MAX_ANSWERED_PROMPTS);
  });
})
