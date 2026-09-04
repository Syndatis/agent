/**
 * Idempotent, deterministic transcript replay.
 *
 * The server persists the full ordered event log and replays it (from #0 on
 * every fresh subscribe). The reducer therefore has to be a pure function of
 * that log AND idempotent under re-delivery: applying the backlog twice — a
 * reconnect, a second surface — must converge on ONE tree, not a duplicated,
 * mis-ordered one. These tests pin that on a gnarly nested-subagent log, and
 * the ordering rule that subagent activity belongs inside its turn, before the
 * turn's final answer.
 */
import { describe, expect, it } from 'vitest';

import {
  applyEvent,
  initialState,
  seedFromSnapshot,
  type Entry,
  type SessionEventLike,
  type SessionSnapshotLike,
  type ViewState,
} from '../../src/index.js';

/** Reduce a fresh state over a log. */
const reduce = (events: SessionEventLike[]): ViewState =>
  events.reduce(applyEvent, initialState());

/**
 * The comparable shape of a transcript: entries with their volatile fields
 * (the render-only `id`, and clock-derived `ts`) stripped, so two reductions
 * are compared on structure — kinds, content, tools, segments, notices — which
 * is what "deterministic / nothing lost" actually means.
 */
const shape = (s: ViewState): unknown =>
  s.entries.map((e) => {
    const { id: _id, ts: _ts, ...rest } = e as Entry & { id: string; ts: string };
    return rest;
  });

/**
 * One heavily-nested turn plus a second turn: a subagent with its own tool
 * calls (one succeeding, one failing), a token-usage frame, the final answer,
 * a give-up subagent. Seqs are non-contiguous, mirroring the token deltas the
 * server assigns ids to but never buffers.
 */
function complexEvents(): SessionEventLike[] {
  return [
    { type: 'message_user', seq: 1, timestamp: 't1', data: { content: 'Investigate the PR 🍋' } },
    { type: 'tool_call', seq: 2, timestamp: 't2', data: { id: 't1', name: 'run_subagent', arguments: { persona: 'simplecoder' } } },
    { type: 'subagent_started', seq: 3, timestamp: 't3', data: { personaId: 'simplecoder', personaName: 'SimpleCoder', instruction: 'read the diff' } },
    { type: 'subagent_tool_call', seq: 4, timestamp: 't4', data: { id: 'st1', name: 'read_file', personaId: 'simplecoder', arguments: { path: '/a/b.ts' } } },
    { type: 'subagent_tool_result', seq: 5, timestamp: 't5', data: { id: 'st1', name: 'read_file', personaId: 'simplecoder', result: { bytes: 2048 } } },
    { type: 'subagent_tool_call', seq: 6, timestamp: 't6', data: { id: 'st2', name: 'grep', personaId: 'simplecoder', arguments: { pattern: 'finalize' } } },
    { type: 'subagent_tool_result', seq: 7, timestamp: 't7', data: { id: 'st2', name: 'grep', personaId: 'simplecoder', error: 'no matches' } },
    { type: 'subagent_finished', seq: 8, timestamp: 't8', data: { personaId: 'simplecoder', ok: true, report: 'renamed at line 42' } },
    { type: 'tool_result', seq: 9, timestamp: 't9', data: { id: 't1', name: 'run_subagent', result: 'renamed at line 42' } },
    { type: 'token_usage_updated', seq: 10, timestamp: 't10', data: { usage: { inputTokens: 100, outputTokens: 20, totalTokens: 120 } } },
    { type: 'message_assistant', seq: 25, timestamp: 't25', data: { content: 'The identifier is `foo`, renamed at line 42.' } },
    { type: 'done', seq: 26, timestamp: 't26', data: { status: 'completed' } },
    { type: 'message_user', seq: 27, timestamp: 't27', data: { content: 'And the second?' } },
    { type: 'subagent_started', seq: 28, timestamp: 't28', data: { personaId: 'researcher', personaName: 'Researcher', instruction: '' } },
    { type: 'subagent_finished', seq: 29, timestamp: 't29', data: { personaId: 'researcher', ok: false, error: 'gave up' } },
    { type: 'message_assistant', seq: 30, timestamp: 't30', data: { content: 'No second identifier.' } },
    { type: 'done', seq: 31, timestamp: 't31', data: { status: 'completed' } },
  ];
}

