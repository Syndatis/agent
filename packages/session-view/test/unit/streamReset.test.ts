/**
 * A model stream that fails after part of its reply arrived is sent again,
 * and the server says so with `stream_reset` before the retry streams. The
 * failed attempt's text and reasoning must not stay above the retry's.
 */
import { describe, expect, it } from 'vitest';

import { applyEvent, initialState, type Entry, type SessionEventLike, type ViewState } from '../../src/index.js';

const replay = (events: SessionEventLike[], state: ViewState = initialState()): ViewState => events.reduce(applyEvent, state);
const assistants = (s: ViewState) =>
  s.entries.filter((e): e is Extract<Entry, { kind: 'assistant' }> => e.kind === 'assistant');
const reset: SessionEventLike = { type: 'stream_reset', data: { ephemeral: true } };

describe('stream_reset', () => {
  it('drops what the failed attempt streamed, and the retry streams into a clean bubble', () => {
    const state = replay([
      { type: 'message_user', data: { content: 'hi', timestamp: 't1' } },
      { type: 'reasoning_token', data: { delta: 'Thinking about' } },
      { type: 'token', data: { delta: 'Hello wor' } },
      reset,
      { type: 'reasoning_token', data: { delta: 'Plan' } },
      { type: 'token', data: { delta: 'Hi there' } },
    ]);
    const [bubble] = assistants(state);
    expect(assistants(state)).toHaveLength(1);
    expect(bubble).toMatchObject({ content: 'Hi there', thinking: 'Plan', streaming: true });
    expect(bubble.segments).toEqual([{ kind: 'thinking', text: 'Plan' }, { kind: 'text', text: 'Hi there' }]);
  });

  it('keeps the text and tool calls of earlier rounds in the same turn', () => {
    const state = replay([
      { type: 'message_user', data: { content: 'check', timestamp: 't1' } },
      { type: 'token', data: { delta: 'Let me check.' } },
      { type: 'tool_call', data: { id: 'c1', name: 'fs_read', arguments: { path: 'a.ts' } } },
      { type: 'tool_result', data: { id: 'c1', name: 'fs_read', result: 'ok' } },
      { type: 'reasoning_token', data: { delta: 'It is' } },
      { type: 'token', data: { delta: 'The answer is 4' } },
      reset,
    ]);
    const [bubble] = assistants(state);
    expect(bubble.content).toBe('Let me check.');
    expect(bubble.thinking).toBe('');
    expect(bubble.tools.map((t) => t.id)).toEqual(['c1']);
    expect(bubble.segments.map((s) => s.kind)).toEqual(['text', 'tools']);
  });

  it('finds the bubble past a notice that arrived after it', () => {
    const state = replay([
      { type: 'message_user', data: { content: 'go', timestamp: 't1' } },
      { type: 'token', data: { delta: 'partial' } },
      { type: 'prompt_execution_error', data: { error: 'stream stalled, retrying' } },
      reset,
      { type: 'token', data: { delta: 'whole answer' } },
      { type: 'message_assistant', data: { content: 'whole answer' } },
    ]);
    expect(assistants(state).map((a) => a.content).filter(Boolean)).toEqual(['whole answer']);
    expect(state.entries.some((e) => e.kind === 'assistant' && e.content.includes('partial'))).toBe(false);
  });

  it('leaves finished entries alone', () => {
    const state = replay([
      { type: 'message_user', data: { content: 'one', timestamp: 't1' } },
      { type: 'token', data: { delta: 'First answer' } },
      { type: 'message_assistant', data: { content: 'First answer' } },
      { type: 'done', data: { status: 'completed' } },
      reset,
    ]);
    expect(assistants(state).map((a) => a.content)).toEqual(['First answer']);
  });
});
