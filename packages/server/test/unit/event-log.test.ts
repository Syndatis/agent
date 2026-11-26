import { describe, expect, test } from 'vitest';

import {
  decodeEventLog,
  encodeEventLog,
  isEphemeralEvent,
  type BufferedEvent,
} from '../../src/instrumentation/event-log.js';
import { SSEStreamInstrumentation } from '../../src/instrumentation/SSEStreamInstrumentation.js';

/**
 * The persisted transcript is the source of truth for a resumed session, so
 * the codec has to be lossless and its round-trip stable: store(restore(store(X)))
 * must equal store(X), on trees of arbitrary shape. These pin exactly that,
 * plus the SSEStreamInstrumentation export/import that carries the log in and
 * out of the live replay buffer with its sequence ids intact.
 */

/**
 * A deliberately gnarly event log: multiple turns, a nested subagent subtree
 * with its own tool calls, deep/awkward payloads (unicode, nested objects,
 * arrays, nulls, empty strings), and non-contiguous seq ids. If anything in
 * the tree can be lost or reordered, a round-trip over this surfaces it.
 */
function complexLog(): BufferedEvent[] {
  return [
    { seq: 1, event: { type: 'message_user', data: { content: 'Investigate the PR 🍋', timestamp: '2026-07-20T10:00:00.000Z' } } },
    { seq: 2, event: { type: 'tool_call', data: { id: 't1', name: 'run_subagent', arguments: { persona: 'simplecoder', instruction: 'read the diff' } } } },
    { seq: 3, event: { type: 'subagent_started', data: { personaId: 'simplecoder', personaName: 'SimpleCoder', instruction: 'read the diff' } } },
    { seq: 4, event: { type: 'subagent_tool_call', data: { id: 'st1', name: 'read_file', personaId: 'simplecoder', arguments: { path: '/a/b.ts', ranges: [[1, 40], [80, 120]] } } } },
    { seq: 5, event: { type: 'subagent_tool_result', data: { id: 'st1', name: 'read_file', personaId: 'simplecoder', result: { bytes: 2048, snippet: 'export const x = 1;\n' } } } },
    { seq: 6, event: { type: 'subagent_tool_call', data: { id: 'st2', name: 'grep', personaId: 'simplecoder', arguments: { pattern: 'finalize', flags: null } } } },
    { seq: 7, event: { type: 'subagent_tool_result', data: { id: 'st2', name: 'grep', personaId: 'simplecoder', error: 'no matches', result: undefined } } },
    { seq: 8, event: { type: 'subagent_finished', data: { personaId: 'simplecoder', ok: true, report: 'The diff renames the identifier; see line 42.', turns: 4 } } },
    { seq: 9, event: { type: 'tool_result', data: { id: 't1', name: 'run_subagent', result: 'The diff renames the identifier; see line 42.' } } },
    { seq: 10, event: { type: 'token_usage_updated', data: { usage: { inputTokens: 62208, outputTokens: 123, totalTokens: 62331 }, maxContextSize: 128000, usagePercent: 48.7 } } },
    // Non-contiguous seq (token deltas would have consumed ids in between).
    { seq: 25, event: { type: 'message_assistant', data: { content: 'The mystery identifier is `foo` — renamed at line 42.', thinking: 'checked the diff', timestamp: '2026-07-20T10:00:05.000Z' } } },
    { seq: 26, event: { type: 'done', data: { status: 'completed' } } },
    // A second turn, so multi-turn ordering is covered too.
    { seq: 27, event: { type: 'message_user', data: { content: 'And the second one?', timestamp: '2026-07-20T10:01:00.000Z' } } },
    { seq: 28, event: { type: 'subagent_started', data: { personaId: 'researcher', personaName: 'Researcher', instruction: '' } } },
    { seq: 29, event: { type: 'subagent_finished', data: { personaId: 'researcher', ok: false, error: 'gave up: needs a tool it lacks' } } },
    { seq: 30, event: { type: 'message_assistant', data: { content: 'No second identifier.', timestamp: '2026-07-20T10:01:03.000Z' } } },
    { seq: 31, event: { type: 'done', data: { status: 'completed' } } },
  ];
}

describe('event-log codec', () => {
  test('decode(encode(X)) is lossless for a complex tree', () => {
    const x = complexLog();
    // JSON drops `undefined` object fields — normalise X the same way the wire
    // does so "lossless" is measured against what actually crosses it.
    const wire = JSON.parse(JSON.stringify(x)) as BufferedEvent[];
    expect(decodeEventLog(encodeEventLog(x))).toEqual(wire);
  });

  test('store(restore(store(X))) === store(X) — round-trip is a fixed point', () => {
    const x = complexLog();
    const once = encodeEventLog(x);
    const twice = encodeEventLog(decodeEventLog(once));
    const thrice = encodeEventLog(decodeEventLog(twice));
    expect(twice).toEqual(once);
    expect(thrice).toEqual(once);
  });

  test('malformed entries are dropped; valid ones survive, and dropping is stable', () => {
    const raw = JSON.stringify([
      { seq: 1, event: { type: 'message_user', data: { content: 'ok' } } },
      { seq: 'nope', event: { type: 'x', data: {} } }, // bad seq
      { seq: 2, event: { data: {} } }, // event has no type
      { seq: 3 }, // no event
      null,
      42,
      { seq: 4, event: { type: 'done', data: { status: 'completed' } } },
    ]);
    const decoded = decodeEventLog(raw);
    expect(decoded.map((e) => e.seq)).toEqual([1, 4]);
    // Re-encoding then decoding keeps exactly the survivors — stable.
    expect(decodeEventLog(encodeEventLog(decoded))).toEqual(decoded);
  });

  test('empty / null / garbage decode to an empty log', () => {
    expect(decodeEventLog('')).toEqual([]);
    expect(decodeEventLog(null)).toEqual([]);
    expect(decodeEventLog(undefined)).toEqual([]);
    expect(decodeEventLog('not json')).toEqual([]);
    expect(decodeEventLog('{"not":"an array"}')).toEqual([]);
    expect(decodeEventLog(encodeEventLog([]))).toEqual([]);
  });
});

