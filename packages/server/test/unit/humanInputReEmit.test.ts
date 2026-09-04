import { describe, expect, test } from 'vitest';

import { WorkflowHumanInputHandler } from '../../src/handlers/WorkflowHumanInputHandler';
import { WorkflowManager } from '../../src/services/WorkflowManager';

/**
 * Covers the belt-and-suspenders fix: a run paused on a HumanInTheLoop
 * state must be re-surfaceable to a (re)subscribing client. The
 * `human_input_required` SSE event fires only once, so the pending-input
 * map (not the bounded event-history buffer) is the source of truth the
 * stream route re-emits from.
 */
describe('WorkflowHumanInputHandler — pending-input lifecycle', () => {
  test('requestInput emits once and tracks the pending request until resolved', async () => {
    const captured: Array<{ id: string; ev: any }> = [];
    const mockWM = {
      getCurrentExecutionId: () => 'exec-1',
      emitToClient: (id: string, ev: any) => captured.push({ id, ev }),
    };
    const handler = new WorkflowHumanInputHandler(mockWM as any);

    // Fire the request; do NOT await — it blocks until resolveInput.
    const pendingPromise = handler.requestInput('Please log in, then continue.', [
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
