/**
 * Tests for the terminal renderer.
 *
 * These pin the behaviours that are easy to regress and awkward to eyeball: a
 * streamed token must not break its line, a lone-iteration wrapper must not
 * indent, and a looped state must show its X-of-Y rather than silently stalling.
 */
import { applyEvent, initialState, type SessionEventLike } from '@syndatis-agent/session-view';
import { describe, expect, it } from 'vitest';

import { TranscriptRenderer } from '../../src/lib/transcript-renderer.js';

/** Render a fresh state through the events, capturing plain (uncoloured) output. */
function paint(events: SessionEventLike[], opts = {}): string {
  let out = '';
  const renderer = new TranscriptRenderer({ ...opts, write: (t) => (out += t) });
  let state = initialState();
  for (const e of events) {
    state = applyEvent(state, e);
    renderer.render(state);
  }
  // Strip ANSI so assertions read on content, not colour.
  return out.replace(/\[[0-9;]*m/g, '');
}

describe('TranscriptRenderer', () => {
  it('streams token deltas onto one line', () => {
    const out = paint([
      { type: 'token', data: { delta: 'PONG ' } },
      { type: 'token', data: { delta: 'PONG' } },
    ]);
    expect(out).toContain('PONG PONG');
    expect(out).not.toContain('PONG \nPONG');
  });

  it('shows a tool call by its wfDescription, keeping the real name alongside', () => {
    const out = paint([
      {
        type: 'tool_call',
        data: { id: 't1', name: 'fs_read', arguments: { wfDescription: 'Read the header', path: 'a.h' } },
      },
    ]);
    expect(out).toContain('Read the header');
    expect(out).toContain('(fs_read)');
  });

  it('does not indent for a state visited once', () => {
    const out = paint([
      { type: 'subworkflow_started', data: { workflowId: 'wf' } },
      { type: 'subworkflow_transition', data: { fromState: 'plan', toState: 'code' } },
      { type: 'subworkflow_agent_message', data: { source: 'coder', content: 'patching' } },
    ]);
    // The step box is announced, but its single iteration adds no extra level.
    expect(out).toContain('▸ plan → code');
    expect(out).not.toMatch(/▸ 1$/m);
  });

  it('reports foreach progress as it advances', () => {
    const out = paint([
      { type: 'subworkflow_started', data: { workflowId: 'internet-researcher' } },
      { type: 'subworkflow_transition', data: { toState: 'process_source' } },
      { type: 'subworkflow_foreach', data: { state: 'process_source', completed: 1, total: 49 } },
      { type: 'subworkflow_foreach', data: { state: 'process_source', completed: 2, total: 49 } },
    ]);
    expect(out).toContain('1/49');
    expect(out).toContain('2/49');
  });

  it('does not repeat an unchanged progress reading', () => {
    const out = paint([
      { type: 'subworkflow_started', data: { workflowId: 'wf' } },
      { type: 'subworkflow_foreach', data: { state: 'w', completed: 3, total: 9 } },
      { type: 'subworkflow_foreach', data: { state: 'w', completed: 3, total: 9 } },
    ]);
    expect(out.match(/3\/9/g) ?? []).toHaveLength(1);
  });

  it('hides reasoning unless asked, and shows it when asked', () => {
    const events: SessionEventLike[] = [
      { type: 'reasoning_token', data: { delta: 'my private thoughts' } },
      { type: 'token', data: { delta: 'the answer' } },
    ];
    expect(paint(events)).not.toContain('my private thoughts');
    expect(paint(events, { showReasoning: true })).toContain('my private thoughts');
  });

  it('marks a failed tool call distinctly from a successful one', () => {
    const ok = paint([
      { type: 'tool_call', data: { id: 'a', name: 'build' } },
      { type: 'tool_result', data: { id: 'a', name: 'build', result: 'fine' } },
    ]);
    const bad = paint([
      { type: 'tool_call', data: { id: 'b', name: 'build' } },
      { type: 'tool_result', data: { id: 'b', name: 'build', error: 'boom' } },
    ]);
    expect(ok).toContain('✓ build');
    expect(bad).toContain('✗ build');
  });
});

describe('errors in the flow', () => {
  it('marks an execution error distinctly where it happened', () => {
    const out = paint([
      { type: 'message_user', data: { content: 'go', timestamp: '2026-01-01T00:00:00.000Z' } },
      { type: 'error', data: { error: 'Provider returned an empty response 3 times' } },
    ]);
    expect(out).toContain('✗ error');
    expect(out).toContain('Provider returned an empty response 3 times');
  });

  it('nests the error inside the step that was running', () => {
    const out = paint([
      { type: 'subworkflow_started', data: { workflowId: 'wf' } },
      { type: 'subworkflow_transition', data: { toState: 'review' } },
      { type: 'subworkflow_agent_message', data: { source: 'r', content: 'looking' } },
      { type: 'error', data: { error: 'boom' } },
    ]);
    // Indented under the step box rather than flush at the root.
    expect(out).toMatch(/\n\s+✗ error boom/);
  });
});
