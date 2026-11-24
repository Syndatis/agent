/**
 * A session opened at a window: the replay starts at the last few user turns
 * (no more than so many events), says so with `replay_window`, and what came
 * before is read on demand in pages of turns. A long Codex chat replayed 19,000
 * events (10 MB) even in outline, which a phone took minutes to take in.
 */
import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';

import { applyEvent, initialState } from '@syndatis-agent/session-view';

import type { BufferedEvent } from '../../../src/instrumentation/event-log.js';
import { SSEStreamInstrumentation } from '../../../src/instrumentation/SSEStreamInstrumentation.js';
import { ChatHistoryStore } from '../../../src/services/ChatHistoryStore.js';
import { SessionManager } from '../../../src/sessions/SessionManager.js';

let dir: string;
let store: ChatHistoryStore;
beforeEach(async () => {
  dir = mkdtempSync(join(tmpdir(), 'replay-window-'));
  store = new ChatHistoryStore(join(dir, 'chat.db'));
  await store.initialize();
});
afterEach(async () => {
  await store.close();
  rmSync(dir, { recursive: true, force: true });
});

/** Five turns: a user message, then `steps[i]` tool calls each. */
function log(steps: number[]): BufferedEvent[] {
  const out: BufferedEvent[] = [];
  let seq = 0;
  steps.forEach((n, turn) => {
    out.push({ seq: ++seq, event: { type: 'message_user', data: { content: `turn ${turn + 1}`, timestamp: `2026-11-24T10:0${turn}:00.000Z` } } as never });
    for (let i = 0; i < n; i++) out.push({ seq: ++seq, event: { type: 'tool_call', data: { id: `t${turn}-${i}`, name: 'fs_read', arguments: {} } } as never });
    out.push({ seq: ++seq, event: { type: 'message_assistant', data: { content: `answer ${turn + 1}` } } as never });
  });
  return out;
}

function sink() {
  const writes: string[] = [];
  return { writes, res: { write: (chunk: string) => { writes.push(chunk); return true; } } };
}
const payloads = (writes: string[]) => writes.map((w) => JSON.parse(w.slice(w.indexOf('data: ') + 6)) as { type: string; data: any });

describe('a windowed replay', () => {
  it('finds the start of the last turns, capped by events and aligned to a turn where it can be', async () => {
    await store.appendEvents('s', log([3, 3, 3, 3, 3]));
    const manager = new SessionManager({} as never, store);
    // Each turn is 5 events: turn 4 starts at 16.
    expect(await manager.replayWindowStart('s', 2)).toBe(16);
    expect(await manager.replayWindowStart('s', 10)).toBeUndefined();
    // Capped at 7 events: the first turn inside the cap (turn 5, at 21).
    expect(await manager.replayWindowStart('s', 3, 7)).toBe(21);
  });

  it('a last turn longer than the cap starts mid-turn', async () => {
    await store.appendEvents('s', log([1, 100]));
    const manager = new SessionManager({} as never, store);
    // 105 events; the last 50 are 56–105.
    expect(await manager.replayWindowStart('s', 1, 50)).toBe(56);
  });

  it('replays from the window, marking it, and the earlier pages fill in the rest', async () => {
    const events = log([3, 3, 3, 3, 3]);
    await store.appendEvents('s', events);
    const manager = new SessionManager({} as never, store);
    const sse = new SSEStreamInstrumentation();
    sse.importLog(events, { persisted: true });
    const { writes, res } = sink();
    await sse.registerClient('s', res, { replayFilter: () => true, windowFrom: 16 });
    const sent = payloads(writes);
    expect(sent[0]).toEqual({ type: 'replay_window', data: { fromSeq: 16 } });
    expect(sent.filter((e) => e.type === 'message_user').map((e) => e.data.content)).toEqual(['turn 4', 'turn 5']);

    let state = initialState();
    for (const e of sent) state = applyEvent(state, e as never);
    expect(state.earlierBefore).toBe(16);

    const page = await manager.readEarlier('s', 16, 2);
    expect(page.fromSeq).toBe(6);
    expect(page.more).toBe(true);
    expect(page.events.map((b) => b.seq)).toEqual([6, 7, 8, 9, 10, 11, 12, 13, 14, 15]);
    const last = await manager.readEarlier('s', 6, 2);
    expect(last).toMatchObject({ fromSeq: 1, more: false });
    expect(last.events.map((b) => b.seq)).toEqual([1, 2, 3, 4, 5]);
  });

  it('a reconnect resumes where it left off, with no window', async () => {
    const events = log([3, 3]);
    const sse = new SSEStreamInstrumentation();
    sse.importLog(events);
    const { writes, res } = sink();
    await sse.registerClient('s', res, { replayFilter: () => true, replaySince: 7, windowFrom: 6 });
    const sent = payloads(writes);
    expect(sent.some((e) => e.type === 'replay_window')).toBe(false);
    expect(sent.map((e) => e.type)).toEqual(['tool_call', 'tool_call', 'message_assistant', 'replay_complete']);
  });
});
