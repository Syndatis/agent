import { describe, expect, it } from 'vitest';

import {
  applyEvent,
  initialState,
  mergeSnapshot,
  parseWorkflowResult,
  seedFromSnapshot,
  type SessionEventLike,
  type SessionSnapshotLike,
} from '../../src/index.js';

/**
 * The snapshot request and the stream race when a session opens. Whichever
 * lands second must not undo what the first set.
 */

const snapshot = (over: Partial<SessionSnapshotLike> = {}): SessionSnapshotLike => ({
  id: 's1',
  type: 'chat',
  status: 'running',
  title: 'Long chat',
  metadata: { hasEventLog: true },
  ...over,
});

describe('mergeSnapshot', () => {
  it('seeds an untouched projection as before', () => {
    const state = mergeSnapshot(initialState(), snapshot());
    expect(state).toMatchObject({ sessionId: 's1', title: 'Long chat', status: 'running', sending: true });
  });

  it('keeps the window marker the stream delivered before the first entry', () => {
    let state = applyEvent(initialState(), { type: 'replay_window', data: { fromSeq: 40 } } as SessionEventLike);
    state = mergeSnapshot(state, snapshot());
    expect(state.earlierBefore).toBe(40);
    expect(state.sessionId).toBe('s1');
    expect(state.status).toBe('running');
  });

  it('leaves the status and goal the end of the replay set', () => {
    let state = applyEvent(initialState(), { type: 'message_user', seq: 1, data: { content: 'hi' } } as SessionEventLike);
    state = applyEvent(state, { type: 'replay_complete', data: { status: 'idle', goal: { text: 'ship', state: 'on' } } } as SessionEventLike);
    state = mergeSnapshot(state, snapshot({ status: 'running' }));
    expect(state.status).toBe('idle');
    expect(state.goal).toEqual({ text: 'ship', state: 'on' });
    expect(state.entries).toHaveLength(1);
  });

  it('rebuilds a legacy session from its messages when the stream carried none', () => {
    const state = applyEvent(initialState(), { type: 'replay_window', data: { fromSeq: 5 } } as SessionEventLike);
    const merged = mergeSnapshot(state, snapshot({
      status: 'idle',
      metadata: {},
      messages: [{ role: 'user', content: 'old question', timestamp: '2026-01-01T00:00:00.000Z' }],
    }));
    expect(merged.entries.map((e) => (e as { content?: string }).content)).toEqual(['old question']);
  });
});

describe('a finished workflow opened after a restart', () => {
  it('shows its output from the snapshot', () => {
    const result = JSON.stringify({ __output: { report: 'done' }, __successMessage: 'All good' });
    const state = seedFromSnapshot(snapshot({ type: 'workflow', status: 'completed', result }));
    expect(state.workflowOutput).toBe(result);
    expect(parseWorkflowResult(result)).toEqual({ output: { report: 'done' }, successMessage: 'All good', raw: result });
    expect(parseWorkflowResult({ content: 'plain text' })).toEqual({ output: null, successMessage: null, raw: 'plain text' });
    expect(parseWorkflowResult(undefined)).toBeNull();
  });
});
