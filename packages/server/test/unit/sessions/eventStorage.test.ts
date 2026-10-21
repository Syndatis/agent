/**
 * A session's events are stored one by one as they happen (session_events),
 * memory keeps a recent tail, and a client is replayed the rest from the
 * store. Nothing is dropped: the whole log used to be one JSON column,
 * serialized on every save and kept whole in memory to be serialized, until
 * the server ran out of heap.
 */
import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';

import type { BufferedEvent } from '../../../src/instrumentation/event-log.js';
import { SSEStreamInstrumentation } from '../../../src/instrumentation/SSEStreamInstrumentation.js';
import { ChatHistoryStore } from '../../../src/services/ChatHistoryStore.js';
import { EventJournal } from '../../../src/sessions/event-journal.js';

let dir: string;
let store: ChatHistoryStore;

beforeEach(async () => {
  dir = mkdtempSync(join(tmpdir(), 'event-storage-'));
  store = new ChatHistoryStore(join(dir, 'chat.db'));
  await store.initialize();
});

afterEach(async () => {
  await store.close();
  rmSync(dir, { recursive: true, force: true });
});

const ev = (type: string, data: Record<string, unknown> = {}) => ({ type, data }) as never;
const entries = (n: number, from = 1): BufferedEvent[] =>
  Array.from({ length: n }, (_, i) => ({ seq: from + i, event: { type: i % 2 ? 'tool_result' : 'tool_call', data: { i: from + i } } }));

/** A client that records what it is sent, in order. */
function client() {
  const frames: Array<{ id?: number; type: string; data: any }> = [];
  return {
    frames,
    res: {
      write(chunk: string) {
        const id = /^id: (\d+)/.exec(chunk)?.[1];
        const data = JSON.parse(/data: (.*)\n\n$/s.exec(chunk)![1]);
        frames.push({ ...(id ? { id: Number(id) } : {}), type: data.type, data: data.data });
      },
    },
  };
}

describe('the store', () => {
  it('appends, and reads by range, by tail and by type, oldest first', async () => {
    await store.appendEvents('s', entries(10));
    await store.appendEvents('s', [{ seq: 3, event: ev('tool_call', { replaced: true }) }]);
    expect((await store.readEvents('s')).map((e) => e.seq)).toEqual([1, 2, 3, 4, 5, 6, 7, 8, 9, 10]);
    expect((await store.readEvents('s')).find((e) => e.seq === 3)!.event.data).toEqual({ replaced: true });
    expect((await store.readEvents('s', { afterSeq: 4, beforeSeq: 8 })).map((e) => e.seq)).toEqual([5, 6, 7]);
    expect((await store.readEvents('s', { afterSeq: 0, limit: 2 })).map((e) => e.seq)).toEqual([1, 2]);
    expect((await store.readEventTail('s', 3)).map((e) => e.seq)).toEqual([8, 9, 10]);
    expect((await store.readEventsOfTypes('s', ['tool_result'])).map((e) => e.seq)).toEqual([2, 4, 6, 8, 10]);
    expect(await store.readEvents('other')).toEqual([]);
  });

  it('keeps a large tool result whole', async () => {
    const big = 'line of output\n'.repeat(80_000);
    await store.appendEvents('s', [{ seq: 1, event: ev('subagent_tool_result', { result: big }) }]);
    expect((await store.readEvents('s'))[0].event.data).toEqual({ result: big });
  });

  it('moves a legacy event_log column into rows the first time it is read, then clears it', async () => {
    await store.write({ sessionId: 'old', agentConfig: {}, messages: [], eventLog: JSON.stringify(entries(4)) });
    expect((await store.readEventTail('old', 10)).map((e) => e.seq)).toEqual([1, 2, 3, 4]);
    expect((await store.getHistory('old')).eventLog).toBeUndefined();
    // New events land after the migrated ones.
    await store.appendEvents('old', entries(2, 5));
    expect((await store.readEvents('old')).map((e) => e.seq)).toEqual([1, 2, 3, 4, 5, 6]);
  });

  it('deleting a chat deletes its events', async () => {
    await store.write({ sessionId: 'gone', agentConfig: {}, messages: [] });
    await store.appendEvents('gone', entries(3));
    await store.deleteChat('gone');
    expect(await store.readEvents('gone')).toEqual([]);
  });
});

