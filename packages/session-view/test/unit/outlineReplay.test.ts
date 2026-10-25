/**
 * An outline replay leaves finished subagent runs closed (`subagent_collapsed`)
 * and cuts long tool results; a closed run's steps are projected on their own
 * when its box is opened.
 */
import { describe, expect, it } from 'vitest';

import { applyEvent, initialState, projectRun, visibleEntries, type Entry, type ViewState } from '../../src/transcript.js';

const replay = (events: Array<{ type: string; data: Record<string, unknown>; seq?: number }>): ViewState =>
  events.reduce((state, event) => applyEvent(state, event), initialState());

describe('an outline replay', () => {
  it('shows a closed run as one entry in its box, before its end line', () => {
    const state = replay([
      { type: 'subagent_started', data: { runId: 'a', personaId: 'coder', instruction: 'Fix it' }, seq: 3 },
      { type: 'subagent_collapsed', data: { runId: 'a', personaId: 'coder', fromSeq: 3, toSeq: 9 } },
      { type: 'subagent_finished', data: { runId: 'a', personaId: 'coder', ok: true }, seq: 9 },
    ]);
    const entries = visibleEntries(state);
    const collapsed = entries.find((e): e is Extract<Entry, { kind: 'collapsed' }> => e.kind === 'collapsed');
    expect(collapsed).toMatchObject({ runId: 'a', personaId: 'coder', fromSeq: 3, toSeq: 9 });
    expect(collapsed?.path).toHaveLength(1);
    expect(entries.indexOf(collapsed!)).toBeLessThan(entries.findIndex((e) => e.kind === 'notice'));
  });

  it('keeps the note that a result was cut, with the event to read it whole', () => {
    const state = replay([
      { type: 'tool_call', data: { id: 't1', name: 'fs_read', arguments: { path: 'a' } }, seq: 1 },
      { type: 'tool_result', data: { id: 't1', name: 'fs_read', result: 'abc…', truncated: { length: 9000, seq: 2 } }, seq: 2 },
    ]);
    const assistant = state.entries.find((e): e is Extract<Entry, { kind: 'assistant' }> => e.kind === 'assistant');
    expect(assistant?.tools[0]).toMatchObject({ status: 'done', result: 'abc…', truncated: { length: 9000, seq: 2 } });
  });
});

describe("a closed run's own transcript", () => {
  it('has its steps, without the box, brief and end line the outer transcript shows', () => {
    const run = projectRun([
      { seq: 3, event: { type: 'subagent_started', data: { runId: 'a', personaId: 'coder', instruction: 'Fix it' } } },
      { seq: 4, event: { type: 'subagent_tool_call', data: { runId: 'a', personaId: 'coder', id: 'c1', name: 'fs_read', arguments: { path: 'x' } } } },
      { seq: 5, event: { type: 'subagent_tool_result', data: { runId: 'a', personaId: 'coder', id: 'c1', name: 'fs_read', result: 'ok' } } },
      { seq: 6, event: { type: 'subagent_message', data: { runId: 'a', personaId: 'coder', content: 'Fixed.' } } },
      { seq: 9, event: { type: 'subagent_finished', data: { runId: 'a', personaId: 'coder', ok: true } } },
    ]);
    const entries = visibleEntries(run);
    expect(entries.some((e) => e.kind === 'transition')).toBe(false);
    expect(entries.some((e) => e.kind === 'notice')).toBe(false);
    expect(entries.every((e) => !((e as { path?: string[] }).path?.length))).toBe(true);
    const turns = entries.filter((e): e is Extract<Entry, { kind: 'assistant' }> => e.kind === 'assistant');
    expect(turns.flatMap((t) => t.tools.map((tool) => [tool.name, tool.status]))).toEqual([['fs_read', 'done']]);
    expect(turns.map((t) => t.content).join('')).toContain('Fixed.');
  });
});
