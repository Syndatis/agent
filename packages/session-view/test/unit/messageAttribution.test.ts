import { describe, expect, it } from 'vitest';

import { applyEvent, initialState, isGroupVisible, type ViewState } from '../../src/transcript.js';

/**
 * A state's turn usually ENDS with its transition, so the message that closes
 * the turn arrives after the next state has been entered. Observed live: a
 * Foreach worker's tool calls and its "Finding saved" text were pulled into
 * the gateway state's box — above everything that followed — on every
 * iteration. The text belongs with the work it summarises.
 */

let seq = 0;
function ev(type: string, data: Record<string, unknown>): any {
  return { type, data, emitter: 'chat', seq: ++seq, ts: new Date().toISOString() };
}

const run = { runId: 'r1', personaId: 'researcher' };
const wf = 'internet-researcher';
const transition = (from: string, to: string) => ev('subagent_transition', { ...run, source: wf, from, to, name: 'next' });
const call = (id: string, name: string) => ev('subagent_tool_call', { ...run, source: wf, id, name, arguments: {} });
const message = (content: string, state?: string) => ev('subagent_message', { ...run, source: wf, content, state });

function replay(events: any[]): ViewState {
  let state = initialState();
  for (const e of events) state = applyEvent(state, e);
  return state;
}

function drawn(state: ViewState, entry: any): string[] {
  return (entry.path ?? []).filter((k: string) => isGroupVisible(state, k));
}

function assistants(state: ViewState): any[] {
  return state.entries.filter((e) => e.kind === 'assistant');
}

describe('a turn-closing message after a transition', () => {
  it('stays with the tool calls of the turn it closes, not the next step', () => {
    const state = replay([
      ev('subagent_started', { ...run, personaName: 'Researcher', instruction: 'sweep' }),
      transition('', 'scan_sources'),
      transition('scan_sources', 'process_source'),
      call('p1', 'fetch_content'),
      call('p2', 'memory_set'),
      transition('process_source', 'scan_sources'),   // the worker's `next`, inside its turn
      message('Finding saved. Transitioning.'),        // its closing text, after the transition
      transition('scan_sources', 'process_source'),
      call('p3', 'fetch_content'),
    ]);

    const [first, second] = assistants(state);
    expect(first.content).toBe('Finding saved. Transitioning.');
    expect(Object.values(first.tools).map((t: any) => t.name)).toEqual(['fetch_content', 'memory_set']);
    expect(drawn(state, first)).toEqual(['researcher', 'researcher/process_source', 'researcher/process_source#1']);
    expect(drawn(state, second)).toEqual(['researcher', 'researcher/process_source', 'researcher/process_source#2']);
    // The gateway state has no work of its own, so it never becomes a box.
    expect(state.entries.some((e) => (e as any).path?.includes('researcher/scan_sources'))).toBe(false);
  });

  it('lands a fresh message in the named state’s latest visit when it carries one', () => {
    const state = replay([
      ev('subagent_started', { ...run, personaName: 'Researcher', instruction: 'sweep' }),
      transition('', 'draft'),
      call('d1', 'memory_set'),
      message('Draft stored.', 'draft'),               // folds into draft's bubble
      transition('draft', 'critique'),
      message('Moving to critique now.', 'draft'),     // no open bubble: a new entry, still filed under draft
      call('c1', 'memory_set'),
    ]);

    const [draft, closing, critique] = assistants(state);
    expect(draft.content).toBe('Draft stored.');
    expect(drawn(state, closing)).toEqual(['researcher', 'researcher/draft']);
    expect(drawn(state, critique)).toEqual(['researcher', 'researcher/critique']);
  });

  it('applies to the main workflow too', () => {
    const state = replay([
      ev('agent_start', { type: 'StateMachine', initialState: 'first' }),
      ev('tool_call_requested', { id: 't1', name: 'fs_read', arguments: {} }),
      ev('agent_progress', { fromState: 'first', toState: 'second', transition: 'next' }),
      ev('agent_message', { content: 'Read it; moving on.', state: 'first' }),
      ev('tool_call_requested', { id: 't2', name: 'fs_write', arguments: {} }),
    ]);
    const [first, second] = assistants(state);
    expect(first.content).toBe('Read it; moving on.');
    expect(drawn(state, first)).toEqual(['workflow/first']);
    expect(drawn(state, second)).toEqual(['workflow/second']);
  });
});
