/**
 * Reducer tests for the session transcript.
 *
 * The event vocabulary is wide and split across two producers, so these
 * pin the behaviours that are easy to regress and awkward to notice: replay
 * dedupe, per-source stream separation, tool-call pairing, and the rule that
 * a delegated child's terminator must not end the parent run.
 */
import { describe, expect, it } from 'vitest';

import {
  applyEvent,
  concurrentSubagentRuns,
  dismissNotice,
  goalStateLabel,
  groupLabel,
  isCodingProvider,
  pushOptimisticUser,
  removeOptimisticUser,
  seedFromSnapshot,
  visibleEntries,
  wholePayloadOf,
  type Entry,
  type SessionEventLike,
  type SessionSnapshotLike,
  type ViewState,
  isGroupVisible,
  stepMeter,
  stepOf,
} from '../../src/index.js';

const snapshot = (over: Partial<SessionSnapshotLike> = {}): SessionSnapshotLike => ({
  id: 's1',
  type: 'chat',
  status: 'idle',
  ...over,
});

const replay = (state: ViewState, events: SessionEventLike[]): ViewState =>
  events.reduce(applyEvent, state);

const assistants = (s: ViewState) =>
  s.entries.filter((e): e is Extract<Entry, { kind: 'assistant' }> => e.kind === 'assistant');

it('renders intermediate coding responses without ending the provider turn', () => {
  let state = replay(seedFromSnapshot(snapshot()), [
    { type: 'session_status', data: { status: 'running' } },
    { type: 'message_assistant', data: { content: 'Inspecting the files.' } },
    { type: 'session_status', data: { status: 'running' } },
  ]);
  expect(state).toMatchObject({ status: 'running', sending: true });
  expect(assistants(state).map(entry => entry.content)).toContain('Inspecting the files.');
  state = applyEvent(state, { type: 'done', data: { status: 'completed' } });
  expect(state).toMatchObject({ status: 'completed', sending: false });
});

describe('seedFromSnapshot', () => {
  it('materialises user and assistant transcript messages, skipping system', () => {
    const state = seedFromSnapshot(
      snapshot({
        title: 'Chat',
        messages: [
          { role: 'system', content: 'you are a bot', timestamp: '2026-01-01T00:00:00.000Z' },
          { role: 'user', content: 'hello', timestamp: '2026-01-01T00:00:01.000Z' },
          { role: 'assistant', content: 'hi', timestamp: '2026-01-01T00:00:02.000Z' },
        ],
      }),
    );
    expect(state.entries.map((e) => e.kind)).toEqual(['user', 'assistant']);
    expect(state.title).toBe('Chat');
  });

  it("restores an assistant turn's reasoning, tool calls, and segments", () => {
    const state = seedFromSnapshot(
      snapshot({
        messages: [
          { role: 'user', content: 'do it', timestamp: '2026-01-01T00:00:00.000Z' },
          {
            role: 'assistant',
            content: 'done',
            timestamp: '2026-01-01T00:00:05.000Z',
            thinking: 'let me think',
            toolCalls: [
              { id: 't1', name: 'read_file', arguments: { path: 'a.ts' }, result: 'ok' },
            ],
            segments: [
              { kind: 'thinking', text: 'let me think' },
              { kind: 'tools', ids: ['t1'] },
              { kind: 'text', text: 'done' },
            ],
          },
        ],
      }),
    );
    const a = assistants(state)[0];
    // Not just the final text — the whole turn comes back.
    expect(a.thinking).toBe('let me think');
    expect(a.tools).toHaveLength(1);
    expect(a.tools[0]).toMatchObject({ id: 't1', name: 'read_file', status: 'done', result: 'ok' });
    expect(a.segments.map((s) => s.kind)).toEqual(['thinking', 'tools', 'text']);
  });

  it('reads the iterative flag out of metadata', () => {
    expect(seedFromSnapshot(snapshot({ type: 'workflow' })).iterative).toBe(false);
    expect(
      seedFromSnapshot(snapshot({ type: 'workflow', metadata: { iterative: true } })).iterative,
    ).toBe(true);
  });
});

describe('replay dedupe', () => {
  it('does not duplicate a message the snapshot already carried', () => {
    const state = seedFromSnapshot(
      snapshot({
        messages: [{ role: 'user', content: 'hello', timestamp: '2026-01-01T00:00:01.000Z' }],
      }),
    );
    // The SSE buffer replays the same message on connect.
    const after = applyEvent(state, {
      type: 'message_user',
      data: { role: 'user', content: 'hello', timestamp: '2026-01-01T00:00:01.000Z' },
    });
    expect(after.entries.filter((e) => e.kind === 'user')).toHaveLength(1);
  });

  it('settles the optimistic echo instead of appending a second copy', () => {
    const state = seedFromSnapshot(snapshot());
    pushOptimisticUser(state, 'ping');
    expect(state.sending).toBe(true);
    expect((state.entries[0] as Extract<Entry, { kind: 'user' }>).pending).toBe(true);

    const after = applyEvent(state, {
      type: 'message_user',
      // A server timestamp that will never match the client's.
      data: { content: 'ping', timestamp: '2026-05-05T12:00:00.000Z' },
    });
    expect(after.entries.filter((e) => e.kind === 'user')).toHaveLength(1);
    expect((after.entries[0] as Extract<Entry, { kind: 'user' }>).pending).toBe(false);
  });

  it('rolls back only an unconfirmed optimistic echo', () => {
    const state = seedFromSnapshot(snapshot());
    const optimisticId = pushOptimisticUser(state, 'not sent');
    expect(removeOptimisticUser(state, optimisticId)).toBe(true);
    expect(state.entries).toHaveLength(0);
    expect(state.sending).toBe(false);

    const confirmedId = pushOptimisticUser(state, 'sent');
    applyEvent(state, { type: 'message_user', data: { content: 'sent' } });
    expect(removeOptimisticUser(state, confirmedId)).toBe(false);
    expect(state.entries).toHaveLength(1);
  });
});