describe('the buffer with a journal', () => {
  it('keeps a recent tail in memory, but never drops an event the store does not have yet', async () => {
    const sse = new SSEStreamInstrumentation(5, 1_000_000);
    const journal = new EventJournal(store, 's', sse, 60_000);
    sse.attachJournal(journal);
    for (let i = 0; i < 40; i++) sse.emitToClient('s', ev('tool_call', { i }));
    // Nothing written yet (the batch waits): all 40 stay.
    expect(sse.bufferStats().events).toBe(40);
    await journal.flush();
    expect(sse.bufferStats().events).toBe(5);
    expect((await store.readEvents('s')).length).toBe(40);
  });

  it('does not store ephemeral events, and they do not hold the tail back', async () => {
    const sse = new SSEStreamInstrumentation(2, 1_000_000);
    const journal = new EventJournal(store, 's', sse, 60_000);
    sse.attachJournal(journal);
    sse.emitToClient('s', ev('tool_call'));
    sse.emitToClient('s', ev('error', { message: 'boom' }));
    sse.emitToClient('s', ev('notice', { ephemeral: true, message: 'restarted' }));
    sse.emitToClient('s', ev('done'));
    await journal.flush();
    expect((await store.readEvents('s')).map((e) => e.event.type)).toEqual(['tool_call', 'done']);
    expect(sse.bufferStats().events).toBe(2);
  });

  it('keeps the events of a failed write until the next one succeeds', async () => {
    const sse = new SSEStreamInstrumentation(2, 1_000_000);
    const failing = { appendEvents: vi.fn().mockRejectedValueOnce(new Error('disk full')).mockResolvedValue(undefined) } as any;
    const journal = new EventJournal(failing, 's', sse, 60_000);
    sse.attachJournal(journal);
    for (let i = 0; i < 6; i++) sse.emitToClient('s', ev('tool_call', { i }));
    await expect(journal.flush()).rejects.toThrow('disk full');
    expect(sse.bufferStats().events).toBe(6);
    await journal.flush();
    expect(failing.appendEvents.mock.calls.at(-1)[1].map((b: BufferedEvent) => b.seq)).toEqual([1, 2, 3, 4, 5, 6]);
    expect(sse.bufferStats().events).toBe(2);
  });

  it('replays the whole history to a client, from the store then memory, in order, before live events', async () => {
    const sse = new SSEStreamInstrumentation(10, 1_000_000);
    const journal = new EventJournal(store, 's', sse, 60_000);
    sse.attachJournal(journal);
    for (let i = 0; i < 5_000; i++) sse.emitToClient('s', ev('tool_call', { i }));
    await journal.flush();
    expect(sse.bufferStats().events).toBe(10);

    const c = client();
    const replay = sse.registerClient('s', c.res, { replaySince: 0, replayFilter: () => true });
    // Live while the store is being read: must come after the history.
    sse.emitToClient('s', ev('message_assistant', { content: 'live' }));
    await replay;
    sse.emitToClient('s', ev('done'));

    const ids = c.frames.filter((f) => f.id !== undefined).map((f) => f.id);
    expect(ids).toEqual(Array.from({ length: 5_002 }, (_, i) => i + 1));
    const marker = c.frames.findIndex((f) => f.type === 'replay_complete');
    expect(c.frames.slice(marker + 1).map((f) => f.type)).toEqual(['done']);
  });

  it('the end of the replay carries the session status', async () => {
    const sse = new SSEStreamInstrumentation(10, 1_000_000);
    sse.emitToClient('s', ev('message_user'));
    const c = client();
    await sse.registerClient('s', c.res, { replaySince: 0, replayFilter: () => true, replayStatus: () => 'running' });
    expect(c.frames.at(-1)).toEqual({ type: 'replay_complete', data: { replayed: 1, since: 0, status: 'running' } });
  });

  it('a reconnecting client gets only what it missed', async () => {
    const sse = new SSEStreamInstrumentation(3, 1_000_000);
    const journal = new EventJournal(store, 's', sse, 60_000);
    sse.attachJournal(journal);
    for (let i = 0; i < 20; i++) sse.emitToClient('s', ev('tool_call', { i }));
    await journal.flush();
    const c = client();
    await sse.registerClient('s', c.res, { replaySince: 12, replayFilter: () => true });
    expect(c.frames.filter((f) => f.id !== undefined).map((f) => f.id)).toEqual([13, 14, 15, 16, 17, 18, 19, 20]);
  });

  it('a resumed session starts from the stored tail and continues the numbering', async () => {
    await store.appendEvents('s', entries(100));
    const sse = new SSEStreamInstrumentation(10, 1_000_000);
    sse.attachJournal(new EventJournal(store, 's', sse, 60_000));
    sse.importLog(await store.readEventTail('s', 10), { persisted: true });
    sse.emitToClient('s', ev('message_user'));
    const c = client();
    await sse.registerClient('s', c.res, { replaySince: 0, replayFilter: () => true });
    const ids = c.frames.filter((f) => f.id !== undefined).map((f) => f.id);
    expect(ids).toEqual(Array.from({ length: 101 }, (_, i) => i + 1));
  });
});
