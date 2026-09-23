/**
 * Tests for folding the shared transcript's flat entry list back into boxes.
 *
 * The tree is the desktop's whole projection of the shared model, so these pin
 * the structural rules: root entries stay at the top level, a step's work nests
 * under it, a looped state folds into ONE box, and the chrome level for a single
 * iteration is dropped.
 */
import { applyEvent, initialState, type SessionEventLike, type ViewState } from '@syndatis-agent/session-view';
import { describe, expect, it } from 'vitest';

import { buildTree } from '../../src/components/TranscriptTree';

const replay = (events: SessionEventLike[]): ViewState => events.reduce(applyEvent, initialState());

/** Group keys at one level of the tree, in order. */
const groupKeys = (nodes: ReturnType<typeof buildTree>): string[] =>
  nodes.filter((n): n is Extract<typeof n, { kind: 'group' }> => n.kind === 'group').map((n) => n.key);

const entryCount = (nodes: ReturnType<typeof buildTree>): number =>
  nodes.filter((n) => n.kind === 'entry').length;

describe('buildTree', () => {
  it('keeps main-agent turns at the root', () => {
    const state = replay([
      { type: 'message_user', data: { content: 'hi' } },
      { type: 'message_assistant', data: { content: 'hello' } },
    ]);
    const tree = buildTree(state, state.entries);
    expect(groupKeys(tree)).toEqual([]);
    expect(entryCount(tree)).toBe(2);
  });

  it('nests a step’s work under its box, skipping the lone-iteration chrome', () => {
    const state = replay([
      { type: 'subworkflow_started', data: { workflowId: 'wf' } },
      { type: 'subworkflow_transition', data: { fromState: 'plan', toState: 'code' } },
      { type: 'subworkflow_agent_message', data: { source: 'coder', content: 'patching' } },
    ]);
    const tree = buildTree(state, state.entries);
    expect(groupKeys(tree)).toEqual(['subworkflow']);
    const step = (tree[0] as Extract<(typeof tree)[0], { kind: 'group' }>).children;
    expect(groupKeys(step)).toEqual(['subworkflow/code']);
    // One visit ⇒ the iteration level is dropped, so the message sits directly
    // in the step box.
    const inStep = (step[0] as Extract<(typeof step)[0], { kind: 'group' }>).children;
    expect(groupKeys(inStep)).toEqual([]);
    expect(entryCount(inStep)).toBe(1);
  });

  it('folds a looped state into one box with an iteration per visit', () => {
    const state = replay([
      { type: 'subworkflow_started', data: { workflowId: 'wf' } },
      { type: 'subworkflow_transition', data: { toState: 'prove' } },
      { type: 'subworkflow_agent_message', data: { source: 'p', content: 'round 1' } },
      { type: 'subworkflow_transition', data: { toState: 'skeptic' } },
      { type: 'subworkflow_transition', data: { toState: 'prove' } },
      { type: 'subworkflow_agent_message', data: { source: 'p', content: 'round 2' } },
    ]);
    const tree = buildTree(state, state.entries);
    const container = (tree[0] as Extract<(typeof tree)[0], { kind: 'group' }>).children;
    // `prove` appears ONCE despite two visits; `skeptic` is its own step.
    expect(groupKeys(container)).toEqual(['subworkflow/prove', 'subworkflow/skeptic']);
    const prove = (container[0] as Extract<(typeof container)[0], { kind: 'group' }>).children;
    // Two visits ⇒ both iteration boxes are now meaningful and rendered.
    expect(groupKeys(prove)).toEqual(['subworkflow/prove#1', 'subworkflow/prove#2']);
  });

  it('keeps concurrent subagents in separate boxes', () => {
    const state = replay([
      { type: 'subagent_started', data: { personaId: 'a', personaName: 'A' } },
      { type: 'subagent_started', data: { personaId: 'b', personaName: 'B' } },
      { type: 'subagent_message', data: { personaId: 'a', content: 'from a' } },
      { type: 'subagent_message', data: { personaId: 'b', content: 'from b' } },
    ]);
    const tree = buildTree(state, state.entries);
    expect(groupKeys(tree)).toEqual(['a', 'b']);
  });

  it('gives a second delegation to the SAME persona its own box, in its own place', () => {
    // Regression: both runs keyed on the bare persona id, so run #2 folded into
    // run #1's box — which renders at run #1's position, ABOVE everything the
    // orchestrator said in between. A live second subagent therefore looked
    // like it had stopped streaming, while its events piled up out of view in
    // an earlier box already marked finished.
    const state = replay([
      { type: 'message_user', data: { content: 'analyse the race' } },
      { type: 'subagent_started', data: { personaId: 'researcher', personaName: 'Researcher' } },
      { type: 'subagent_tool_call', data: { personaId: 'researcher', id: 'a1', name: 'fetch' } },
      { type: 'subagent_finished', data: { personaId: 'researcher', ok: true, report: 'one' } },
      { type: 'message_assistant', data: { content: 'now the code study' } },
      { type: 'subagent_started', data: { personaId: 'researcher', personaName: 'Researcher' } },
      { type: 'subagent_tool_call', data: { personaId: 'researcher', id: 'b1', name: 'fs_read' } },
    ]);
    const tree = buildTree(state, state.entries);
    // Two boxes, and the second sits AFTER the orchestrator's message — i.e. at
    // the bottom of the transcript, where the user is watching.
    expect(groupKeys(tree)).toEqual(['researcher', 'researcher~2']);
    const kinds = tree.map((n) => (n.kind === 'group' ? `group:${n.key}` : `entry:${n.entry.kind}`));
    expect(kinds.indexOf('group:researcher~2')).toBeGreaterThan(kinds.indexOf('entry:assistant'));
    // Both boxes are still titled by the persona's friendly name.
    expect(state.groupLabels['researcher~2']).toBe('Researcher');
  });

  it('gives the next delegation its own box even when the previous never finished', () => {
    // Regression: `open` was a flag cleared only by `subagent_finished`, so an
    // interrupted or crashed child left the run open forever and every later
    // delegation to that persona folded back into the dead box — reintroducing
    // exactly the bug run keys exist to fix.
    const state = replay([
      { type: 'subagent_started', data: { personaId: 'planner', personaName: 'Planner' } },
      { type: 'subagent_tool_call', data: { personaId: 'planner', id: 'a1', name: 'fs_read' } },
      // ...run is killed here: no subagent_finished ever arrives.
      { type: 'message_assistant', data: { content: 'retrying' } },
      { type: 'subagent_started', data: { personaId: 'planner', personaName: 'Planner' } },
      { type: 'subagent_tool_call', data: { personaId: 'planner', id: 'b1', name: 'fs_glob' } },
    ]);
    expect(groupKeys(buildTree(state, state.entries))).toEqual(['planner', 'planner~2']);
  });

  it('holds a concurrent box open until EVERY sibling has finished', () => {
    // `open` is a refcount: with a plain flag the first sibling to finish
    // released the shared box, and the other sibling's remaining events
    // resolved into the NEXT delegation's box.
    const state = replay([
      { type: 'subagent_started', data: { personaId: 'worker', personaName: 'Worker' } },
      { type: 'subagent_started', data: { personaId: 'worker', personaName: 'Worker' } },
      { type: 'subagent_finished', data: { personaId: 'worker', ok: true } }, // sibling A
      // Sibling B is still going: its work must stay in the shared box.
      { type: 'subagent_tool_call', data: { personaId: 'worker', id: 'b1', name: 'still_running' } },
    ]);
    const tree = buildTree(state, state.entries);
    expect(groupKeys(tree)).toEqual(['worker']);
    const box = tree.find((n): n is Extract<typeof n, { kind: 'group' }> => n.kind === 'group')!;
    const ids = box.children.flatMap((c) =>
      c.kind === 'entry' && c.entry.kind === 'assistant' ? c.entry.tools.map((t) => t.id) : [],
    );
    expect(ids).toContain('b1');
  });

  it('uses run ids so a surviving sibling and late finish cannot corrupt the next run', () => {
    const state = replay([
      { type: 'subagent_started', data: { runId: 'a', personaId: 'worker', personaName: 'Worker' } },
      { type: 'subagent_started', data: { runId: 'b', personaId: 'worker', personaName: 'Worker' } },
      { type: 'subagent_finished', data: { runId: 'a', personaId: 'worker', ok: true } },
      { type: 'subagent_finished', data: { runId: 'b', personaId: 'worker', ok: true } },
      { type: 'message_assistant', data: { content: 'starting another worker' } },
      { type: 'subagent_started', data: { runId: 'c', personaId: 'worker', personaName: 'Worker' } },
      // A duplicate finish from A must land in A's box and must not close C.
      { type: 'subagent_finished', data: { runId: 'a', personaId: 'worker', ok: true } },
      { type: 'subagent_tool_call', data: { runId: 'c', personaId: 'worker', id: 'c1', name: 'new_work' } },
      // A delayed event from B stays in B's own box — concurrent runs of one
      // persona each have a box, since their events carry run ids.
      { type: 'subagent_tool_call', data: { runId: 'b', personaId: 'worker', id: 'b-late', name: 'late_tail' } },
    ]);
    const tree = buildTree(state, state.entries);
    expect(groupKeys(tree)).toEqual(['worker', 'worker~2', 'worker~3']);
    const first = tree.find((node) => node.kind === 'group' && node.key === 'worker~2');
    const second = tree.find((node) => node.kind === 'group' && node.key === 'worker~3');
    const toolIds = (node: typeof first) => node?.kind === 'group'
      ? node.children.flatMap((child) =>
          child.kind === 'entry' && child.entry.kind === 'assistant'
            ? child.entry.tools.map((tool) => tool.id)
            : [],
        )
      : [];
    expect(toolIds(first)).toContain('b-late');
    expect(toolIds(second)).toContain('c1');
    expect(toolIds(second)).not.toContain('b-late');
  });

  it('a stream that resumes mid-run does not hand the next run the same box', () => {
    // A reconnect past `subagent_started` lazily creates the run record. It
    // seeds an IN-FLIGHT run, so the next genuine `started` allocates a fresh
    // key instead of re-issuing the bare persona id these entries already used.
    const state = replay([
      // No `subagent_started` — the replay begins after it.
      { type: 'subagent_tool_call', data: { personaId: 'researcher', id: 'a1', name: 'fetch' } },
      { type: 'subagent_finished', data: { personaId: 'researcher', ok: true } },
      { type: 'message_assistant', data: { content: 'next' } },
      { type: 'subagent_started', data: { personaId: 'researcher', personaName: 'Researcher' } },
      { type: 'subagent_tool_call', data: { personaId: 'researcher', id: 'b1', name: 'fs_read' } },
    ]);
    expect(groupKeys(buildTree(state, state.entries))).toEqual(['researcher', 'researcher~2']);
  });

  it('keeps a persona’s concurrent children in one box (a `started` while still open)', () => {
    // run_subagent blocks, so a second `started` before the first finishes means
    // children running at once. They interleave — splitting them by arrival
    // order would scatter one child's steps across both boxes.
    const state = replay([
      { type: 'subagent_started', data: { personaId: 'worker', personaName: 'Worker' } },
      { type: 'subagent_started', data: { personaId: 'worker', personaName: 'Worker' } },
      { type: 'subagent_message', data: { personaId: 'worker', content: 'interleaved' } },
    ]);
    expect(groupKeys(buildTree(state, state.entries))).toEqual(['worker']);
  });
});

describe('buildTree empty steps', () => {
  it('still shows a state that was entered but produced nothing', () => {
    // Passing THROUGH a state is information: a gateway that emitted no message
    // must not vanish from the transcript.
    const state = replay([
      { type: 'subworkflow_started', data: { workflowId: 'wf' } },
      { type: 'subworkflow_transition', data: { toState: 'gateway' } },
      { type: 'subworkflow_transition', data: { toState: 'work' } },
      { type: 'subworkflow_agent_message', data: { content: 'did it' } },
    ]);
    const tree = buildTree(state, state.entries);
    const container = (tree[0] as Extract<(typeof tree)[0], { kind: 'group' }>).children;
    expect(groupKeys(container)).toContain('subworkflow/gateway');
    expect(groupKeys(container)).toContain('subworkflow/work');
  });

  it('does not invent boxes for a container that never appeared', () => {
    const state = replay([{ type: 'message_assistant', data: { content: 'plain chat' } }]);
    expect(groupKeys(buildTree(state, state.entries))).toEqual([]);
  });
});