describe('streaming', () => {
  it('accumulates token deltas into one bubble and finalises it', () => {
    const state = replay(seedFromSnapshot(snapshot()), [
      { type: 'token', data: { delta: 'Hel' } },
      { type: 'token', data: { delta: 'lo' } },
      { type: 'reasoning_token', data: { delta: 'thinking…' } },
      { type: 'message_assistant', data: { content: 'Hello' } },
    ]);

    expect(assistants(state)).toHaveLength(1);
    expect(assistants(state)[0].content).toBe('Hello');
    expect(assistants(state)[0].thinking).toBe('thinking…');
    expect(assistants(state)[0].streaming).toBe(false);
    expect(state.sending).toBe(false);
  });

  it('opens a separate bubble when the emitting source changes', () => {
    const state = replay(seedFromSnapshot(snapshot({ type: 'workflow' })), [
      { type: 'token', data: { delta: 'from A', source: 'agent-a' } },
      { type: 'token', data: { delta: 'from B', source: 'agent-b' } },
    ]);
    expect(assistants(state).map((a) => [a.source, a.content])).toEqual([
      ['agent-a', 'from A'],
      ['agent-b', 'from B'],
    ]);
  });

  it('clears the streaming flag on every bubble when the run ends', () => {
    const state = replay(seedFromSnapshot(snapshot()), [
      { type: 'token', data: { delta: 'partial' } },
      { type: 'done', data: { status: 'completed' } },
    ]);
    expect(assistants(state).every((a) => !a.streaming)).toBe(true);
    expect(state.status).toBe('completed');
  });

  it('keeps a mid-stream compaction inside one canonical assistant turn', () => {
    const state = replay(seedFromSnapshot(snapshot()), [
      { type: 'token', data: { delta: 'discarded retry prefix' } },
      {
        type: 'context_compacted',
        data: { originalTokens: 1000, condensedTokens: 400, strategy: 'summarize' },
      },
      { type: 'token', data: { delta: 'Final answer' } },
      { type: 'message_assistant', data: { content: 'Final answer' } },
    ]);

    expect(assistants(state)).toHaveLength(1);
    expect(assistants(state)[0].content).toBe('Final answer');
    expect(
      assistants(state)[0].segments
        .filter((segment) => segment.kind === 'text')
        .map((segment) => segment.text)
        .join(''),
    ).toBe('Final answer');
    expect(state.entries.filter((entry) => entry.kind === 'compaction')).toHaveLength(1);
  });
});

describe('assistant segments', () => {
  it('interleaves reasoning, response text, and tool calls in event order', () => {
    const state = replay(seedFromSnapshot(snapshot()), [
      { type: 'reasoning_token', data: { delta: 'let me look' } },
      { type: 'tool_call', data: { id: 't1', name: 'read_file', arguments: { path: 'a.ts' } } },
      { type: 'token', data: { delta: 'found it, ' } },
      { type: 'tool_call', data: { id: 't2', name: 'grep', arguments: {} } },
      { type: 'token', data: { delta: 'done.' } },
    ]);
    const [a] = assistants(state);
    // Not "all reasoning + all text, then all tools" — the order is preserved.
    expect(a.segments.map((s) => s.kind)).toEqual([
      'thinking',
      'tools',
      'text',
      'tools',
      'text',
    ]);
    expect(a.segments.flatMap((s) => (s.kind === 'tools' ? s.ids : []))).toEqual(['t1', 't2']);
    const texts = a.segments.flatMap((s) => (s.kind === 'text' ? [s.text] : []));
    expect(texts).toEqual(['found it, ', 'done.']);
  });

  it('folds a non-streamed final message in after its tool calls', () => {
    // Workflow agents emit tool calls then one final agent_message with no
    // token deltas — the answer must land after the tools, not above them.
    const state = replay(seedFromSnapshot(snapshot({ type: 'workflow' })), [
      { type: 'tool_call_requested', data: { toolCall: { id: 't1', name: 'build' } } },
      { type: 'agent_message', data: { content: 'the build passed' } },
    ]);
    const [a] = assistants(state);
    expect(a.segments.map((s) => s.kind)).toEqual(['tools', 'text']);
  });
});

