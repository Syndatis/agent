/**
 * @vitest-environment jsdom
 *
 * The delegation-tree outline beside the chat transcript: each row stands for a
 * subagent / workflow / state box, carries a kind chip, selects its box on
 * click, and folds its children from the caret or the keyboard — WITHOUT the
 * caret being a nested focusable control.
 */
import {
  applyEvent,
  initialState,
  type SessionEventLike,
  type ViewState,
} from '@syndatis-agent/session-view';
import { cleanup, fireEvent, render, within } from '@testing-library/react';
import React from 'react';
import { afterEach, describe, expect, it, vi } from 'vitest';

import OutlineTree from '../../src/components/OutlineTree';

afterEach(cleanup);

const replay = (events: SessionEventLike[]): ViewState =>
  events.reduce(applyEvent, initialState());

/** A session with one sub-workflow (a container + a state) and one subagent. */
const sampleState = (): ViewState =>
  replay([
    { type: 'subworkflow_started', data: { workflowId: 'wf' } },
    { type: 'subworkflow_transition', data: { fromState: 'plan', toState: 'code' } },
    { type: 'subworkflow_agent_message', data: { source: 'coder', content: 'patching' } },
    { type: 'subagent_started', data: { personaId: 'researcher', personaName: 'Researcher' } },
    { type: 'subagent_message', data: { personaId: 'researcher', content: 'found it' } },
  ]);

const renderOutline = (onSelect = vi.fn()) => {
  const state = sampleState();
  const utils = render(
    <OutlineTree state={state} entries={state.entries} rootLabel="My session" onSelect={onSelect} />,
  );
  const row = (key: string) =>
    utils.container.querySelector<HTMLElement>(`[data-key="${key}"]`);
  return { ...utils, onSelect, row };
};

describe('OutlineTree', () => {
  it('renders the root row', () => {
    const { getByTestId } = renderOutline();
    const root = getByTestId('outline-root');
    expect(root.getAttribute('data-key')).toBe('$root');
    expect(within(root).getByText('My session')).toBeTruthy();
  });

  it('renders a subagent row with its label and a `subagent` chip', () => {
    const { row } = renderOutline();
    const researcher = row('researcher')!;
    expect(researcher).toBeTruthy();
    expect(within(researcher).getByText('Researcher')).toBeTruthy();
    expect(within(researcher).getByText('subagent')).toBeTruthy();
  });

  it('renders a sub-workflow row with a `workflow` chip', () => {
    const { row } = renderOutline();
    const subworkflow = row('subworkflow')!;
    expect(subworkflow).toBeTruthy();
    expect(within(subworkflow).getByText('workflow')).toBeTruthy();
  });

  it('calls onSelect with the row key when a row is clicked', () => {
    const { row, onSelect } = renderOutline();
    fireEvent.click(row('researcher')!);
    expect(onSelect).toHaveBeenCalledWith('researcher');
  });

  it('folds the children from the caret without selecting the row', () => {
    const { row, onSelect } = renderOutline();
    // The sub-workflow row has a child state box visible to begin with.
    expect(row('subworkflow/code')).toBeTruthy();
    const caret = row('subworkflow')!.querySelector('span')!;
    fireEvent.click(caret);
    expect(row('subworkflow/code')).toBeNull();
    expect(onSelect).not.toHaveBeenCalled();
  });

  it('collapses and expands a focused row with ArrowLeft / ArrowRight', () => {
    const { row } = renderOutline();
    const subworkflow = row('subworkflow')!;
    expect(row('subworkflow/code')).toBeTruthy();
    fireEvent.keyDown(subworkflow, { key: 'ArrowLeft' });
    expect(row('subworkflow/code')).toBeNull();
    fireEvent.keyDown(subworkflow, { key: 'ArrowRight' });
    expect(row('subworkflow/code')).toBeTruthy();
  });
});