describe('reducer idempotence', () => {
  it('applying the full log twice converges on the same tree (seq dedupe)', () => {
    const once = reduce(complexEvents());
    const twice = reduce([...complexEvents(), ...complexEvents()]);
    expect(shape(twice)).toEqual(shape(once));
  });

  it('a from-#0 backlog replay on top of live state is a no-op', () => {
    const events = complexEvents();
    // Live: we consumed a prefix, then the stream reconnects and replays the
    // WHOLE backlog from #0 on top of the same state.
    const state = events.slice(0, 6).reduce(applyEvent, initialState());
    const afterReplay = events.reduce(applyEvent, state); // full log from #0
    expect(shape(afterReplay)).toEqual(shape(reduce(events)));
  });

  it('interleaving duplicates at arbitrary points changes nothing', () => {
    const events = complexEvents();
    const withDupes: SessionEventLike[] = [];
    for (const e of events) {
      withDupes.push(e, e); // immediate duplicate
      if (e.seq && e.seq % 3 === 0) withDupes.push(events[0], events[1]); // stale re-delivery
    }
    expect(shape(reduce(withDupes))).toEqual(shape(reduce(events)));
  });

  it('nothing is lost: every node of the tree is reconstructed', () => {
    const s = reduce(complexEvents());
    const kinds = s.entries.map((e) => e.kind);
    // two user turns, two subagent-start transitions, two finished notices,
    // and the assistant bubbles.
    expect(kinds.filter((k) => k === 'user')).toHaveLength(2);
    expect(kinds.filter((k) => k === 'transition')).toHaveLength(2);
    expect(kinds.filter((k) => k === 'notice')).toHaveLength(2);
    // The subagent's own tool calls survive, paired with their results.
    const tools = s.entries.flatMap((e) =>
      e.kind === 'assistant' ? e.tools : [],
    );
    const st1 = tools.find((t) => t.id === 'st1');
    const st2 = tools.find((t) => t.id === 'st2');
    expect(st1?.status).toBe('done');
    expect(st2?.status).toBe('error');
    // The parent run_subagent call and its result are there too.
    expect(tools.find((t) => t.id === 't1')?.status).toBe('done');
  });
});

describe('turn ordering', () => {
  it('subagent activity renders inside its turn, before the final answer', () => {
    const s = reduce(complexEvents().slice(0, 12)); // first turn only
    const idxOf = (pred: (e: Entry) => boolean) => s.entries.findIndex(pred);

    const answer = idxOf(
      (e) => e.kind === 'assistant' && e.content.includes('renamed at line 42'),
    );
    const subagentStart = idxOf((e) => e.kind === 'transition' && e.emitter === 'subagent');
    const subagentDone = idxOf(
      (e) => e.kind === 'notice' && e.content.includes('simplecoder'),
    );

    expect(subagentStart).toBeGreaterThanOrEqual(0);
    expect(subagentDone).toBeGreaterThanOrEqual(0);
    // Both the delegation and its completion precede the assistant's answer.
    expect(subagentStart).toBeLessThan(answer);
    expect(subagentDone).toBeLessThan(answer);
  });
});

describe('seed + replay reconciliation', () => {
  const snapshot = (over: Partial<SessionSnapshotLike> = {}): SessionSnapshotLike => ({
    id: 's1',
    type: 'chat',
    status: 'idle',
    ...over,
  });

  it('with a persisted event log, the snapshot seeds no messages — the replay owns the tree', () => {
    const seeded = seedFromSnapshot(
      snapshot({
        metadata: { hasEventLog: true },
        messages: [
          { role: 'user', content: 'Investigate the PR 🍋', timestamp: 't1' },
          { role: 'assistant', content: 'The identifier is `foo`, renamed at line 42.', timestamp: 't25' },
        ],
      }),
    );
    // Seed contributed metadata only, no transcript entries.
    expect(seeded.entries).toHaveLength(0);

    const afterReplay = complexEvents().reduce(applyEvent, seeded);
    // Identical to reducing the log from a bare state: the snapshot messages
    // neither doubled the answer nor pushed the subagents after it.
    expect(shape(afterReplay)).toEqual(shape(reduce(complexEvents())));
  });

  it('without an event log, the snapshot messages ARE the transcript (legacy fallback)', () => {
    const seeded = seedFromSnapshot(
      snapshot({
        messages: [
          { role: 'user', content: 'hi', timestamp: 't1' },
          { role: 'assistant', content: 'hello', timestamp: 't2' },
        ],
      }),
    );
    expect(seeded.entries.map((e) => e.kind)).toEqual(['user', 'assistant']);
  });

  it('reconciles the composer lock with status on seed', () => {
    expect(seedFromSnapshot(snapshot({ status: 'running' })).sending).toBe(true);
    expect(seedFromSnapshot(snapshot({ status: 'completed' })).sending).toBe(false);
    expect(seedFromSnapshot(snapshot({ status: 'idle' })).sending).toBe(false);
  });
});

describe('title_updated', () => {
  it('updates the live title', () => {
    const s = reduce([
      { type: 'message_user', seq: 1, data: { content: 'hi' } },
      { type: 'title_updated', seq: 2, data: { title: 'Lemonade PR mystery' } },
    ]);
    expect(s.title).toBe('Lemonade PR mystery');
  });
});