describe('tool calls', () => {
  it('pairs missing ids by FIFO tool order', () => {
    const state = replay(seedFromSnapshot(snapshot()), [
      { type: 'tool_call', seq: 1, data: { name: 'read_file', arguments: { path: 'a' } } },
      { type: 'tool_call', seq: 2, data: { name: 'read_file', arguments: { path: 'b' } } },
      { type: 'tool_result', seq: 3, data: { name: 'read_file', result: 'A' } },
      { type: 'tool_result', seq: 4, data: { name: 'read_file', result: 'B' } },
    ]);
    const tools = assistants(state).flatMap((assistant) => assistant.tools);
    expect(tools.map((tool) => [tool.args, tool.result, tool.status])).toEqual([
      [{ path: 'a' }, 'A', 'done'],
      [{ path: 'b' }, 'B', 'done'],
    ]);
  });

  it('keeps duplicate live ids as distinct calls and pairs their results FIFO', () => {
    const state = replay(seedFromSnapshot(snapshot()), [
      { type: 'tool_call', seq: 1, data: { id: 'duplicate', name: 'build', arguments: { target: 'a' } } },
      { type: 'tool_call', seq: 2, data: { id: 'duplicate', name: 'build', arguments: { target: 'b' } } },
      { type: 'tool_result', seq: 3, data: { id: 'duplicate', name: 'build', result: 'A' } },
      { type: 'tool_result', seq: 4, data: { id: 'duplicate', name: 'build', result: 'B' } },
    ]);
    const tools = assistants(state).flatMap((assistant) => assistant.tools);
    expect(tools).toHaveLength(2);
    expect(new Set(tools.map((tool) => tool.id)).size).toBe(2);
    expect(tools.map((tool) => tool.result)).toEqual(['A', 'B']);
  });

  it('does not let a root result consume a same-name subagent call', () => {
    const state = replay(seedFromSnapshot(snapshot()), [
      { type: 'subagent_started', seq: 1, data: { runId: 'r1', personaId: 'researcher' } },
      { type: 'subagent_tool_call', seq: 2, data: { runId: 'r1', personaId: 'researcher', name: 'search' } },
      { type: 'tool_call', seq: 3, data: { name: 'search' } },
      { type: 'tool_result', seq: 4, data: { name: 'search', result: 'root' } },
      { type: 'subagent_tool_result', seq: 5, data: { runId: 'r1', personaId: 'researcher', name: 'search', result: 'child' } },
    ]);
    const root = assistants(state).find((assistant) => !assistant.path?.length)!;
    const child = assistants(state).find((assistant) => assistant.path?.[0] === 'researcher')!;
    expect(root.tools[0].result).toBe('root');
    expect(child.tools[0].result).toBe('child');
  });

  it('keeps missing-id results inside their concurrent subagent run', () => {
    const state = replay(seedFromSnapshot(snapshot()), [
      { type: 'subagent_started', seq: 1, data: { runId: 'run-a', personaId: 'researcher' } },
      { type: 'subagent_started', seq: 2, data: { runId: 'run-b', personaId: 'reviewer' } },
      { type: 'subagent_tool_call', seq: 3, data: { runId: 'run-a', personaId: 'researcher', name: 'search' } },
      { type: 'subagent_tool_call', seq: 4, data: { runId: 'run-b', personaId: 'reviewer', name: 'search' } },
      { type: 'subagent_tool_result', seq: 5, data: { runId: 'run-b', personaId: 'reviewer', name: 'search', result: 'review' } },
      { type: 'subagent_tool_result', seq: 6, data: { runId: 'run-a', personaId: 'researcher', name: 'search', result: 'research' } },
    ]);
    const research = assistants(state).find((assistant) => assistant.path?.[0] === 'researcher')!;
    const review = assistants(state).find((assistant) => assistant.path?.[0] === 'reviewer')!;
    expect(research.tools[0].result).toBe('research');
    expect(review.tools[0].result).toBe('review');
  });

  it('uses the emitter to disambiguate same-name workflow calls without ids', () => {
    const state = replay(seedFromSnapshot(snapshot()), [
      { type: 'subworkflow_started', seq: 1, data: { workflowId: 'council' } },
      { type: 'subworkflow_tool_call', seq: 2, data: { source: 'planner', name: 'read' } },
      { type: 'subworkflow_tool_call', seq: 3, data: { source: 'reviewer', name: 'read' } },
      { type: 'subworkflow_tool_result', seq: 4, data: { source: 'reviewer', name: 'read', result: 'review' } },
      { type: 'subworkflow_tool_result', seq: 5, data: { source: 'planner', name: 'read', result: 'plan' } },
    ]);
    const tools = assistants(state).flatMap((assistant) => assistant.tools);
    expect(tools.find((tool) => tool.source === 'planner')?.result).toBe('plan');
    expect(tools.find((tool) => tool.source === 'reviewer')?.result).toBe('review');
  });

  it('pairs a chat tool_result back to its tool_call by id', () => {
    const state = replay(seedFromSnapshot(snapshot()), [
      { type: 'message_assistant', data: { content: 'working' } },
      { type: 'tool_call', data: { id: 't1', name: 'read_file', arguments: { path: 'a.ts' } } },
      { type: 'tool_result', data: { id: 't1', name: 'read_file', result: 'contents' } },
    ]);
    const tools = assistants(state).flatMap((a) => a.tools);
    expect(tools).toHaveLength(1);
    expect(tools[0]).toMatchObject({ name: 'read_file', status: 'done', result: 'contents' });
  });

  it('pairs the workflow-side names and marks failures', () => {
    const state = replay(seedFromSnapshot(snapshot({ type: 'workflow' })), [
      { type: 'tool_call_requested', data: { toolCall: { id: 't9', name: 'build' } } },
      { type: 'tool_call_finished', data: { toolCall: { id: 't9', name: 'build' }, error: 'boom' } },
    ]);
    const tools = assistants(state).flatMap((a) => a.tools);
    expect(tools[0]).toMatchObject({ name: 'build', status: 'error', error: 'boom' });
  });

  it('ignores a duplicate tool_call replayed on reconnect', () => {
    const call: SessionEventLike = { type: 'tool_call', data: { id: 't1', name: 'ls' } };
    const state = replay(seedFromSnapshot(snapshot()), [call, call]);
    expect(assistants(state).flatMap((a) => a.tools)).toHaveLength(1);
  });
});

describe('workflow transitions and delegation', () => {
  it('tracks the current state and records a transition marker', () => {
    const state = replay(seedFromSnapshot(snapshot({ type: 'workflow' })), [
      {
        type: 'agent_progress',
        emitter: 'root',
        data: { fromState: 'start', toState: 'analyse', transition: 'go' },
      },
    ]);
    expect(state.currentState).toBe('analyse');
    expect(state.rootEmitter).toBe('root');
    // The root's own transitions now open a step box, whose header carries
    // "from → to"; a flat marker beside it would duplicate that.
    expect(state.entries.filter((e) => e.kind === 'transition')).toHaveLength(0);
    expect(state.stepInfo['workflow/analyse']?.state).toBe('analyse');
  });

  it('does not let a delegated child move the parent current state', () => {
    const state = replay(seedFromSnapshot(snapshot({ type: 'workflow' })), [
      { type: 'agent_progress', emitter: 'root', data: { toState: 'analyse' } },
      { type: 'agent_progress', emitter: 'explore__council__primary', data: { toState: 'child-state' } },
    ]);
    expect(state.currentState).toBe('analyse');
    // Neither transition is a flat marker any more: the root's is a top-level
    // box, the child's a box of its own nested in the root's current step.
    expect(state.entries.filter((e) => e.kind === 'transition')).toHaveLength(0);
    // Nested parallel-subagent emitters may contain several separators; show the final label.
    expect(state.groupLabels['workflow/explore__council__primary']).toBe('primary');
    expect(state.steps['workflow/explore__council__primary']).toEqual([
      'workflow',
      'workflow/analyse',
      'workflow/analyse#1',
      'workflow/explore__council__primary',
      'workflow/explore__council__primary/child-state',
      'workflow/explore__council__primary/child-state#1',
    ]);
  });

  it('ignores a delegated child’s terminator so the parent keeps running', () => {
    const state = replay(seedFromSnapshot(snapshot({ type: 'workflow' })), [
      { type: 'agent_progress', emitter: 'root', data: { toState: 'analyse' } },
      { type: 'agent_response', emitter: 'child', data: { output: '{}' } },
    ]);
    expect(state.status).toBe('running');
  });

  it('surfaces an error buried in the root terminator’s output blob', () => {
    const state = replay(seedFromSnapshot(snapshot({ type: 'workflow' })), [
      { type: 'agent_progress', emitter: 'root', data: { toState: 'analyse' } },
      {
        type: 'agent_response',
        emitter: 'root',
        data: { output: JSON.stringify({ __error: 'compilation failed' }) },
      },
    ]);
    expect(state.status).toBe('error');
    expect(state.error).toBe('compilation failed');
  });

  it('treats agent_progress without a target state as a non-transition', () => {
    const state = replay(seedFromSnapshot(snapshot({ type: 'workflow' })), [
      { type: 'agent_progress', emitter: 'root', data: { event: 'context_condensed' } },
    ]);
    expect(state.entries).toHaveLength(0);
  });
});

