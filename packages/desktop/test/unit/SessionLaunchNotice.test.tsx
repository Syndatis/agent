/** @vitest-environment jsdom */
import type { ToolCallEntry } from '@syndatis-agent/session-view';
import { cleanup, fireEvent, render, screen } from '@testing-library/react';
import React from 'react';
import { afterEach, expect, test, vi } from 'vitest';

import SessionLaunchNotice from '../../src/components/SessionLaunchNotice';

const call: ToolCallEntry = { id: 'launch', name: 'workspace_launch', status: 'done', args: { kind: 'codex', title: 'Review parser' }, result: JSON.stringify({ sessionId: 'sess_child', status: 'running' }) };
afterEach(cleanup);

test('shows a traceable session link and opens it inside the app', () => {
  const open = vi.fn();
  render(<SessionLaunchNotice call={call} onOpenSession={open} />);
  expect(screen.getByText('Session started · Codex')).toBeTruthy();
  expect(screen.getByText('sess_child')).toBeTruthy();
  const link = screen.getByRole('link', { name: 'Open session: Review parser' });
  expect(link.getAttribute('href')).toBe('/?session=sess_child');
  fireEvent.click(link);
  expect(open).toHaveBeenCalledWith('sess_child');
});

test('leaves modified clicks available for opening a new tab', () => {
  const open = vi.fn();
  render(<SessionLaunchNotice call={call} onOpenSession={open} />);
  fireEvent.click(screen.getByRole('link'), { ctrlKey: true });
  expect(open).not.toHaveBeenCalled();
});

test.each([
  { status: 'pending' as const },
  { status: 'error' as const, error: 'Failed' },
  { result: '{invalid json' },
  { result: JSON.stringify({ error: 'No such directory' }) },
  { result: { sessionId: '../../other' } },
  { name: 'unrelated_tool' },
])('does not announce an unsuccessful or unrelated launch: %j', (overrides) => {
  render(<SessionLaunchNotice call={{ ...call, ...overrides }} />);
  expect(screen.queryByRole('region')).toBeNull();
  expect(screen.queryByRole('link')).toBeNull();
});

test('handles object results and uses the assignment when no title was supplied', () => {
  render(<SessionLaunchNotice call={{ ...call, args: { kind: 'workflow', prompt: 'Inspect architecture' }, result: { sessionId: 'workflow-123', status: 'started' } }} />);
  expect(screen.getByText('Session started · Syndatis workflow')).toBeTruthy();
  expect(screen.getByRole('link', { name: 'Open session: Inspect architecture' }).getAttribute('href')).toBe('/?session=workflow-123');
});

test('shows a background workflow a main chat started, named by its workflow', () => {
  render(<SessionLaunchNotice call={{ ...call, name: 'run_workflow', args: { workflow: 'security-auditor' }, result: JSON.stringify({ sessionId: 'sess_run', status: 'running' }) }} />);
  expect(screen.getByText('Session started · Syndatis workflow')).toBeTruthy();
  expect(screen.getByRole('link', { name: 'Open session: security-auditor' })).toBeTruthy();
});
