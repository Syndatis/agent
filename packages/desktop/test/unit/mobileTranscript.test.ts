/**
 * How the phone folds a transcript: the conversation stays, a delegation's
 * every step becomes one card, and the Steps tab still knows the tree.
 */
import { applyEvent, initialState, visibleEntries, type ViewState } from '@syndatis-agent/session-view';
import { describe, expect, it } from 'vitest';

import { chatItems, delegationCount, iterationReply } from '../../src/mobile/MobileTranscript';

let seq = 0;
function ev(type: string, data: Record<string, unknown>): any {
  return { type, data, emitter: 'chat', seq: ++seq, ts: new Date().toISOString() };
}

function replay(events: any[]): ViewState {
  let state = initialState();
  for (const e of events) state = applyEvent(state, e);
  return state;
}

const run = { runId: 'r1', personaId: 'coder' };

describe('chatItems', () => {
  it('keeps root entries and folds a delegation into one card', () => {
    const state = replay([
      ev('message_user', { role: 'user', content: 'Refactor the parser.' }),
      ev('subagent_started', { ...run, personaName: 'Coder++', instruction: 'Do it.' }),
      ev('subagent_transition', { ...run, source: 'coding-council', to: 'explore', name: 'start' }),
      ev('subagent_tool_call', { ...run, source: 'coding-council', id: 't1', name: 'fs_read', arguments: {} }),
      ev('subagent_transition', { ...run, source: 'coding-council', from: 'explore', to: 'plan', name: 'next' }),
      ev('subagent_tool_call', { ...run, source: 'coding-council', id: 't2', name: 'fs_write', arguments: {} }),
      ev('subagent_finished', { ...run, ok: true }),
      ev('message_assistant', { content: 'Done: the parser is split into three modules.' }),
    ]);

    const items = chatItems(state, visibleEntries(state));
    expect(items.map((i) => (i.kind === 'entry' ? i.entry.kind : `card:${i.key}`))).toEqual([
      'user',
      'card:coder',
      'assistant',
    ]);
    const card = items[1];
    if (card.kind !== 'delegation') throw new Error('expected a card');
    // The brief, two steps' worth of calls, and the finished notice all fold in.
    expect(card.entries.length).toBeGreaterThanOrEqual(4);
    expect(delegationCount(state)).toBe(1);
  });

  it('gives a delegation revisited later a second card, in order', () => {
    const state = replay([
      ev('subagent_started', { ...run, personaName: 'Coder++', instruction: 'First.' }),
      ev('subagent_finished', { ...run, ok: true }),
      ev('message_assistant', { content: 'Between.' }),
      ev('subagent_started', { runId: 'r2', personaId: 'coder', personaName: 'Coder++', instruction: 'Second.' }),
      ev('subagent_finished', { runId: 'r2', personaId: 'coder', ok: true }),
    ]);
    const items = chatItems(state, visibleEntries(state));
    expect(items.map((i) => (i.kind === 'entry' ? i.entry.kind : `card:${i.key}`))).toEqual([
      'card:coder',
      'assistant',
      'card:coder~2',
    ]);
    expect(delegationCount(state)).toBe(2);
  });

  it('gives delegations that ran side by side one card each, in the order they began', () => {
    const r = (runId: string) => ({ runId, personaId: 'researcher' });
    const state = replay([
      ev('message_user', { role: 'user', content: 'Map the repo.' }),
      ev('subagent_started', { ...r('a'), personaName: 'Researcher', instruction: 'ggml' }),
      ev('subagent_started', { ...r('b'), personaName: 'Researcher', instruction: 'llama' }),
      ev('subagent_tool_call', { ...r('b'), id: 'b1', name: 'fs_read', arguments: {} }),
      ev('subagent_tool_call', { ...r('a'), id: 'a1', name: 'fs_read', arguments: {} }),
      ev('subagent_message', { ...r('b'), content: 'llama done' }),
      ev('subagent_message', { ...r('a'), content: 'ggml done' }),
      ev('subagent_finished', { ...r('a'), ok: true }),
      ev('subagent_finished', { ...r('b'), ok: true }),
    ]);
    const items = chatItems(state, visibleEntries(state));
    expect(items.map((i) => (i.kind === 'entry' ? i.entry.kind : `card:${i.key}`))).toEqual([
      'user',
      'card:researcher',
      'card:researcher~2',
    ]);
  });

  it('leaves a plain chat as entries alone', () => {
    const state = replay([
      ev('message_user', { role: 'user', content: 'hi' }),
      ev('message_assistant', { content: 'hello' }),
    ]);
    expect(chatItems(state, visibleEntries(state)).every((i) => i.kind === 'entry')).toBe(true);
    expect(delegationCount(state)).toBe(0);
  });
});

describe('an iterative run', () => {
  it('gives each request its own cards, so each answer stays below its request', () => {
    const state = replay([
      ev('agent_start', { initialState: 'awaitQuery' }),
      ev('human_input_required', { prompt: 'What next?', options: [], executionId: 'x' }),
    ]);
    state.iterative = true;
    const ask = (text: string, answer: string, from: string) => {
      state.entries.push({ kind: 'user', id: `u-${text}`, ts: '', content: text } as never);
      for (const e of [
        ev('human_input_received', { option: 'ask', params: { query: text } }),
        ev('agent_progress', { fromState: from, toState: 'reply', transition: 'ask' }),
        ev('agent_message', { content: answer, state: 'reply' }),
        ev('agent_progress', { fromState: 'reply', toState: 'awaitQuery', transition: 'done' }),
        ev('human_input_required', { prompt: 'What next?', options: [], executionId: 'x' }),
      ]) applyEvent(state, e);
    };
    ask('Say hello.', 'Hello!', 'awaitQuery');
    ask('Say goodbye.', 'Goodbye!', 'awaitQuery');
    const items = chatItems(state, visibleEntries(state));
    expect(items.map((i) => (i.kind === 'entry' ? `${i.entry.kind}` : `card:${iterationReply(i.entries)?.content}`))).toEqual([
      'user', 'card:Hello!', 'user', 'card:Goodbye!',
    ]);
  });
});

describe('iterationReply', () => {
  it("is the last thing a step's agent said, for an iterative run's chat", () => {
    const entry = (kind: string, content: string, id: string) => ({ kind, content, id, ts: '' }) as never;
    expect(iterationReply([entry('assistant', 'Thinking it over.', 'a'), entry('tool', '', 't'), entry('assistant', 'Hello, phone!', 'b')])).toMatchObject({ id: 'b' });
    expect(iterationReply([entry('assistant', 'Hello.', 'a'), entry('assistant', '  ', 'b')])).toMatchObject({ id: 'a' });
    expect(iterationReply([entry('user', 'Hi', 'u')])).toBeUndefined();
  });
});