describe('human input', () => {
  it('records the pending request and unlocks the composer', () => {
    const state = replay(seedFromSnapshot(snapshot({ type: 'workflow' })), [
      {
        type: 'human_input_required',
        data: {
          prompt: 'What next?',
          options: [{ name: 'ask', label: 'Ask', requiredParams: [{ name: 'query' }] }],
          executionId: 'exec1',
        },
      },
    ]);
    expect(state.status).toBe('waiting-input');
    expect(state.sending).toBe(false);
    expect(state.awaitingInput?.options[0].name).toBe('ask');
  });

  it('says when the question takes several options', () => {
    const ask = (extra: Record<string, unknown>) => replay(seedFromSnapshot(snapshot({ type: 'chat' })), [
      { type: 'human_input_required', data: { prompt: 'Which?', options: [{ name: 'a', label: 'A' }, { name: 'b', label: 'B' }], executionId: 'e', ...extra } },
    ]).awaitingInput;
    expect(ask({ multiple: true })?.multiple).toBe(true);
    expect(ask({})).not.toHaveProperty('multiple');
    // Only a real `true` counts.
    expect(ask({ multiple: 'yes' })).not.toHaveProperty('multiple');
  });

  it('carries what kind of request it is', () => {
    const state = replay(seedFromSnapshot(snapshot()), [
      { type: 'human_input_required', data: { prompt: 'fs_write', options: [], executionId: 's1', kind: 'tool-permission' } },
    ]);
    expect(state.awaitingInput?.kind).toBe('tool-permission');
  });

  it('clears the request once the answer is accepted', () => {
    let state = replay(seedFromSnapshot(snapshot({ type: 'workflow' })), [
      { type: 'human_input_required', data: { prompt: 'p', options: [], executionId: 'e' } },
    ]);
    state = applyEvent(state, { type: 'human_input_received', data: { option: 'ask' } });
    expect(state.awaitingInput).toBeUndefined();
    expect(state.status).toBe('running');
  });
});

describe('sub-workflows', () => {
  it('attributes a sub-workflow’s tool calls and reports completion', () => {
    const state = replay(seedFromSnapshot(snapshot()), [
      { type: 'subworkflow_started', data: { workflowId: 'coding-council' } },
      { type: 'subworkflow_tool_call', data: { id: 'x1', name: 'grep', source: 'council' } },
      { type: 'subworkflow_tool_result', data: { id: 'x1', name: 'grep', result: 'ok' } },
      { type: 'subworkflow_completed', data: { report: 'done' } },
    ]);
    expect(assistants(state).flatMap((a) => a.tools)[0]).toMatchObject({
      name: 'grep',
      status: 'done',
    });
    expect(state.entries.some((e) => e.kind === 'notice' && e.content.includes('done'))).toBe(true);
  });

  it('drops foreach bookkeeping transitions', () => {
    const state = replay(seedFromSnapshot(snapshot()), [
      { type: 'subworkflow_transition', data: { toState: '__foreach_review_done' } },
      { type: 'subworkflow_transition', data: { toState: 'review' } },
    ]);
    // The bookkeeping transition opens no step; only 'review' does.
    expect(state.steps['subworkflow']).toEqual([
      'subworkflow',
      'subworkflow/review',
      'subworkflow/review#1',
    ]);
    expect(state.groupLabels['subworkflow/review']).toBe('review');
  });
});

describe('telemetry', () => {
  it('keeps usage updates but ignores calibration samples', () => {
    let state = applyEvent(seedFromSnapshot(snapshot()), {
      type: 'token_usage_updated',
      data: { usage: { totalTokens: 1234 }, usagePercent: 42 },
    });
    expect(state.usage).toMatchObject({ totalTokens: 1234, usagePercent: 42 });

    state = applyEvent(state, {
      type: 'token_usage_updated',
      data: { kind: 'calibration_sample', usage: { totalTokens: 9 } },
    });
    expect(state.usage?.totalTokens).toBe(1234);
  });

  it('names the model and when the count was taken', () => {
    const state = applyEvent(seedFromSnapshot(snapshot()), {
      type: 'token_usage_updated',
      timestamp: '2026-01-01T00:00:05.000Z',
      data: { usage: { totalTokens: 10, model: 'model-a' } },
    });
    expect(state.usage).toMatchObject({ model: 'model-a', updatedAt: '2026-01-01T00:00:05.000Z' });
    const stamped = applyEvent(state, {
      type: 'token_usage_updated',
      data: { usage: { totalTokens: 11, timestamp: '2026-01-01T00:00:09.000Z' } },
    });
    expect(stamped.usage?.updatedAt).toBe('2026-01-01T00:00:09.000Z');
    expect(stamped.usage?.model).toBeUndefined();
  });

  it('leaves unknown event types alone', () => {
    const state = applyEvent(seedFromSnapshot(snapshot()), {
      type: 'streaming_progress',
      data: { anything: true },
    });
    expect(state.entries).toHaveLength(0);
  });
});

describe('stop notices', () => {
  const noticeEntries = (s: ViewState) =>
    visibleEntries(s).filter((e): e is Extract<Entry, { kind: 'notice' }> => e.kind === 'notice');

  it('shows an abort/error as a dismissible notice', () => {
    const state = replay(seedFromSnapshot(snapshot()), [
      { type: 'error', data: { error: 'Request was aborted' } },
    ]);
    expect(noticeEntries(state)).toHaveLength(1);
    expect(noticeEntries(state)[0].content).toBe('Request was aborted');
  });

  it('the X removes the notice for good', () => {
    const state = replay(seedFromSnapshot(snapshot()), [
      { type: 'error', data: { error: 'boom' } },
    ]);
    const id = noticeEntries(state)[0].id;
    dismissNotice(state, id);
    expect(noticeEntries(state)).toHaveLength(0);
  });

  it('auto-clears the stale abort line when the user sends the next turn', () => {
    const state = replay(seedFromSnapshot(snapshot()), [
      { type: 'error', data: { error: 'Request was aborted' } },
    ]);
    expect(noticeEntries(state)).toHaveLength(1);

    // Resuming makes the previous run's abort stale — it should disappear.
    pushOptimisticUser(state, 'try again');
    expect(noticeEntries(state)).toHaveLength(0);
    expect(state.error).toBeUndefined();
  });

  it('clears the stale line even when the next turn arrives from another surface', () => {
    let state = replay(seedFromSnapshot(snapshot()), [
      { type: 'workflow_interrupted', data: { reason: 'stopped' } },
    ]);
    expect(noticeEntries(state)).toHaveLength(1);

    state = applyEvent(state, {
      type: 'message_user',
      data: { content: 'next', timestamp: '2020-01-01T00:00:00Z' },
      seq: 99,
    });
    expect(noticeEntries(state)).toHaveLength(0);
  });
})

