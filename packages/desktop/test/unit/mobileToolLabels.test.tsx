/**
 * @vitest-environment jsdom
 *
 * The phone's tool rows read like the desktop's: a TODO call names its
 * elements by title and says when the store refused it.
 */
import { applyEvent, initialState, type ViewState } from '@syndatis-agent/session-view';
import { cleanup, fireEvent, render, screen } from '@testing-library/react';
import React from 'react';
import { afterEach, describe, expect, it, vi } from 'vitest';

import { TodoTitlesContext } from '../../src/components/todoTitles';
import { EntryRow } from '../../src/mobile/MobileTranscript';

function replay(events: any[]): ViewState {
  let state = initialState();
  let seq = 0;
  for (const e of events) state = applyEvent(state, { ...e, seq: ++seq, timestamp: new Date().toISOString() });
  return state;
}

afterEach(cleanup);

describe('phone notices', () => {
  it('render a handoff note as markdown and leave other notices as they are', () => {
    const state = replay([
      { type: 'notice', data: { level: 'info', message: 'Handoff note from OpenAI:\n\n## Goal\n\n**Ship** it' } },
      { type: 'notice', data: { level: 'info', message: 'Kept **as is**' } },
    ]);
    render(<>{state.entries.map((e) => <EntryRow key={e.id} entry={e} options={{ showReasoning: false }} />)}</>);
    const [note, plain] = screen.getAllByTestId('m-notice');
    expect(note.querySelector('h2')?.textContent).toBe('Goal');
    expect(note.querySelector('strong')?.textContent).toBe('Ship');
    expect(plain.textContent).toBe('Kept **as is**');
  });
});

describe('phone tool rows', () => {
  it('name a TODO element by title and mark a refused write', () => {
    const state = replay([
      { type: 'tool_call', data: { id: 't1', name: 'todo_update', arguments: { receipt: 'r', changes: [{ ref: 'td_0123456789abcdef0123456789abcdef', status: 'finished' }] } } },
      { type: 'tool_result', data: { id: 't1', name: 'todo_update', result: JSON.stringify({ ok: false, error: 'not yours' }) } },
    ]);
    const entry = state.entries.find((e) => e.kind === 'assistant')!;
    render(
      <TodoTitlesContext.Provider value={(id) => (id === 'td_0123456789abcdef0123456789abcdef' ? 'Rewrite the parser' : undefined)}>
        <EntryRow entry={entry} options={{ showReasoning: false }} />
      </TodoTitlesContext.Provider>,
    );
    fireEvent.click(screen.getByTestId('m-tools-pill'));
    expect(screen.getByText('TODO (refused): Rewrite the parser → finished')).toBeTruthy();
  });

  it('show the card of a workflow the chat started, without opening the calls', () => {
    const state = replay([
      { type: 'tool_call', data: { id: 't1', name: 'run_workflow', arguments: { workflow: 'security-auditor' } } },
      { type: 'tool_result', data: { id: 't1', name: 'run_workflow', result: JSON.stringify({ sessionId: 'sess_run', status: 'running' }) } },
    ]);
    const open = vi.fn();
    render(<EntryRow entry={state.entries.find((e) => e.kind === 'assistant')!} options={{ showReasoning: false, onOpenSession: open }} />);
    fireEvent.click(screen.getByRole('link', { name: 'Open session: security-auditor' }));
    expect(open).toHaveBeenCalledWith('sess_run');
  });
});
