import { describe, expect, it } from 'vitest';

import { applyEvent, initialState, type ViewState } from '../../src/transcript.js';

let seq = 0;
function ev(type: string, data: Record<string, unknown> | string): any {
  return { type, data, emitter: 'chat', seq: ++seq, ts: new Date().toISOString() };
}

function notices(state: ViewState): Array<{ level: string; content: string }> {
  return state.entries.filter((e) => e.kind === 'notice') as Array<{ level: string; content: string }>;
}

describe('subagent progress notices', () => {
  function levelFor(phase: string): string | undefined {
    const state = applyEvent(initialState(), ev('subagent_progress', {
      kind: 'progress', runId: 'r1', personaId: 'planner', phase, message: 'Failed to parse tool call arguments for fs_read',
    }));
    return notices(state)[0]?.level;
  }

  it('renders an execution error as an error, like a hit limit', () => {
    // Subagent execution errors used to be dropped unless they mentioned a
    // retry; now they arrive as `error` progress and must look like one.
    expect(levelFor('error')).toBe('error');
    expect(levelFor('limit')).toBe('error');
  });

  it('keeps retries informational', () => {
    expect(levelFor('retry')).toBe('info');
  });
});

describe('execution errors inside a run', () => {
  it('land in the flow as an error notice naming the state, without failing the run', () => {
    // The state machine's per-turn catch used to absorb these into nothing.
    const state = applyEvent(initialState(), ev('prompt_execution_error', {
      error: 'prompt could not be built', state: 'critique',
    }));
    expect(notices(state)).toEqual([
      expect.objectContaining({ level: 'error', content: "prompt could not be built (in state 'critique')" }),
    ]);
    expect(state.status).not.toBe('error');
  });

  it('show a provider retry as information', () => {
    const state = applyEvent(initialState(), ev('prompt_execution_error',
      'Provider request failed (503), retrying in 1200ms...'));
    expect(notices(state)).toEqual([expect.objectContaining({ level: 'info' })]);
  });

  it('do not repeat a user stop, which already arrives as an error event', () => {
    const state = applyEvent(initialState(), ev('prompt_execution_error', { error: 'Interrupted from the editor' }));
    expect(notices(state)).toEqual([]);
  });
});