describe('subagent nesting and reasoning', () => {
  const bubbles = (s: ViewState) =>
    s.entries.filter((e): e is Extract<Entry, { kind: 'assistant' }> => e.kind === 'assistant');
  const transitions = (s: ViewState) =>
    s.entries.filter((e): e is Extract<Entry, { kind: 'transition' }> => e.kind === 'transition');

  it('shows a subagent turn with its reasoning, attributed to the persona', () => {
    const state = replay(seedFromSnapshot(snapshot()), [
      { type: 'subagent_started', data: { personaId: 'coder', personaName: 'Coder++', instruction: 'do it' } },
      { type: 'subagent_message', data: { personaId: 'coder', content: 'on it', thinking: 'planning the change' } },
    ]);
    const b = bubbles(state).at(-1)!;
    expect(b.source).toBe('coder');
    expect(b.content).toBe('on it');
    // Reasoning is no longer stripped below the top-level agent.
    expect(b.thinking).toBe('planning the change');
    expect(b.segments.some((sg) => sg.kind === 'thinking')).toBe(true);
  });

  it('attributes a delegated workflow\'s internals to the role, not one opaque line', () => {
    // A coding council running inside the subagent: its state agents' messages
    // and tool calls carry a `source` (the role), so they group under it.
    const state = replay(seedFromSnapshot(snapshot()), [
      { type: 'subagent_started', data: { personaId: 'coder', personaName: 'Coder++', instruction: 'x' } },
      { type: 'subagent_message', data: { personaId: 'coder', source: 'primary', content: 'edited files', thinking: 'the diff rationale' } },
      { type: 'subagent_message', data: { personaId: 'coder', source: 'reviewSecondary', content: 'reviewed it' } },
    ]);
    const sources = bubbles(state).map((b) => b.source);
    expect(sources).toContain('coder › primary');
    expect(sources).toContain('coder › reviewSecondary');
    // The primary's reasoning survives.
    const primary = bubbles(state).find((b) => b.source === 'coder › primary')!;
    expect(primary.thinking).toBe('the diff rationale');
  });

  it('turns a delegated workflow\'s transition into a step box under the subagent', () => {
    const state = replay(seedFromSnapshot(snapshot()), [
      { type: 'subagent_started', data: { personaId: 'coder', personaName: 'Coder++', instruction: 'x' } },
      { type: 'subagent_transition', data: { personaId: 'coder', source: 'council', from: 'edit', to: 'reviewSecondary', name: 'submit_edit' } },
    ]);
    // A transition no longer emits a divider entry — it opens the step the
    // following reasoning / tools / content nest inside.
    expect(state.steps['coder']).toEqual([
      'coder',
      'coder/reviewSecondary',
      'coder/reviewSecondary#1',
    ]);
    expect(state.groupLabels['coder/reviewSecondary']).toBe('edit → reviewSecondary');
    // The only transition entry is the subagent's own brief.
    expect(transitions(state).at(-1)!.emitter).toBe('subagent');
  });

  it('drops Foreach bookkeeping transitions', () => {
    const before = replay(seedFromSnapshot(snapshot()), [
      { type: 'subagent_started', data: { personaId: 'coder', personaName: 'C', instruction: 'x' } },
    ]);
    const n = before.entries.length;
    const after = applyEvent(before, {
      type: 'subagent_transition',
      data: { personaId: 'coder', to: '__foreach_reviewAngles_done' },
    });
    expect(after.entries.length).toBe(n);
  });

  it('attaches a workflow role\'s tool call to that role\'s bubble', () => {
    const state = replay(seedFromSnapshot(snapshot()), [
      { type: 'subagent_started', data: { personaId: 'coder', personaName: 'C', instruction: 'x' } },
      { type: 'subagent_message', data: { personaId: 'coder', source: 'primary', content: 'editing' } },
      { type: 'subagent_tool_call', data: { personaId: 'coder', source: 'primary', id: 't1', name: 'write_file' } },
      { type: 'subagent_tool_result', data: { id: 't1', name: 'write_file', result: 'ok' } },
    ]);
    const primary = bubbles(state).find((b) => b.source === 'coder › primary')!;
    expect(primary.tools.map((t) => [t.name, t.status])).toEqual([['write_file', 'done']]);
  });

  it('shows retries, coalesces streaming heartbeats, and clears the heartbeat on finish', () => {
    let state = replay(seedFromSnapshot(snapshot()), [
      { type: 'subagent_started', data: { runId: 'r1', personaId: 'researcher', personaName: 'Researcher', instruction: 'x' } },
      { type: 'subagent_progress', data: { runId: 'r1', personaId: 'researcher', phase: 'streaming', message: 'Model is still generating (30s).' } },
      { type: 'subagent_progress', data: { runId: 'r1', personaId: 'researcher', phase: 'streaming', message: 'Model is still generating (60s).' } },
      { type: 'subagent_progress', data: { runId: 'r1', personaId: 'researcher', phase: 'retry', message: 'Request timed out; retrying.' } },
      { type: 'subagent_progress', data: { runId: 'r1', personaId: 'researcher', phase: 'limit', message: '[AUTO_TOOL_LIMIT] stopped.' } },
    ]);

    const notices = () => state.entries.filter(
      (entry): entry is Extract<Entry, { kind: 'notice' }> => entry.kind === 'notice',
    );
    expect(notices().filter((entry) => entry.content.includes('still generating'))).toHaveLength(1);
    expect(notices()).toEqual(expect.arrayContaining([
      expect.objectContaining({ content: expect.stringContaining('Request timed out; retrying') }),
      expect.objectContaining({ level: 'error', content: expect.stringContaining('AUTO_TOOL_LIMIT') }),
    ]));

    state = applyEvent(state, {
      type: 'subagent_finished',
      data: { runId: 'r1', personaId: 'researcher', ok: true, report: 'done' },
    });
    expect(notices().some((entry) => entry.content.includes('still generating'))).toBe(false);
  });
})

