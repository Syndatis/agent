import { describe, expect, it } from 'vitest';

import type { Message } from '../../src/classes/LLMExecutor.js';
import { INTERRUPTED_TOOL_RESULT, repairToolExchanges } from '../../src/lib/history-repair.js';

/**
 * A history checkpointed between a tool call and its result — the shape a
 * power cut leaves behind — must come back dispatchable, without losing the
 * calls that did complete.
 */
const user = (content: string): Message => ({ role: 'user', content });
const assistant = (content: string): Message => ({ role: 'assistant', content });
const calls = (...ids: string[]): Message => ({
  role: 'assistant',
  content: '',
  tool_calls: ids.map((id) => ({ id, name: 'kb_add', arguments: { title: id } })),
});
const result = (id: string, content = `result of ${id}`): Message => ({ role: 'tool', tool_call_id: id, content });

describe('repairToolExchanges', () => {
  it('leaves a valid history untouched', () => {
    const history = [user('go'), calls('a', 'b'), result('a'), result('b'), assistant('done'), user('more')];
    const repair = repairToolExchanges(history);
    expect(repair).toMatchObject({ filled: 0, dropped: 0 });
    expect(repair.messages).toEqual(history);
  });

  it('answers a trailing tool call that never got its result', () => {
    // The live case: the run died after the assistant asked for two calls
    // and only the first result was checkpointed.
    const repair = repairToolExchanges([user('go'), calls('a', 'b'), result('a')]);
    expect(repair).toMatchObject({ filled: 1, dropped: 0 });
    expect(repair.messages).toEqual([
      user('go'),
      calls('a', 'b'),
      result('a'),
      { role: 'tool', tool_call_id: 'b', content: INTERRUPTED_TOOL_RESULT },
    ]);
  });

  it('keeps the results that were recorded — those are side effects already performed', () => {
    const repair = repairToolExchanges([user('go'), calls('a', 'b', 'c'), result('a'), result('b')]);
    const tools = repair.messages.filter((m) => m.role === 'tool') as Array<{ tool_call_id: string; content: string }>;
    expect(tools.map((t) => t.tool_call_id)).toEqual(['a', 'b', 'c']);
    expect(tools[0].content).toBe('result of a');
    expect(tools[2].content).toBe(INTERRUPTED_TOOL_RESULT);
  });

  it('repairs an incomplete exchange in the middle of the history too', () => {
    const repair = repairToolExchanges([user('go'), calls('a'), assistant('I gave up on that'), user('next')]);
    expect(repair.filled).toBe(1);
    expect(repair.messages.map((m) => m.role)).toEqual(['user', 'assistant', 'tool', 'assistant', 'user']);
  });

  it('drops a tool result that answers no call', () => {
    const repair = repairToolExchanges([user('go'), result('ghost'), calls('a'), result('a'), result('a')]);
    expect(repair).toMatchObject({ filled: 0, dropped: 2 });
    expect(repair.messages).toEqual([user('go'), calls('a'), result('a')]);
  });

  it('gives a call without an id one, and answers it under that id', () => {
    const history: Message[] = [
      user('go'),
      { role: 'assistant', content: '', tool_calls: [{ name: 'fs_read', arguments: {} }] },
    ];
    const repair = repairToolExchanges(history);
    const call = (repair.messages[1] as { tool_calls: Array<{ id: string }> }).tool_calls[0];
    expect(call.id).toMatch(/^repaired_/);
    expect(repair.messages[2]).toEqual({ role: 'tool', tool_call_id: call.id, content: INTERRUPTED_TOOL_RESULT });
  });

  it('does not mutate its input', () => {
    const history = [user('go'), calls('a')];
    const snapshot = JSON.stringify(history);
    repairToolExchanges(history);
    expect(JSON.stringify(history)).toBe(snapshot);
  });
});
