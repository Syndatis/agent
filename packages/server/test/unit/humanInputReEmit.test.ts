import { describe, expect, test, vi } from 'vitest';

import { WorkflowHumanInputHandler } from '../../src/handlers/WorkflowHumanInputHandler';
import { WorkflowManager } from '../../src/services/WorkflowManager';

/**
 * A run paused on a HumanInTheLoop state must be re-surfaceable to a
 * (re)subscribing client. The
 * `human_input_required` SSE event fires only once, so the pending-input
 * map (not the bounded event-history buffer) is the source of truth the
 * stream route re-emits from.
 */
describe('WorkflowHumanInputHandler — pending-input lifecycle', () => {
  test('requestInput emits once and tracks the pending request until resolved', async () => {
    const captured: Array<{ id: string; ev: any }> = [];
    const handler = new WorkflowHumanInputHandler({
      emitToRun: (id, ev) => captured.push({ id, ev }),
    });

    // Fire the request; do NOT await — it blocks until resolveInput.
    const pendingPromise = handler.forExecution('exec-1').requestInput('Please log in, then continue.', [
      { name: 'continue', label: 'Continue' },
      { name: 'abort', label: 'Abort' },
    ]);

    // Emitted exactly once, to the right execution, with prompt + options.
    expect(captured).toHaveLength(1);
    expect(captured[0].id).toBe('exec-1');
    expect(captured[0].ev.type).toBe('human_input_required');
    expect(captured[0].ev.data.prompt).toContain('log in');
    expect(captured[0].ev.data.options.map((o: any) => o.name)).toEqual(['continue', 'abort']);

    // The pending request is tracked — this is what the re-emit reads.
    const pending = handler.getPendingInput('exec-1');
    expect(pending).toBeDefined();
    expect(pending!.prompt).toContain('log in');

    // Resolving clears it (no more re-emit after the user answers).
    handler.resolveInput('exec-1', { option: 'continue' });
    await expect(pendingPromise).resolves.toEqual({ option: 'continue' });
    expect(handler.getPendingInput('exec-1')).toBeUndefined();
  });
});

describe('WorkflowHumanInputHandler — one handler per run', () => {
  test('two runs asking at once keep their own requests, answers and notifications', async () => {
    const captured: Array<{ id: string; type: string }> = [];
    const handler = new WorkflowHumanInputHandler({
      emitToRun: (id, ev) => captured.push({ id, type: ev.type }),
    });
    const a = handler.forExecution('exec-a');
    const b = handler.forExecution('exec-b');

    const answerA = a.requestInput('A asks', [{ name: 'go', label: 'Go' }]);
    // B starts (and asks) after A is already waiting: A's request stays A's.
    const answerB = b.requestInput('B asks', [{ name: 'stop', label: 'Stop' }]);
    await b.notify!('ui', 'B says hello');

    expect(captured).toEqual([
      { id: 'exec-a', type: 'human_input_required' },
      { id: 'exec-b', type: 'human_input_required' },
      { id: 'exec-b', type: 'notification' },
    ]);
    expect(handler.getPendingInput('exec-a')?.prompt).toBe('A asks');
    expect(handler.getPendingInput('exec-b')?.prompt).toBe('B asks');

    handler.resolveInput('exec-b', { option: 'stop' });
    await expect(answerB).resolves.toEqual({ option: 'stop' });
    // B finishing leaves A waiting, and A can still be answered.
    handler.cancelAllForExecution('exec-b');
    expect(handler.hasPendingInput('exec-a')).toBe(true);
    handler.resolveInput('exec-a', { option: 'go', params: { note: 'x' } });
    await expect(answerA).resolves.toEqual({ option: 'go', params: { note: 'x' } });
  });

  test('a second request of the same run rejects the first instead of replacing it silently', async () => {
    const handler = new WorkflowHumanInputHandler({ emitToRun: () => {} });
    const run = handler.forExecution('exec-1');
    const first = run.requestInput('first', [{ name: 'a', label: 'A' }]);
    const second = run.requestInput('second', [{ name: 'b', label: 'B' }]);
    await expect(first).rejects.toThrow(/newer input request/);
    expect(handler.getPendingInput('exec-1')?.prompt).toBe('second');
    handler.resolveInput('exec-1', { option: 'b' });
    await expect(second).resolves.toEqual({ option: 'b' });
  });

  test('a timeout answers with the default option only for its own request', async () => {
    vi.useFakeTimers();
    try {
      const handler = new WorkflowHumanInputHandler({ emitToRun: () => {} });
      const run = handler.forExecution('exec-1');
      const timed = run.requestInput('timed', [{ name: 'a', label: 'A' }], 5, 'a');
      await vi.advanceTimersByTimeAsync(5_000);
      await expect(timed).resolves.toEqual({ option: 'a' });
      expect(handler.hasPendingInput('exec-1')).toBe(false);
    } finally {
      vi.useRealTimers();
    }
  });
});

describe('WorkflowManager.getPendingHumanInputEvent — re-emit payload', () => {
  test('returns null when no run is awaiting input', () => {
    const wm = new WorkflowManager({} as any);
    expect(wm.getPendingHumanInputEvent('whatever')).toBeNull();
  });

  test('reconstructs a ready-to-send human_input_required event from the pending map', () => {
    const wm = new WorkflowManager({} as any);
    // Inject a pending request the way requestInput would.
    const handler = (wm as unknown as { humanInputHandler: WorkflowHumanInputHandler }).humanInputHandler;
    (handler as unknown as { pendingInput: Map<string, unknown> }).pendingInput.set('exec-9', {
      executionId: 'exec-9',
      prompt: 'Pick a branch',
      options: [{ name: 'go', label: 'Go' }],
      resolve() {},
      reject() {},
      // cachedResponses intentionally omitted → should default to []
    });

    expect(wm.getPendingHumanInputEvent('exec-9')).toEqual({
      type: 'human_input_required',
      data: {
        prompt: 'Pick a branch',
        options: [{ name: 'go', label: 'Go' }],
        executionId: 'exec-9',
        cachedResponses: [],
      },
    });

    expect(wm.getPendingHumanInputEvent('exec-other')).toBeNull();
  });
});