describe('group paths (collapsible tree)', () => {
  const bubbles = (s: ViewState) =>
    s.entries.filter((e): e is Extract<Entry, { kind: 'assistant' }> => e.kind === 'assistant');

  it('nests a subagent turn under its persona, and a workflow turn under its step', () => {
    const state = replay(seedFromSnapshot(snapshot()), [
      { type: 'subagent_started', data: { personaId: 'coder', personaName: 'Coder++', instruction: 'x' } },
      { type: 'subagent_message', data: { personaId: 'coder', content: 'my own turn' } },
      { type: 'subagent_transition', data: { personaId: 'coder', to: 'code', source: 'primary' } },
      { type: 'subagent_message', data: { personaId: 'coder', source: 'primary', content: 'council edit' } },
    ]);
    const own = bubbles(state).find((b) => b.content === 'my own turn')!;
    const inStep = bubbles(state).find((b) => b.content === 'council edit')!;
    // Before any transition the subagent's own turn sits directly in its box;
    // once its workflow transitions, the turn nests in that step.
    expect(own.path).toEqual(['coder']);
    expect(inStep.path).toEqual(['coder', 'coder/code', 'coder/code#1']);
  });

  it('registers friendly labels for the persona and step boxes', () => {
    const state = replay(seedFromSnapshot(snapshot()), [
      { type: 'subagent_started', data: { personaId: 'coder', personaName: 'Coder++', instruction: 'x' } },
      { type: 'subagent_transition', data: { personaId: 'coder', from: 'review', to: 'reviewSecondary' } },
      { type: 'subagent_message', data: { personaId: 'coder', source: 'reviewSecondary', content: 'r' } },
    ]);
    expect(state.groupLabels['coder']).toBe('Coder++');
    expect(state.groupLabels['coder/reviewSecondary']).toBe('review → reviewSecondary');
  });

  it('keeps main-agent turns at the root (no path)', () => {
    const state = replay(seedFromSnapshot(snapshot()), [
      { type: 'message_assistant', data: { content: 'top level' } },
    ]);
    expect(bubbles(state)[0].path).toBeUndefined();
  });

  it('nests a chat\'s directly-run sub-workflow under its container', () => {
    const state = replay(seedFromSnapshot(snapshot()), [
      { type: 'subworkflow_started', data: { workflowId: 'coding-council' } },
      { type: 'subworkflow_agent_message', data: { source: 'primary', content: 'edit' } },
    ]);
    // No transition yet, so the message sits directly in the container box.
    const role = bubbles(state).find((b) => b.content === 'edit')!;
    expect(role.path).toEqual(['subworkflow']);
    expect(state.groupLabels['subworkflow']).toContain('coding-council');
  });

  it('groups a sub-workflow step\'s reasoning, tools and content under that step', () => {
    const state = replay(seedFromSnapshot(snapshot()), [
      { type: 'subworkflow_started', data: { workflowId: 'coding-council' } },
      { type: 'subworkflow_transition', data: { fromState: 'plan', toState: 'code' } },
      { type: 'subworkflow_agent_message', data: { source: 'coder', content: 'writing', thinking: 'hmm' } },
      { type: 'subworkflow_tool_call', data: { id: 't1', name: 'edit', source: 'coder' } },
      { type: 'subworkflow_tool_result', data: { id: 't1', name: 'edit', result: 'ok' } },
    ]);
    const bubble = bubbles(state).find((b) => b.content === 'writing')!;
    // reasoning + text + the tool call all live in one bubble, scoped to step 1.
    expect(bubble.path).toEqual(['subworkflow', 'subworkflow/code', 'subworkflow/code#1']);
    expect(bubble.tools.map((t) => t.name)).toContain('edit');
    expect(bubble.segments.some((s) => s.kind === 'thinking')).toBe(true);
    expect(bubble.segments.some((s) => s.kind === 'tools')).toBe(true);
    expect(state.groupLabels['subworkflow/code']).toBe('plan → code');
  });

  it('gives a subagent\'s delegated workflow the same per-step nesting', () => {
    const state = replay(seedFromSnapshot(snapshot()), [
      {
        type: 'subagent_started',
        data: { personaId: 'coder-plus-plus', personaName: 'Coder++', instruction: 'fix it' },
      },
      {
        type: 'subagent_transition',
        data: { personaId: 'coder-plus-plus', from: 'plan', to: 'code', source: 'primary' },
      },
      {
        type: 'subagent_message',
        data: { personaId: 'coder-plus-plus', source: 'primary', content: 'patching', thinking: 'why' },
      },
      {
        type: 'subagent_tool_call',
        data: { personaId: 'coder-plus-plus', source: 'primary', id: 's1', name: 'edit' },
      },
      { type: 'subagent_tool_result', data: { id: 's1', name: 'edit', result: 'ok' } },
    ]);
    const bubble = bubbles(state).find((b) => b.content === 'patching')!;
    expect(bubble.path).toEqual([
      'coder-plus-plus',
      'coder-plus-plus/code',
      'coder-plus-plus/code#1',
    ]);
    expect(bubble.tools.map((t) => t.name)).toContain('edit');
    expect(bubble.segments.some((s) => s.kind === 'tools')).toBe(true);
    expect(state.groupLabels['coder-plus-plus']).toBe('Coder++');
    expect(state.groupLabels['coder-plus-plus/code']).toBe('plan → code');
  });

  it('gives concurrent runs of the SAME persona a box each, and closes each on its own finish', () => {
    // Parallel delegation runs several researchers at once; one shared box
    // would interleave their work. Events carry run ids, so each gets its own.
    const r = (runId: string) => ({ runId, personaId: 'researcher' });
    let state = replay(seedFromSnapshot(snapshot()), [
      { type: 'subagent_started', seq: 1, data: { ...r('r1'), personaName: 'Researcher', instruction: 'ggml' } },
      { type: 'subagent_started', seq: 2, data: { ...r('r2'), personaName: 'Researcher', instruction: 'llama' } },
      { type: 'subagent_started', seq: 3, data: { ...r('r3'), personaName: 'Researcher', instruction: 'server' } },
      { type: 'subagent_message', seq: 4, data: { ...r('r2'), content: 'from two' } },
      { type: 'subagent_message', seq: 5, data: { ...r('r1'), content: 'from one' } },
      { type: 'subagent_message', seq: 6, data: { ...r('r3'), content: 'from three' } },
    ]);
    expect(bubbles(state).find((b) => b.content === 'from one')!.path).toEqual(['researcher']);
    expect(bubbles(state).find((b) => b.content === 'from two')!.path).toEqual(['researcher~2']);
    expect(bubbles(state).find((b) => b.content === 'from three')!.path).toEqual(['researcher~3']);
    expect(concurrentSubagentRuns(state)).toBe(3);

    state = replay(state, [
      { type: 'subagent_finished', seq: 7, data: { ...r('r2'), ok: true } },
      { type: 'subagent_message', seq: 8, data: { ...r('r1'), content: 'still one' } },
    ]);
    expect(bubbles(state).find((b) => b.content === 'still one')!.path).toEqual(['researcher']);
    expect(concurrentSubagentRuns(state)).toBe(2);

    // Once all have finished, the next delegation opens a fresh box.
    state = replay(state, [
      { type: 'subagent_finished', seq: 9, data: { ...r('r1'), ok: true } },
      { type: 'subagent_finished', seq: 10, data: { ...r('r3'), ok: true } },
      { type: 'message_assistant', seq: 11, data: { content: 'summary' } },
      { type: 'subagent_started', seq: 12, data: { ...r('r4'), instruction: 'next' } },
      { type: 'subagent_message', seq: 13, data: { ...r('r4'), content: 'from four' } },
    ]);
    expect(bubbles(state).find((b) => b.content === 'from four')!.path).toEqual(['researcher~4']);
    expect(concurrentSubagentRuns(state)).toBe(1);
  });

  it('keeps concurrent subagents\' steps independent', () => {
    const state = replay(seedFromSnapshot(snapshot()), [
      { type: 'subagent_started', data: { personaId: 'a', personaName: 'A' } },
      { type: 'subagent_started', data: { personaId: 'b', personaName: 'B' } },
      { type: 'subagent_transition', data: { personaId: 'a', source: 'wf', to: 'one' } },
      { type: 'subagent_transition', data: { personaId: 'b', source: 'wf', to: 'two' } },
      // Workflow-sourced, as the bridge always tags them; a message WITHOUT a
      // source is the persona's own and stays out of the step.
      { type: 'subagent_message', data: { personaId: 'a', source: 'wf', content: 'from a' } },
      { type: 'subagent_message', data: { personaId: 'b', source: 'wf', content: 'from b' } },
    ]);
    expect(bubbles(state).find((b) => b.content === 'from a')!.path).toEqual(['a', 'a/one', 'a/one#1']);
    expect(bubbles(state).find((b) => b.content === 'from b')!.path).toEqual(['b', 'b/two', 'b/two#1']);
  });

  it('folds a revisited state into one step with separate iterations', () => {
    const state = replay(seedFromSnapshot(snapshot()), [
      { type: 'subworkflow_started', data: { workflowId: 'x' } },
      { type: 'subworkflow_transition', data: { toState: 'prove' } },
      { type: 'subworkflow_agent_message', data: { source: 'prover', content: 'round 1' } },
      { type: 'subworkflow_transition', data: { toState: 'skeptic' } },
      { type: 'subworkflow_transition', data: { toState: 'prove' } },
      { type: 'subworkflow_agent_message', data: { source: 'prover', content: 'round 2' } },
    ]);
    const first = bubbles(state).find((b) => b.content === 'round 1')!;
    const second = bubbles(state).find((b) => b.content === 'round 2')!;
    // Both rounds live in the SAME step box (a debate loop is one box, not two)…
    expect(first.path?.[1]).toBe('subworkflow/prove');
    expect(second.path?.[1]).toBe('subworkflow/prove');
    // …but stay separable as iteration 1 and 2.
    expect(first.path?.[2]).toBe('subworkflow/prove#1');
    expect(second.path?.[2]).toBe('subworkflow/prove#2');
    expect(stepOf(state, 'subworkflow/prove')?.iterations).toBe(2);
    // A looped state drops the "from → to" arrow and titles itself by state.
    expect(state.groupLabels['subworkflow/prove']).toBe('prove');
  });
});

