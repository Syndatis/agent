import { describe, expect, test, vi } from 'vitest';

import { SSEStreamInstrumentation } from '../../src/instrumentation/SSEStreamInstrumentation.js';

/**
 * SSE replay buffer semantics. The sub-workflow sub-window has no
 * persistence other than this buffer — a re-entered session rebuilds it
 * entirely from the replay, so the buffer must hold the replay-worthy
 * events (and NOT be flooded out by token deltas), and reconnects must
 * resume from Last-Event-ID instead of duplicating.
 */

function ev(type: string, data: unknown = {}) {
  return { type, data } as any;
}

function fakeRes() {
  const writes: string[] = [];
  return {
    writes,
    write: (s: string) => {
      writes.push(s);
      return true;
    },
  };
}

/**
 * Parse `id: N\ndata: {...}\n\n` frames back into {id, event} pairs. The
 * replay-complete marker carries no id and is not part of the log; it is
 * left out here and asserted on its own below.
 */
function parseFrames(writes: string[]): Array<{ id: number; type: string }> {
  return writes
    .filter((w) => /^id: /.test(w))
    .map((w) => {
      const id = Number(/id: (\d+)/.exec(w)?.[1]);
      const data = JSON.parse(/data: (.*)\n\n$/s.exec(w)![1]);
      return { id, type: data.type };
    });
}

/** The last frame written, parsed. */
function lastFrame(writes: string[]): { id?: number; type: string; data: unknown } {
  const w = writes[writes.length - 1];
  const id = /id: (\d+)/.exec(w)?.[1];
  const data = JSON.parse(/data: (.*)\n\n$/s.exec(w)![1]);
  return { id: id === undefined ? undefined : Number(id), type: data.type, data: data.data };
}

