/**
 * A Claude Code background subagent, as the coding runner relays it: the
 * parent launches it, finishes its turn, and the subagent's work streams in
 * afterwards — past the parent's reply and a `done`. Its steps must stay in
 * its own box rather than land at the root as the parent's.
 */
import { describe, expect, it } from 'vitest';

import { applyEvent, seedFromSnapshot, type Entry, type SessionEventLike, type ViewState } from '../../src/index.js';

const replay = (events: SessionEventLike[]): ViewState =>
  events.reduce(applyEvent, seedFromSnapshot({ id: 's', type: 'chat', status: 'idle' }));

describe('a background subagent from Claude Code', () => {
  it('keeps its work in its own box after the parent has replied and gone idle', () => {
    const run = { runId: 'agent-1', personaId: 'general-purpose' };
    let seq = 0;
    const ev = (type: string, data: Record<string, unknown>): SessionEventLike => ({ type, seq: ++seq, data });
    const state = replay([
      ev('message_user', { role: 'user', content: 'Launch a reviewer' }),
      ev('tool_call', { id: 'agent-1', name: 'Agent', arguments: { description: 'Review the PR', run_in_background: true } }),
      ev('subagent_started', { ...run, personaName: 'Review the PR', instruction: 'Review it.' }),
      ev('tool_result', { id: 'agent-1', result: 'Async agent launched' }),
      ev('message_assistant', { content: 'Launched.' }),
      ev('done', { status: 'completed' }),
      ev('subagent_message', { ...run, content: 'Reading the diff.' }),
      ev('subagent_tool_call', { ...run, id: 'r1', name: 'Read', arguments: { file_path: 'a.cpp' } }),
      ev('subagent_tool_result', { ...run, id: 'r1', result: 'int main' }),
      ev('subagent_finished', { ...run, ok: true }),
      ev('session_status', { status: 'running' }),
      ev('message_assistant', { content: 'The review is in.' }),
    ]);

    const assistants = state.entries.filter((e): e is Extract<Entry, { kind: 'assistant' }> => e.kind === 'assistant');
    const box = assistants.find((a) => a.content === 'Reading the diff.')!;
    expect(box.path).toEqual(['general-purpose']);
    // The subagent's Read is in its box, done; the root holds only the parent's own call.
    expect(box.tools.map((c) => [c.name, c.status])).toEqual([['Read', 'done']]);
    const root = assistants.filter((a) => !a.path?.length);
    expect(root.map((a) => a.content)).toEqual(['Launched.', 'The review is in.']);
    expect(root.flatMap((a) => a.tools).map((c) => c.name)).toEqual(['Agent']);
  });
});