describe('foreach folding and meters', () => {
  it('meters a step from the engine’s authoritative X of Y', () => {
    const state = replay(seedFromSnapshot(snapshot()), [
      { type: 'subworkflow_started', data: { workflowId: 'internet-researcher' } },
      { type: 'subworkflow_foreach', data: { state: 'process_source', gateway: 'scan', completed: 12, total: 49 } },
      { type: 'subworkflow_transition', data: { toState: 'process_source' } },
    ]);
    expect(stepMeter(state, 'subworkflow/process_source')).toEqual({ completed: 12, total: 49 });
  });

  it('accepts foreach progress that arrives before the first transition', () => {
    const state = replay(seedFromSnapshot(snapshot()), [
      { type: 'subworkflow_started', data: { workflowId: 'x' } },
      { type: 'subworkflow_foreach', data: { state: 'worker', completed: 0, total: 5 } },
    ]);
    expect(stepOf(state, 'subworkflow/worker')).toMatchObject({ total: 5, iterations: 0 });
    expect(state.groupLabels['subworkflow/worker']).toBe('worker');
  });

  it('falls back to the iteration count when the engine reports no total', () => {
    const state = replay(seedFromSnapshot(snapshot()), [
      { type: 'subworkflow_started', data: { workflowId: 'x' } },
      { type: 'subworkflow_transition', data: { toState: 'prove' } },
      { type: 'subworkflow_transition', data: { toState: 'skeptic' } },
      { type: 'subworkflow_transition', data: { toState: 'prove' } },
    ]);
    expect(stepMeter(state, 'subworkflow/prove')).toEqual({ completed: 2, total: undefined });
  });

  it('does not meter a state visited once', () => {
    const state = replay(seedFromSnapshot(snapshot()), [
      { type: 'subworkflow_started', data: { workflowId: 'x' } },
      { type: 'subworkflow_transition', data: { toState: 'plan' } },
    ]);
    expect(stepMeter(state, 'subworkflow/plan')).toBeUndefined();
  });

  it('hides a lone iteration wrapper but shows it once a state loops', () => {
    let state = replay(seedFromSnapshot(snapshot()), [
      { type: 'subworkflow_started', data: { workflowId: 'x' } },
      { type: 'subworkflow_transition', data: { toState: 'prove' } },
    ]);
    // One visit: the iteration box is pure chrome, so renderers skip it.
    expect(isGroupVisible(state, 'subworkflow/prove#1')).toBe(false);
    // The step box itself is always shown.
    expect(isGroupVisible(state, 'subworkflow/prove')).toBe(true);
    state = applyEvent(state, { type: 'subworkflow_transition', data: { toState: 'prove' } });
    // Two visits: iterations become meaningful and are rendered.
    expect(isGroupVisible(state, 'subworkflow/prove#1')).toBe(true);
    expect(isGroupVisible(state, 'subworkflow/prove#2')).toBe(true);
  });
});

