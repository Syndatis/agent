import { describe, expect, test } from 'vitest';

import { SSEStreamInstrumentation } from '../../src/instrumentation/SSEStreamInstrumentation';
import { WorkflowManager, type WorkflowExecution } from '../../src/services/WorkflowManager';

/**
 * Regression for the HITL popup that never appeared.
 *
 * A workflow *session* registers its SSE client under a `sess_…` id, but the
 * per-execution instrumentation and the human-input handler key everything by
 * the `exec_…` execution id. So a targeted `emitToClient(executionId, …)`
 * looked the client up under the wrong key and silently dropped
 * `human_input_required`. The fix routes those targeted emits through
 * `emitToAll`, which is key-agnostic (the instrumentation belongs to a single
 * execution, so broadcasting reaches exactly that run's session client) — the
 * same path every agent-emitted event already takes.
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

    manager.emitToClient('exec_xyz', {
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
