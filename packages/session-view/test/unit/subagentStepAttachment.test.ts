import { describe, expect, it } from 'vitest';

import { applyEvent, initialState, isGroupVisible, type ViewState } from '../../src/transcript.js';

/**
 * Where a persona run's events land relative to the step boxes its delegated
 * workflow opens. Observed in a live session: after the workflow's
 * `finalize -> end`, the persona's own verification calls and its final report
 * were all drawn INSIDE the workflow's `end` box, and when the persona re-ran
 * the workflow, the second run's first state was drawn inside the first run's
 * stale `draft_plan` box — the transcript no longer read in the order things
 * happened.
 */

let seq = 0;
function ev(type: string, data: Record<string, unknown>): any {
  return { type, data, emitter: 'chat', seq: ++seq, ts: new Date().toISOString() };
}

const run = { runId: 'r1', personaId: 'planner' };
const started = () => ev('subagent_started', { ...run, personaName: 'Planner', instruction: 'Plan the refactor.' });
const transition = (to: string, from?: string) =>
  ev('subagent_transition', { ...run, source: 'implementation-planner', from, to, name: from ? 'next' : 'start' });
/** A call made by the workflow (carries its source). */
const workflowCall = (id: string, name: string) =>
  ev('subagent_tool_call', { ...run, source: 'implementation-planner', id, name, arguments: {} });
/** A call made by the persona itself (no source). */
const personaCall = (id: string, name: string) => ev('subagent_tool_call', { ...run, id, name, arguments: {} });

function replay(events: any[]): ViewState {
  let state = initialState();
  for (const e of events) state = applyEvent(state, e);
  return state;
}

/** The drawn group path of the assistant entry holding tool call `id`. */
function pathOfCall(state: ViewState, id: string): string[] {
  const entry = state.entries.find(
    (e) => e.kind === 'assistant' && Object.values((e as any).tools ?? {}).some((t: any) => t.id === id),
  ) as any;
  if (!entry) throw new Error(`no entry holds tool call ${id}`);
  return (entry.path ?? []).filter((k: string) => isGroupVisible(state, k));
}

describe("a persona's own work around its delegated workflow", () => {
  it('keeps the persona’s calls after the workflow in the persona box, not the last step', () => {
    const state = replay([
      started(),
      transition('finalize', 'critique'),
      workflowCall('w1', 'fs_write'),
      transition('end', 'finalize'),
      personaCall('p1', 'shell_exec'),   // the persona verifying what the workflow wrote
      personaCall('p2', 'fs_read'),
    ]);

    expect(pathOfCall(state, 'w1')).toEqual(['planner', 'planner/finalize']);
    expect(pathOfCall(state, 'p1')).toEqual(['planner']);
    expect(pathOfCall(state, 'p2')).toEqual(['planner']);
  });

  it('keeps the persona’s calls before the workflow in the persona box too', () => {
    const state = replay([started(), personaCall('p0', 'fs_read'), transition('explore')]);
    expect(pathOfCall(state, 'p0')).toEqual(['planner']);
  });

  it('puts the persona’s final report in the persona box, after the workflow’s steps', () => {
    const state = replay([
      started(),
      transition('end', 'finalize'),
      ev('subagent_message', { ...run, content: 'All load-bearing claims are now personally verified.' }),
    ]);
    const report = state.entries.find(
      (e) => e.kind === 'assistant' && (e as any).content.startsWith('All load-bearing'),
    ) as any;
    expect(report).toBeDefined();
    expect(report.path).toEqual(['planner']);
  });

  it('still nests a workflow-sourced message in its current step', () => {
    const state = replay([
      started(),
      transition('critique', 'draft_plan'),
      ev('subagent_message', { ...run, source: 'implementation-planner', content: 'Critique recorded.' }),
    ]);
    const message = state.entries.find(
      (e) => e.kind === 'assistant' && (e as any).content === 'Critique recorded.',
    ) as any;
    expect(message.path.slice(0, 2)).toEqual(['planner', 'planner/critique']);
  });
});

describe('a workflow’s first state', () => {
  it('gets its own box from the start transition, titled by the state alone', () => {
    const state = replay([started(), transition('explore'), workflowCall('w1', 'fs_read')]);
    expect(isGroupVisible(state, 'planner/explore')).toBe(true);
    expect(state.groupLabels['planner/explore']).toBe('explore');
    expect(pathOfCall(state, 'w1')).toEqual(['planner', 'planner/explore']);
  });

  it('on a re-run, opens a fresh visit instead of landing in the previous run’s last step', () => {
    const state = replay([
      started(),
      transition('explore'),
      transition('draft_plan', 'explore'),
      workflowCall('w1', 'memory_set'),
      // The first run dies here; the persona starts the workflow again.
      transition('explore'),
      workflowCall('w2', 'fs_read'),
    ]);

    expect(pathOfCall(state, 'w1').slice(0, 2)).toEqual(['planner', 'planner/draft_plan']);
    // Two visits to explore now, so the iteration boxes show; the re-run's
    // read sits in explore's second visit, not in draft_plan.
    expect(pathOfCall(state, 'w2')).toEqual(['planner', 'planner/explore', 'planner/explore#2']);
  });
});