describe('errors in the flow', () => {
  const notices = (s: ViewState) => s.entries.filter((e) => e.kind === 'notice');

  it('records a failure in the transcript, not the top banner', () => {
    const state = replay(seedFromSnapshot(snapshot()), [
      { type: 'error', data: { error: 'Provider returned an empty response 3 times' } },
    ]);
    // The banner is reserved for "can't reach the server" — a run failure belongs
    // where it happened, so the user can see WHEN.
    expect(state.error).toBeUndefined();
    expect(notices(state)).toHaveLength(1);
    expect(state.status).toBe('error');
  });

  it('keeps a genuine failure across the next turn', () => {
    const state = replay(seedFromSnapshot(snapshot()), [
      { type: 'error', data: { error: 'Provider returned an empty response 3 times' } },
    ]);
    pushOptimisticUser(state, 'try again');
    // Unlike an abort, a fault is a lasting record of the run.
    expect(notices(state)).toHaveLength(1);
  });

  it('places the failure inside the step that was running', () => {
    const state = replay(seedFromSnapshot(snapshot()), [
      { type: 'subworkflow_started', data: { workflowId: 'wf' } },
      { type: 'subworkflow_transition', data: { toState: 'review' } },
      { type: 'subworkflow_agent_message', data: { source: 'r', content: 'looking' } },
      { type: 'error', data: { error: 'boom' } },
    ]);
    const notice = notices(state).at(-1) as Extract<Entry, { kind: 'notice' }>;
    expect(notice.path?.[1]).toBe('subworkflow/review');
  });

  it('leaves a failure at the root when nothing nested was running', () => {
    const state = replay(seedFromSnapshot(snapshot()), [
      { type: 'message_user', data: { content: 'hi', timestamp: '2026-01-01T00:00:00.000Z' } },
      { type: 'error', data: { error: 'boom' } },
    ]);
    expect((notices(state).at(-1) as Extract<Entry, { kind: 'notice' }>).path).toBeUndefined();
  });
});

describe('helpers for renderers', () => {
  it('titles a box from its registered label, else the last segment of its key', () => {
    const state = seedFromSnapshot(snapshot());
    state.groupLabels['coder'] = 'Coder';
    expect(groupLabel(state, 'coder')).toBe('Coder');
    expect(groupLabel(state, 'coder/primary')).toBe('primary');
    expect(groupLabel(state, 'plain')).toBe('plain');
  });

  it('reads a cut call or result whole from its stored event', () => {
    expect(wholePayloadOf({ type: 'tool_call', data: { arguments: { path: 'a' } } })).toEqual({ args: { path: 'a' } });
    expect(wholePayloadOf({ type: 'subagent_tool_call', data: { arguments: 'x' } })).toEqual({ args: 'x' });
    expect(wholePayloadOf({ type: 'tool_call_requested', data: { toolCall: { arguments: { q: 1 } } } })).toEqual({ args: { q: 1 } });
    expect(wholePayloadOf({ type: 'subagent_tool_result', data: { result: 'long' } })).toEqual({ result: 'long' });
  });

  it('words a held goal and recognises the coding CLIs', () => {
    expect(goalStateLabel({ state: 'on', stoppedAt: 't' })).toBe('on hold');
    expect(goalStateLabel({ state: 'paused' })).toBe('paused');
    expect(isCodingProvider('codex')).toBe(true);
    expect(isCodingProvider('openai')).toBe(false);
  });
});

describe('a message from another session', () => {
  it('reads from=session and the sender id off a queued message', () => {
    let state = seedFromSnapshot(snapshot({ status: 'running' }));
    state = applyEvent(state, {
      type: 'message_queued',
      data: { id: 'q1', content: 'please check the parser', mode: 'steer', at: '2026-12-05T10:00:00Z', from: 'session', fromSessionId: 'sess-abc', hops: 1 },
    } as SessionEventLike);
    expect(state.queued).toHaveLength(1);
    expect(state.queued[0]).toMatchObject({ from: 'session', fromSessionId: 'sess-abc', hops: 1 });
  });

  it('ignores a from=session queue entry that names no sender', () => {
    let state = seedFromSnapshot(snapshot({ status: 'running' }));
    state = applyEvent(state, {
      type: 'message_queued',
      data: { id: 'q1', content: 'x', mode: 'queue', at: '2026-12-05T10:00:00Z', from: 'session' },
    } as SessionEventLike);
    expect(state.queued[0]).not.toHaveProperty('from');
  });

  it('keeps a stored queued message with no from as the user\'s', () => {
    let state = seedFromSnapshot(snapshot({ status: 'running' }));
    state = applyEvent(state, {
      type: 'message_queued',
      data: { id: 'q1', content: 'typed by hand', mode: 'queue', at: '2026-12-05T10:00:00Z' },
    } as SessionEventLike);
    expect(state.queued[0]).not.toHaveProperty('from');
  });

  it('marks the delivered bubble with the sender, and its steered text is not the user\'s', () => {
    let state = seedFromSnapshot(snapshot({ status: 'running' }));
    state = applyEvent(state, {
      type: 'message_user',
      data: { content: 'please check the parser', timestamp: '2026-12-05T10:00:01Z', queueId: 'q1', delivery: 'steer', from: 'session', fromSessionId: 'sess-abc', hops: 2 },
    } as SessionEventLike);
    const users = visibleEntries(state).filter((entry) => entry.kind === 'user') as Array<Extract<Entry, { kind: 'user' }>>;
    expect(users).toHaveLength(1);
    expect(users[0]).toMatchObject({ from: 'session', fromSessionId: 'sess-abc', hops: 2, delivery: 'steer' });
  });

  it('keeps a user message with no origin exactly as it was', () => {
    let state = seedFromSnapshot(snapshot({ status: 'idle' }));
    state = applyEvent(state, { type: 'message_user', data: { content: 'hi', timestamp: '2026-12-05T10:00:02Z' } } as SessionEventLike);
    const users = visibleEntries(state).filter((entry) => entry.kind === 'user');
    expect(users[0]).not.toHaveProperty('from');
  });

  it('restores a session-sent message\'s sender across replay_window and replay_complete', () => {
    const events: SessionEventLike[] = [
      { type: 'message_queued', data: { id: 'q1', content: 'check the parser', mode: 'queue', at: '2026-12-05T10:00:00Z', from: 'session', fromSessionId: 'sess-abc', hops: 1 } },
      { type: 'replay_window', data: { fromSeq: 3 } },
      { type: 'message_user', data: { content: 'check the parser', timestamp: '2026-12-05T10:00:05Z', queueId: 'q1', delivery: 'queue', from: 'session', fromSessionId: 'sess-abc', hops: 1 } },
      { type: 'replay_complete', data: { status: 'idle' } },
    ];
    const state = replay(seedFromSnapshot(snapshot({ status: 'running' })), events);
    expect(state.queued).toHaveLength(0);
    const users = visibleEntries(state).filter((entry) => entry.kind === 'user') as Array<Extract<Entry, { kind: 'user' }>>;
    expect(users).toHaveLength(1);
    expect(users[0]).toMatchObject({ content: 'check the parser', from: 'session', fromSessionId: 'sess-abc', hops: 1 });
  });
});
