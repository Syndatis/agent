/**
 * @vitest-environment jsdom
 *
 * TranscriptTree's collapse is CONTROLLED by the caller: a box whose key is in
 * `collapsedGroups` is collapsed, and collapsing unmounts its descendants. This
 * is the contract the outline relies on — AgentSessionView expands a target's
 * ancestors (via `ancestorKeys`) in the same render that selects it, so the
 * target box is mounted before the scroll effect looks for its `[data-group]`.
 * Before the state was lifted, a box-local reveal effect mounted the descendant
 * only on a later commit, so the first outline click scrolled to nothing.
 */
import {
  applyEvent,
  initialState,
  type Entry,
  type SessionEventLike,
  type ViewState,
} from '@syndatis-agent/session-view';
import { cleanup, fireEvent, render } from '@testing-library/react';
import React from 'react';
import { afterEach, describe, expect, it } from 'vitest';

import TranscriptTree from '../../src/components/TranscriptTree';

afterEach(cleanup);

const replay = (events: SessionEventLike[]): ViewState =>
  events.reduce(applyEvent, initialState());

/** A sub-workflow with a parent container box and a child state box. */
const sampleState = (): ViewState =>
  replay([
    { type: 'subworkflow_started', data: { workflowId: 'wf' } },
    { type: 'subworkflow_transition', data: { fromState: 'plan', toState: 'code' } },
    { type: 'subworkflow_agent_message', data: { source: 'coder', content: 'patching' } },
  ]);

/** Drives TranscriptTree with real controlled collapse state, like AgentSessionView. */
const Harness: React.FC<{ state: ViewState; initialCollapsed: string[] }> = ({
  state,
  initialCollapsed,
}) => {
  const [collapsed, setCollapsed] = React.useState<ReadonlySet<string>>(
    () => new Set(initialCollapsed),
  );
  const onToggle = (key: string) =>
    setCollapsed((prev) => {
      const next = new Set(prev);
      if (next.has(key)) next.delete(key);
      else next.add(key);
      return next;
    });
  return (
    <TranscriptTree
      state={state}
      entries={state.entries}
      collapsedGroups={collapsed}
      onToggle={onToggle}
      renderEntry={(entry: Entry) => <div data-entry={entry.id} />}
    />
  );
};

describe('TranscriptTree controlled collapse', () => {
  it('unmounts a collapsed ancestor box’s descendants, and remounts them when it expands', () => {
    const state = sampleState();
    const { container } = render(
      <Harness state={state} initialCollapsed={['subworkflow']} />,
    );
    // Parent box is on screen; its child state box is NOT, because the parent
    // (its ancestor) is collapsed — this is the condition that made the first
    // outline click find nothing to scroll to.
    expect(container.querySelector('[data-group="subworkflow"]')).toBeTruthy();
    expect(container.querySelector('[data-group="subworkflow/code"]')).toBeNull();

    // Expanding the parent (its header fires onToggle) mounts the child box.
    const header = container.querySelector<HTMLElement>(
      '[data-group="subworkflow"] [role="button"]',
    )!;
    fireEvent.click(header);
    expect(container.querySelector('[data-group="subworkflow/code"]')).toBeTruthy();
  });

  it('shows a box’s descendants when it is not in collapsedGroups', () => {
    const state = sampleState();
    const { container } = render(<Harness state={state} initialCollapsed={[]} />);
    expect(container.querySelector('[data-group="subworkflow/code"]')).toBeTruthy();
  });
});