describe('SSEStreamInstrumentation export/import', () => {
  test('export → encode → decode → import preserves the log and its seq ids', () => {
    const a = new SSEStreamInstrumentation(50_000);
    for (const { event } of complexLog()) {
      // emit assigns its own seq; token deltas would be excluded, but our
      // sample has none, so every event lands in the buffer.
      a.emit(event as never);
    }
    const exported = a.exportLog();
    expect(exported).toHaveLength(complexLog().length);

    const b = new SSEStreamInstrumentation(50_000);
    b.importLog(decodeEventLog(encodeEventLog(exported)));

    expect(b.exportLog()).toEqual(exported);
  });

  test('replay after import reproduces the same frames a live client would have seen', () => {
    const a = new SSEStreamInstrumentation(50_000);
    for (const { event } of complexLog()) a.emit(event as never);
    const exported = a.exportLog();

    const restored = new SSEStreamInstrumentation(50_000);
    restored.importLog(decodeEventLog(encodeEventLog(exported)));

    const writes: string[] = [];
    const res = { write: (s: string) => (writes.push(s), true), end: () => {} };
    restored.registerClient('sess', res, { replaySince: 0, replayFilter: () => true });

    // Every buffered event replays, with its original id, in order.
    // The replay-complete marker has no id and is not part of the log.
    const frames = writes.filter((w) => /^id: /.test(w)).map((w) => {
      const idLine = w.match(/^id: (\d+)/)?.[1];
      const dataLine = w.match(/\ndata: (.*)\n\n$/s)?.[1];
      return { seq: Number(idLine), event: JSON.parse(dataLine ?? '{}') };
    });
    expect(frames).toEqual(exported);
  });

  test('a new event after import keeps the sequence climbing (no id collision)', () => {
    const restored = new SSEStreamInstrumentation(50_000);
    restored.importLog([
      { seq: 5, event: { type: 'message_user', data: {} } as never },
      { seq: 31, event: { type: 'done', data: {} } as never },
    ]);
    restored.emit({ type: 'message_user', data: { content: 'next' } } as never);
    const seqs = restored.exportLog().map((e) => e.seq);
    // The new event's seq is strictly greater than every restored one.
    expect(Math.max(...seqs.slice(0, 2))).toBe(31);
    expect(seqs[2]).toBeGreaterThan(31);
  });
});

describe('ephemeral events', () => {
  const ev = (type: string) => ({ type, data: {} }) as unknown as BufferedEvent['event'];

  test('an execution error is not persisted', () => {
    // It is shown live, in the flow, where it happened — but storing it would
    // resurrect the failure on every reopen, long after a retry succeeded.
    expect(isEphemeralEvent(ev('error'))).toBe(true);
  });

  test("a workflow's failure IS persisted — that is the run's outcome", () => {
    expect(isEphemeralEvent(ev('workflow_failed'))).toBe(false);
  });

  test('any event marked ephemeral is shown, not persisted', () => {
    expect(isEphemeralEvent({ type: 'notice', data: { ephemeral: true, message: 'restarted' } } as never)).toBe(true);
    expect(isEphemeralEvent({ type: 'state_changed', data: { state: 'work', restored: true, ephemeral: true } } as never)).toBe(true);
    expect(isEphemeralEvent({ type: 'state_changed', data: { state: 'work' } } as never)).toBe(false);
  });

  test('ordinary transcript events are persisted', () => {
    for (const t of ['message_user', 'message_assistant', 'tool_call', 'subworkflow_transition']) {
      expect(isEphemeralEvent(ev(t))).toBe(false);
    }
  });

  test('filtering a log drops only the errors, keeping sequence ids intact', () => {
    const log: BufferedEvent[] = [
      { seq: 1, event: ev('message_user') },
      { seq: 2, event: ev('error') },
      { seq: 3, event: ev('message_assistant') },
    ];
    const kept = log.filter((e) => !isEphemeralEvent(e.event));
    expect(kept.map((e) => e.seq)).toEqual([1, 3]);
    // Gaps are fine: replay orders by seq, it does not require them contiguous.
    expect(decodeEventLog(encodeEventLog(kept))).toHaveLength(2);
  });
});
