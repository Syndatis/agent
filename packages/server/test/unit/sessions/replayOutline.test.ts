/**
 * Opening a session replays an outline: subagent runs collapsed to their
 * start and end, the running and latest ones whole, long results cut. One
 * chat held 248k events (437 MB), 99% of them inside subagent runs.
 */
import * as fs from 'fs';
import * as os from 'os';
import * as path from 'path';

import { afterEach, describe, expect, it } from 'vitest';

import type { BufferedEvent } from '../../../src/instrumentation/event-log.js';
import { SSEStreamInstrumentation } from '../../../src/instrumentation/SSEStreamInstrumentation.js';
import { ChatHistoryStore } from '../../../src/services/ChatHistoryStore.js';
import { EventJournal } from '../../../src/sessions/event-journal.js';
import { OUTLINE_TEXT_CHARS, outlineFor } from '../../../src/sessions/replay-outline.js';

const dirs: string[] = [];
afterEach(() => {
  for (const dir of dirs.splice(0)) fs.rmSync(dir, { recursive: true, force: true });
});

const ev = (seq: number, type: string, data: Record<string, unknown> = {}): BufferedEvent => ({ seq, event: { type, data } });

/** Run a (finished) and run b (finished, the latest) and run c (still going). */
function log(): BufferedEvent[] {
  return [
    ev(1, 'message_user', { content: 'Go' }),
    ev(2, 'tool_call', { id: 't1', name: 'run_subagent', arguments: { instruction: 'x'.repeat(OUTLINE_TEXT_CHARS + 10) } }),
    ev(3, 'subagent_started', { runId: 'a', personaId: 'coder', instruction: 'A' }),
    ev(4, 'subagent_tool_call', { runId: 'a', id: 'a1', name: 'fs_read' }),
    ev(5, 'subagent_tool_result', { runId: 'a', id: 'a1', name: 'fs_read', result: 'r'.repeat(10) }),
    ev(6, 'subagent_started', { runId: 'c', personaId: 'reviewer', instruction: 'C' }),
    ev(7, 'subagent_message', { runId: 'a', content: 'done a' }),
    ev(8, 'subagent_finished', { runId: 'a', personaId: 'coder', ok: true }),
    ev(9, 'tool_result', { id: 't1', name: 'run_subagent', result: 'y'.repeat(OUTLINE_TEXT_CHARS + 1) }),
    ev(10, 'subagent_tool_call', { runId: 'c', id: 'c1', name: 'shell_exec' }),
    ev(11, 'subagent_started', { runId: 'b', personaId: 'coder', instruction: 'B' }),
    ev(12, 'subagent_tool_call', { runId: 'b', id: 'b1', name: 'fs_read' }),
    ev(13, 'subagent_finished', { runId: 'b', personaId: 'coder', ok: true }),
  ];
}

describe('the outline', () => {
  it('keeps the runs still going and the latest whole, and collapses the rest', () => {
    const outline = outlineFor(log());
    expect([...outline.keep].sort()).toEqual(['b', 'c']);
    const sent = log().flatMap((b) => outline.transform(b).map((e) => e.type));
    expect(sent).toEqual([
      'message_user', 'tool_call', 'subagent_started', 'subagent_started',
      'subagent_collapsed', 'subagent_finished', 'tool_result', 'subagent_tool_call',
      'subagent_started', 'subagent_tool_call', 'subagent_finished',
    ]);
    expect(outline.transform(log()[7])[0]).toEqual({ type: 'subagent_collapsed', data: { runId: 'a', personaId: 'coder', fromSeq: 3, toSeq: 8 } });
  });

  it('cuts a long result or argument to a preview that names the event to read whole', () => {
    const outline = outlineFor(log());
    const [result] = outline.transform(log()[8]);
    expect((result.data as { result: string }).result).toHaveLength(OUTLINE_TEXT_CHARS + 1);
    expect((result.data as { truncated: unknown }).truncated).toEqual({ length: OUTLINE_TEXT_CHARS + 1, seq: 9 });
    const [call] = outline.transform(log()[1]);
    expect((call.data as { truncated: unknown }).truncated).toEqual({ length: OUTLINE_TEXT_CHARS + 10, seq: 2 });
  });
});

describe('reading it from the store', () => {
  async function store(): Promise<ChatHistoryStore> {
    const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'outline-'));
    dirs.push(dir);
    const s = new ChatHistoryStore(path.join(dir, 'chat.db'));
    await s.initialize();
    await s.appendEvents('s', log());
    return s;
  }

  it("skips a collapsed run's steps in the query, and reads a kept run's from where it starts", async () => {
    const s = await store();
    const read = await s.readEvents('s', { outline: outlineFor(log()).filter });
    expect(read.map((b) => b.seq)).toEqual([1, 2, 3, 6, 8, 9, 10, 11, 12, 13]);
    await s.close();
  });

  it("reads one run's steps between its start and end, the newest first when there are too many", async () => {
    const s = await store();
    expect((await s.readRunEvents('s', 'a', { fromSeq: 3, toSeq: 8, limit: 100 })).events.map((b) => b.seq)).toEqual([3, 4, 5, 7, 8]);
    expect(await s.readRunEvents('s', 'a', { fromSeq: 3, toSeq: 8, limit: 2 })).toMatchObject({ events: [{ seq: 7 }, { seq: 8 }], omitted: 3 });
    expect((await s.readEvent('s', 9))?.event.data).toMatchObject({ result: 'y'.repeat(OUTLINE_TEXT_CHARS + 1) });
    await s.close();
  });

  it('replays the outline to a client: markers without an id, every event with its own', async () => {
    const s = await store();
    const sse = new SSEStreamInstrumentation(2, 1024 * 1024);
    sse.attachJournal(new EventJournal(s, 's', sse));
    sse.importLog(log().slice(-2), { persisted: true });
    const written: string[] = [];
    await sse.registerClient('s', { write: (chunk: string) => written.push(chunk) }, { replayFilter: () => true, outline: outlineFor(log()) });
    const frames = written.map((w) => ({ id: /^id: (\d+)/.exec(w)?.[1], type: JSON.parse(w.slice(w.indexOf('data: ') + 6)).type }));
    expect(frames.find((f) => f.type === 'subagent_collapsed')).toEqual({ id: undefined, type: 'subagent_collapsed' });
    expect(frames.filter((f) => f.id).map((f) => Number(f.id))).toEqual([1, 2, 3, 6, 8, 9, 10, 11, 12, 13]);
    expect(frames.at(-1)?.type).toBe('replay_complete');
    await s.close();
  });
});
