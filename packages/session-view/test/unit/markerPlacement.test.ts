/**
 * Where a turn's markers (compaction, the executor's notices, a live update)
 * land: between the tool rounds they came between, not stacked below the
 * turn (notices) or above it (compaction). Later tool calls used to go back
 * into the turn's first bubble, so every notice of a long turn ended up at
 * its bottom.
 */
import { describe, expect, it } from 'vitest';

import { applyEvent, initialState, type Entry, type ViewState } from '../../src/transcript.js';

let seq = 0;
function ev(type: string, data: Record<string, unknown> = {}, emitter = 'chat'): any {
  return { type, data, emitter, seq: ++seq, ts: new Date().toISOString() };
}

function replay(events: any[]): ViewState {
  let state = initialState();
  for (const e of events) state = applyEvent(state, e);
  return state;
}

/** The flow as a reader sees it: one line per entry. */
function shape(entries: Entry[]): string[] {
  return entries.map((e) => {
    if (e.kind === 'assistant') {
      const parts = e.segments.map((s) => (s.kind === 'tools' ? s.ids.join(',') : s.kind === 'text' ? `"${s.text}"` : 'thinking'));
      return `assistant ${parts.join(' ')}`;
    }
    if (e.kind === 'notice') return `notice ${e.content}`;
    if (e.kind === 'narration') return `narration ${e.content}`;
    if (e.kind === 'user') return 'user';
    return e.kind;
  });
}

const round = (id: string, reasoning = true) => [
  ...(reasoning ? [ev('reasoning_token', { delta: `why ${id}` })] : []),
  ev('tool_call', { id, name: 'fs_read', arguments: {} }),
  ev('tool_result', { id, name: 'fs_read', result: 'ok' }),
];

describe('markers inside a chat turn', () => {
  it('puts a notice and a compaction between the rounds they came between', () => {
    const state = replay([
      ev('message_user', { content: 'go' }),
      ...round('t1'),
      ev('executor_notice', { kind: 'loop_guard', message: 'guard' }),
      // No reasoning streamed before this call: it went back into the first bubble.
      ...round('t2', false),
      ev('context_compacted', { originalTokens: 1000, condensedTokens: 400, strategy: 'summarize' }),
      ...round('t3'),
      ev('token', { delta: 'Done.' }),
      ev('message_assistant', { content: 'Done.' }),
      ev('done', { status: 'idle' }),
    ]);
    expect(shape(state.entries)).toEqual([
      'user',
      'assistant thinking t1',
      'notice guard',
      'assistant t2',
      'compaction',
      'assistant thinking t3 "Done."',
    ]);
    expect(state.entries.filter((e) => e.kind === 'assistant' && e.streaming)).toHaveLength(0);
  });

  it('closes the bubble before a marker once the next round opens its own', () => {
    const state = replay([
      ev('message_user', { content: 'go' }),
      ...round('t1'),
      ev('tool_response_truncated', { toolName: 'fs_read', originalLength: 90000, truncatedLength: 45000, persistedTo: '/x/a.log' }),
      ...round('t2'),
    ]);
    const bubbles = state.entries.filter((e): e is Extract<Entry, { kind: 'assistant' }> => e.kind === 'assistant');
    expect(bubbles.map((b) => b.streaming)).toEqual([false, true]);
  });

  it('keeps a round that a marker interrupted mid-text in one bubble, the marker after it', () => {
    const state = replay([
      ev('message_user', { content: 'go' }),
      ev('token', { delta: 'Reading ' }),
      ev('notice', { message: 'skill applied' }),
      ev('token', { delta: 'the file.' }),
      ev('tool_call', { id: 't1', name: 'fs_read', arguments: {} }),
      ev('tool_result', { id: 't1', name: 'fs_read', result: 'ok' }),
      ...round('t2'),
    ]);
    expect(shape(state.entries)).toEqual([
      'user',
      'assistant "Reading the file." t1',
      'notice skill applied',
      'assistant thinking t2',
    ]);
  });

  it('places a live update between rounds too', () => {
    const state = replay([
      ev('message_user', { content: 'go' }),
      ...round('t1'),
      ev('progress_narration', { content: 'Reading the sources.' }),
      ...round('t2', false),
    ]);
    expect(shape(state.entries)).toEqual(['user', 'assistant thinking t1', 'narration Reading the sources.', 'assistant t2']);
  });

  it('drops a retried attempt and keeps one answer after a compaction', () => {
    const state = replay([
      ev('message_user', { content: 'go' }),
      ev('token', { delta: 'Final ans' }),
      ev('stream_reset', { ephemeral: true }),
      ev('context_compacted', { originalTokens: 1000, condensedTokens: 400, strategy: 'summarize' }),
      ev('token', { delta: 'Final answer' }),
      ev('message_assistant', { content: 'Final answer' }),
    ]);
    expect(shape(state.entries)).toEqual(['user', 'compaction', 'assistant "Final answer"']);
  });

  it('files a notice of the chat itself at the root after a subagent box', () => {
    const run = { runId: 'r1', personaId: 'coder' };
    const state = replay([
      ev('message_user', { content: 'go' }),
      ev('tool_call', { id: 's1', name: 'run_subagent', arguments: {} }),
      ev('subagent_started', { ...run, personaName: 'Coder', instruction: 'edit' }),
      ev('subagent_tool_call', { ...run, id: 'c1', name: 'fs_edit', arguments: {} }),
      ev('subagent_finished', { ...run, ok: true }),
      ev('tool_result', { id: 's1', name: 'run_subagent', result: 'done' }),
      ...round('t2'),
      ev('executor_notice', { kind: 'long_turn', message: '100 tool rounds' }),
    ]);
    const notice = state.entries.find((e) => e.kind === 'notice' && e.content === '100 tool rounds');
    expect(notice).toBeDefined();
    expect((notice as { path?: string[] }).path).toBeUndefined();
  });
});

