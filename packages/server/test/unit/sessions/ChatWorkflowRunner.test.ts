import { describe, expect, test, vi } from 'vitest';

import { ChatWorkflowRunner } from '../../../src/sessions/ChatWorkflowRunner.js';

/**
 * Report-extraction contract. The postmortem finding: the runner used the
 * LAST agent message as the report, so a closing pleasantry ("The analysis
 * is complete.") beat the workflow's actual composed report — all four
 * researcher reports in the audiogen session were lost this way. The
 * workflow's DECLARED result (End-state output params) must win.
 */

function fakeManager(overrides: Partial<Record<string, any>> = {}) {
  return {
    startWorkflow: vi.fn(async (_id: string, _inputs: unknown, opts: any) => {
      // Emit a closing pleasantry as the last agent message.
      opts.onEvent({
        type: 'agent_message',
        data: { content: 'The analysis is complete.' },
      });
      return 'exec-1';
    }),
    getExecutionStatus: vi.fn(() => ({
      status: 'completed',
      result: {
        summary: 'short',
        report: '# The Actual Report\nWith real findings.',
        sources: '- a',
      },
    })),
    isAwaitingInput: vi.fn(() => false),
    cancelWorkflow: vi.fn(),
    forgetExecution: vi.fn(async () => {}),
    ...overrides,
  } as any;
}

describe('ChatWorkflowRunner report extraction', () => {
  test('mirrors malformed tool ids as unique, correctly paired event ids', async () => {
    const manager = fakeManager({
      startWorkflow: vi.fn(async (_id: string, _inputs: unknown, opts: any) => {
        opts.onEvent({ type: 'tool_call_requested', emitter: 'worker', data: { id: 'same', name: 'read' } });
        opts.onEvent({ type: 'tool_call_requested', emitter: 'worker', data: { id: 'same', name: 'read' } });
        opts.onEvent({ type: 'tool_call_finished', emitter: 'worker', data: { toolCall: { id: 'same', name: 'read' }, result: 'first' } });
        opts.onEvent({ type: 'tool_call_finished', emitter: 'worker', data: { toolCall: { id: 'same', name: 'read' }, result: 'second' } });
        return 'exec-1';
      }),
    });
    const runner = new ChatWorkflowRunner(manager);
    const events: any[] = [];
    runner.setEmitter((event) => events.push(event));

    await runner.run({ workflowId: 'worker', inputs: {}, iterative: false });

    const calls = events.filter((event) => event.type === 'subworkflow_tool_call');
    const results = events.filter((event) => event.type === 'subworkflow_tool_result');
    expect(calls).toHaveLength(2);
    expect(new Set(calls.map((event) => event.data.id)).size).toBe(2);
    expect(results.map((event) => event.data.id)).toEqual(calls.map((event) => event.data.id));
  });

  test('mirrors a failed turn inside the workflow instead of dropping it', async () => {
    // Every unmapped core event used to vanish here, so a state whose prompt
    // could not be built left no trace in the chat.
    const manager = fakeManager({
      startWorkflow: vi.fn(async (_id: string, _inputs: unknown, opts: any) => {
        opts.onEvent({
          type: 'prompt_execution_error',
          emitter: 'worker',
          data: { error: 'prompt could not be built', state: 'critique' },
        });
        return 'exec-1';
      }),
    });
    const runner = new ChatWorkflowRunner(manager);
    const events: any[] = [];
    runner.setEmitter((event) => events.push(event));

    await runner.run({ workflowId: 'worker', inputs: {}, iterative: false });

    expect(events).toContainEqual(expect.objectContaining({
      type: 'prompt_execution_error',
      data: expect.objectContaining({ error: 'prompt could not be built', state: 'critique', source: 'worker' }),
    }));
  });

  test('the declared result (report output param) wins over the last agent message', async () => {
    const runner = new ChatWorkflowRunner(fakeManager());
    const r = await runner.run({ workflowId: 'researcher', inputs: {}, iterative: false });
    expect(r.ok).toBe(true);
    expect(r.report).toBe('# The Actual Report\nWith real findings.');
  });

  test('falls back to the last agent message when no result is declared', async () => {
    const manager = fakeManager({
      getExecutionStatus: vi.fn(() => ({ status: 'completed', result: undefined })),
    });
    const runner = new ChatWorkflowRunner(manager);
    const r = await runner.run({ workflowId: 'researcher', inputs: {}, iterative: false });
    expect(r.report).toBe('The analysis is complete.');
  });

  test('an empty-object result does not shadow the last agent message', async () => {
    const manager = fakeManager({
      getExecutionStatus: vi.fn(() => ({ status: 'completed', result: {} })),
    });
    const runner = new ChatWorkflowRunner(manager);
    const r = await runner.run({ workflowId: 'researcher', inputs: {}, iterative: false });
    expect(r.report).toBe('The analysis is complete.');
  });
});