describe('SSEStreamInstrumentation replay buffer', () => {
  test('events carry monotonic ids; token deltas consume ids but are not buffered', () => {
    const sse = new SSEStreamInstrumentation();
    const res = fakeRes();
    sse.registerClient('s1', res);

    sse.emitToClient('s1', ev('subworkflow_started', { workflowId: 'council' }));
    sse.emitToClient('s1', ev('token', { delta: 'a' }));
    sse.emitToClient('s1', ev('token', { delta: 'b' }));
    sse.emitToClient('s1', ev('subworkflow_tool_call', { id: 't1' }));

    const frames = parseFrames(res.writes);
    expect(frames.map((f) => f.id)).toEqual([1, 2, 3, 4]); // live delivery includes tokens
    // The buffer holds only the replay-worthy events.
    const buffered = sse.getRecentEvents(10).map((e: any) => e.type);
    expect(buffered).toEqual(['subworkflow_started', 'subworkflow_tool_call']);
  });

  test('a fresh client replays the whole buffer with original ids', () => {
    const sse = new SSEStreamInstrumentation();
    sse.emitToClient('s1', ev('subworkflow_started', { workflowId: 'council' })); // no client yet
    sse.emitToClient('s1', ev('token', { delta: 'x' }));
    sse.emitToClient('s1', ev('subworkflow_tool_call', { id: 't1' }));

    const res = fakeRes();
    sse.registerClient('s1', res, { replaySince: 0, replayFilter: () => true });

    const frames = parseFrames(res.writes);
    expect(frames).toEqual([
      { id: 1, type: 'subworkflow_started' },
      { id: 3, type: 'subworkflow_tool_call' },
    ]);
  });

  test('the replay ends with a marker that says how much was replayed, and carries no id', () => {
    const sse = new SSEStreamInstrumentation();
    sse.emitToClient('s1', ev('subworkflow_started', {}));
    sse.emitToClient('s1', ev('subworkflow_tool_call', { id: 't1' }));

    const res = fakeRes();
    sse.registerClient('s1', res, { replaySince: 1, replayFilter: () => true });

    expect(lastFrame(res.writes)).toEqual({ id: undefined, type: 'replay_complete', data: { replayed: 1, since: 1 } });
    // A client with nothing to replay still learns that the replay is over.
    const fresh = fakeRes();
    sse.registerClient('s1', fresh, { replaySince: 2, replayFilter: () => true });
    expect(lastFrame(fresh.writes)).toMatchObject({ type: 'replay_complete', data: { replayed: 0 } });
    // Without a replay filter there is no replay, and no marker either.
    const live = fakeRes();
    sse.registerClient('s1', live);
    expect(live.writes).toEqual([]);
  });

  test('a reconnecting client (Last-Event-ID) only replays what it missed', () => {
    const sse = new SSEStreamInstrumentation();
    sse.emitToClient('s1', ev('subworkflow_started', {}));
    sse.emitToClient('s1', ev('subworkflow_tool_call', { id: 't1' }));
    sse.emitToClient('s1', ev('subworkflow_tool_result', { id: 't1' }));

    const res = fakeRes();
    sse.registerClient('s1', res, { replaySince: 2, replayFilter: () => true });

    expect(parseFrames(res.writes)).toEqual([{ id: 3, type: 'subworkflow_tool_result' }]);
  });

  test('replay honours the filter', () => {
    const sse = new SSEStreamInstrumentation();
    sse.emitToClient('s1', ev('progress', { message: 'noise' }));
    sse.emitToClient('s1', ev('subworkflow_tool_call', { id: 't1' }));

    const res = fakeRes();
    sse.registerClient('s1', res, {
      replaySince: 0,
      replayFilter: (e: any) => String(e.type).startsWith('subworkflow'),
    });

    expect(parseFrames(res.writes)).toEqual([{ id: 2, type: 'subworkflow_tool_call' }]);
  });

  test('an event without a time is stamped as it is recorded, so a replay shows when it happened', () => {
    vi.useFakeTimers({ now: new Date('2026-11-26T10:00:00.000Z') });
    try {
      const sse = new SSEStreamInstrumentation();
      sse.emit(ev('state_changed', { toState: 'a' }));
      vi.setSystemTime(new Date('2026-11-26T10:05:00.000Z'));
      sse.emitToClient('run', ev('state_changed', { toState: 'b' }));
      sse.emitToClient('run', { type: 'notice', data: {}, timestamp: '2026-11-25T09:00:00.000Z' });
      sse.emitToClient('run', ev('token', { delta: 'x' }));
      expect(sse.exportLog().map(({ event }) => event.timestamp)).toEqual([
        '2026-11-26T10:00:00.000Z',
        '2026-11-26T10:05:00.000Z',
        '2026-11-25T09:00:00.000Z',
      ]);
    } finally {
      vi.useRealTimers();
    }
  });

  test('emitToAll records the event once, not once per client', () => {
    const sse = new SSEStreamInstrumentation();
    const a = fakeRes();
    const b = fakeRes();
    sse.registerClient('a', a);
    sse.registerClient('b', b);
    const cb = vi.fn();
    sse.setOnEventCallback(cb);

    sse.emitToAll(ev('state_changed', { to: 'x' }));

    expect(a.writes).toHaveLength(1);
    expect(b.writes).toHaveLength(1);
    expect(cb).toHaveBeenCalledTimes(1);
    expect(sse.getRecentEvents(10)).toHaveLength(1);
    // Both clients received the SAME id.
    expect(parseFrames(a.writes)[0].id).toBe(parseFrames(b.writes)[0].id);
  });

  test('multiple clients on the SAME session all receive events (no silent replacement)', () => {
    const sse = new SSEStreamInstrumentation();
    const tab1 = fakeRes();
    const tab2 = fakeRes();
    sse.registerClient('sess_1', tab1);
    // A second viewer (another tab, a diagnostic browser) must NOT
    // replace the first — that froze the first tab's stream silently.
    sse.registerClient('sess_1', tab2);

    sse.emitToClient('sess_1', ev('subworkflow_tool_call', { id: 't1' }));

    expect(tab1.writes).toHaveLength(1);
    expect(tab2.writes).toHaveLength(1);
  });

  test('closing one connection unregisters only that connection', () => {
    const sse = new SSEStreamInstrumentation();
    const tab1 = fakeRes();
    const tab2 = fakeRes();
    sse.registerClient('sess_1', tab1);
    sse.registerClient('sess_1', tab2);

    sse.unregisterClient('sess_1', tab1);
    sse.emitToClient('sess_1', ev('subworkflow_tool_call', { id: 't1' }));

    expect(tab1.writes).toHaveLength(0);
    expect(tab2.writes).toHaveLength(1);

    // Without res: teardown removes everyone.
    sse.unregisterClient('sess_1');
    sse.emitToClient('sess_1', ev('subworkflow_tool_call', { id: 't2' }));
    expect(tab2.writes).toHaveLength(1);
  });

  test('the buffer is bounded', () => {
    const sse = new SSEStreamInstrumentation(5);
    for (let i = 0; i < 12; i++) sse.emitToClient('s1', ev('subworkflow_tool_call', { id: `t${i}` }));
    const buffered = sse.getRecentEvents(100).map((e: any) => e.data.id);
    expect(buffered).toEqual(['t7', 't8', 't9', 't10', 't11']);
  });
});

