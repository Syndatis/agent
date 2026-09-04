import { describe, expect, test } from 'vitest';

import { decodeEventLog, encodeEventLog } from '../../../src/instrumentation/event-log.js';
import { synthesizeEventLog } from '../../../src/sessions/message-events.js';
import type { SessionMessage } from '../../../src/sessions/types.js';

/**
 * Backfilling a legacy chat's transcript into the event vocabulary. This has
 * to be lossless for everything that WAS persisted (users, assistants, tool
 * calls + results) and skip what never renders (system / tool rows), so a
 * resumed legacy session presents a complete `hasEventLog` transcript.
 */
describe('synthesizeEventLog', () => {
  const messages: SessionMessage[] = [
    { role: 'system', content: 'you are a bot', timestamp: 't0' },
    { role: 'user', content: 'hi', timestamp: 't1' },
    {
      role: 'assistant',
      content: 'done',
      thinking: 'let me look',
      timestamp: 't2',
      toolCalls: [
        { id: 'a1', name: 'read_file', arguments: { path: '/x' }, result: { ok: true } },
        { id: 'a2', name: 'grep', arguments: { q: 'z' }, error: 'no matches' },
      ],
    },
    { role: 'user', content: 'thanks', timestamp: 't3' },
    { role: 'assistant', content: 'welcome', timestamp: 't4' },
  ];

  test('emits user/assistant/tool events in order, skipping system', () => {
    const log = synthesizeEventLog(messages);
    expect(log.map((e) => e.event.type)).toEqual([
      'message_user', // hi
      'tool_call', // a1
      'tool_result', // a1
      'tool_call', // a2
      'tool_result', // a2
      'message_assistant', // done
      'message_user', // thanks
      'message_assistant', // welcome
    ]);
    // Seqs are strictly increasing so importLog's counter lands past the end.
    const seqs = log.map((e) => e.seq);
    expect(seqs).toEqual([...seqs].sort((a, b) => a - b));
    expect(new Set(seqs).size).toBe(seqs.length);
  });

  test('carries tool results and errors through faithfully', () => {
    const log = synthesizeEventLog(messages);
    const results = log.filter((e) => e.event.type === 'tool_result').map((e) => e.event.data);
    expect(results[0]).toMatchObject({ id: 'a1', name: 'read_file', result: { ok: true } });
    expect(results[1]).toMatchObject({ id: 'a2', name: 'grep', error: 'no matches' });
    // The failing call carries no `result` key (only `error`), and vice versa.
    expect(results[0]).not.toHaveProperty('error');
    expect(results[1]).not.toHaveProperty('result');
  });

  test('round-trips through the persistence codec', () => {
    const log = synthesizeEventLog(messages);
    expect(decodeEventLog(encodeEventLog(log))).toEqual(log);
  });

  test('empty history yields an empty log', () => {
    expect(synthesizeEventLog([])).toEqual([]);
  });
});