describe('markers inside a subagent run', () => {
  const run = { runId: 'r1', personaId: 'coder' };

  it('does not split the run at its "still generating" heartbeat', () => {
    const state = replay([
      ev('subagent_started', { ...run, personaName: 'Coder', instruction: 'edit' }),
      ev('subagent_tool_call', { ...run, id: 'a', name: 'fs_read', arguments: {} }),
      ev('subagent_progress', { ...run, phase: 'streaming', message: '120 chars after 30s' }),
      ev('subagent_tool_call', { ...run, id: 'b', name: 'fs_read', arguments: {} }),
    ]);
    expect(shape(state.entries)).toEqual([
      'transition',
      'assistant a,b',
      'notice Subagent coder is still generating: 120 chars after 30s',
    ]);
  });

  it('splits the run at a notice of its own', () => {
    const state = replay([
      ev('subagent_started', { ...run, personaName: 'Coder', instruction: 'edit' }),
      ev('subagent_tool_call', { ...run, id: 'a', name: 'fs_read', arguments: {} }),
      ev('subagent_progress', { ...run, phase: 'guard', message: 'refused a repeat' }),
      ev('subagent_tool_call', { ...run, id: 'b', name: 'fs_read', arguments: {} }),
    ]);
    expect(shape(state.entries)).toEqual(['transition', 'assistant a', 'notice Subagent coder: refused a repeat', 'assistant b']);
  });
});

describe('markers inside a workflow step', () => {
  it('puts a compaction in the step box, between its rounds', () => {
    const state = replay([
      ev('agent_start', { type: 'StateMachine', initialState: 'work' }, 'Workflow'),
      ev('tool_call', { id: 'w1', name: 'fs_read', arguments: {} }, 'Workflow'),
      ev('tool_result', { id: 'w1', name: 'fs_read', result: 'ok' }, 'Workflow'),
      ev('context_condensed', { originalTokens: 190000, condensedTokens: 45000, strategy: 'summarize' }, 'Workflow'),
      ev('tool_call', { id: 'w2', name: 'fs_read', arguments: {} }, 'Workflow'),
    ]);
    expect(shape(state.entries)).toEqual(['assistant w1', 'compaction', 'assistant w2']);
    const [first, marker, second] = state.entries as Array<{ path?: string[] }>;
    expect(marker.path).toEqual(first.path);
    expect(second.path).toEqual(first.path);
  });
});