describe('SSEStreamInstrumentation: clients that leave', () => {
  /** A response whose connection can be dropped, as Node reports it: `destroyed`, a `close` event, and a `write` that returns false instead of throwing. */
  function droppableRes() {
    const handlers: Array<() => void> = [];
    const res = {
      writes: [] as string[],
      destroyed: false,
      writableEnded: false,
      write(chunk: string) { if (!res.destroyed) res.writes.push(chunk); return !res.destroyed; },
      once(event: string, fn: () => void) { if (event === 'close') handlers.push(fn); },
      drop() { res.destroyed = true; for (const fn of handlers.splice(0)) fn(); },
    };
    return res;
  }

  test('a response already closed is not registered', async () => {
    const sse = new SSEStreamInstrumentation();
    const res = droppableRes();
    res.drop();
    await sse.registerClient('s', res, { replayFilter: () => true });
    expect(sse.clientCount('s')).toBe(0);
  });

  test('a client is removed when its connection closes', async () => {
    const sse = new SSEStreamInstrumentation();
    const res = droppableRes();
    await sse.registerClient('s', res);
    expect(sse.clientCount('s')).toBe(1);
    res.drop();
    expect(sse.clientCount('s')).toBe(0);
  });

  test('a destroyed socket counts as gone even though write does not throw', async () => {
    const sse = new SSEStreamInstrumentation();
    const res = droppableRes();
    await sse.registerClient('s', res);
    res.destroyed = true; // no close event delivered
    sse.emitToClient('s', ev('subworkflow_tool_call', { id: 't1' }));
    expect(sse.clientCount('s')).toBe(0);
  });

  test('a client that leaves while stored events are being read is dropped', async () => {
    const sse = new SSEStreamInstrumentation(2);
    let release!: () => void;
    const gate = new Promise<void>((resolve) => { release = resolve; });
    sse.attachJournal({
      record: () => {},
      readOlder: async (after, before) => {
        await gate;
        const out: Array<{ seq: number; event: any }> = [];
        for (let seq = after + 1; seq < before; seq++) out.push({ seq, event: ev('subworkflow_tool_call', { id: `t${seq}` }) });
        return out;
      },
    });
    for (let i = 0; i < 6; i++) sse.emitToClient('s', ev('subworkflow_tool_call', { id: `t${i}` }));
    sse.markPersisted(6);
    const res = droppableRes();
    const replay = sse.registerClient('s', res, { replayFilter: () => true });
    res.drop();
    release();
    await replay;
    expect(sse.clientCount('s')).toBe(0);
    expect(res.writes).toHaveLength(0);
  });
});

