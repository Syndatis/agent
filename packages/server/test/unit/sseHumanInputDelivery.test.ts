import { describe, expect, test } from 'vitest';

import { SSEStreamInstrumentation } from '../../src/instrumentation/SSEStreamInstrumentation';
import { WorkflowManager, type WorkflowExecution } from '../../src/services/WorkflowManager';

/**
 * A workflow session registers its SSE client under its session id, while
 * the run's instrumentation and the human-input handler key everything by
 * the execution id. A run's events therefore go out on its own stream by
 * broadcast, which reaches exactly that run's viewers.
 */
function fakeRes() {
  const writes: string[] = [];
  return {
    writes,
    write: (chunk: string) => {
      writes.push(chunk);
      return true;
    },
  };
}

describe('SSEStreamInstrumentation — session-id vs execution-id delivery', () => {
  test('WorkflowManager delivers HITL events to a client registered under the session id', () => {
    const sse = new SSEStreamInstrumentation();
    const res = fakeRes();
    sse.registerClient('sess_abc', res);
    const manager = new WorkflowManager({ provider: 'openai' });
    const execution = {
      executionId: 'exec_xyz',
      sseInstrumentation: sse,
    } as WorkflowExecution;
    (manager as unknown as { executions: Map<string, WorkflowExecution> }).executions.set(
      execution.executionId,
      execution,
    );

    manager.emitToRun('exec_xyz', {
      type: 'human_input_required',
      data: { prompt: 'Log in?' },
    });

    expect(res.writes).toHaveLength(1);
    expect(res.writes[0]).toContain('human_input_required');
    expect(res.writes[0]).toContain('Log in?');
    // SSE framing: an `id:` line (for Last-Event-ID resume) then the data.
    expect(res.writes[0]).toMatch(/^id: \d+\ndata: /);
    expect(res.writes[0].endsWith('\n\n')).toBe(true);
  });
});
