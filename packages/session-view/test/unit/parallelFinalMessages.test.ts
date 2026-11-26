import { describe, expect, it } from 'vitest';

import { applyEvent, initialState, seedFromSnapshot, type ViewState } from '../../src/transcript.js';

/**
 * Two parallel runs may end with the same words within the same second. Each
 * run's final message belongs in its own box: the replay dedupe must not take
 * the second one for a copy of the first.
 */

let seq = 0;
function ev(type: string, data: Record<string, unknown>, timestamp: string, emitter = 'chat'): any {
  return { type, data, emitter, timestamp, seq: ++seq };
}

function replay(events: any[], state: ViewState = initialState()): ViewState {
  for (const e of events) state = applyEvent(state, e);
  return state;
}

const assistants = (state: ViewState) => state.entries.filter((e) => e.kind === 'assistant');

describe('final messages of parallel runs', () => {
  it('keeps both answers of two runs of one persona', () => {
    const text = 'I have finished the review and written the report to the file.';
    const state = replay([
      ev('subagent_started', { personaId: 'researcher', runId: 'r1', instruction: 'a' }, '2026-01-01T10:00:00.100Z'),
      ev('subagent_started', { personaId: 'researcher', runId: 'r2', instruction: 'b' }, '2026-01-01T10:00:00.200Z'),
      ev('subagent_message', { personaId: 'researcher', runId: 'r1', content: text }, '2026-01-01T10:00:05.100Z'),
      ev('subagent_message', { personaId: 'researcher', runId: 'r2', content: text }, '2026-01-01T10:00:05.700Z'),
    ]);
    const answers = assistants(state);
    expect(answers).toHaveLength(2);
    expect(answers[0].path).not.toEqual(answers[1].path);
  });

  it('keeps both answers of two workers of one workflow state', () => {
    const state = replay([
      ev('agent_start', { initialState: 'explore' }, '2026-01-01T10:00:00.000Z', 'wf'),
      ev('agent_progress', { fromState: 'start', toState: 'work' }, '2026-01-01T10:00:00.100Z', 'explore__a'),
      ev('agent_progress', { fromState: 'start', toState: 'work' }, '2026-01-01T10:00:00.200Z', 'explore__b'),
      ev('agent_message', { content: 'Done.', source: 'explore__a', state: 'work' }, '2026-01-01T10:00:09.100Z', 'explore__a'),
      ev('agent_message', { content: 'Done.', source: 'explore__b', state: 'work' }, '2026-01-01T10:00:09.300Z', 'explore__b'),
    ]);
    expect(assistants(state)).toHaveLength(2);
  });

  it('still drops a replayed copy of a message the snapshot already carried', () => {
    const ts = '2026-01-01T10:00:01.000Z';
    const seeded = seedFromSnapshot({
      id: 's1',
      type: 'chat',
      status: 'idle',
      messages: [{ role: 'assistant', content: 'Hello there', timestamp: ts }],
    } as any);
    const state = replay([{ type: 'message_assistant', data: { content: 'Hello there' }, timestamp: ts }], seeded);
    expect(assistants(state)).toHaveLength(1);
  });
});
