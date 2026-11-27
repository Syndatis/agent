/**
 * @vitest-environment jsdom
 *
 * Tool calls waiting for approval on the phone's Now: a card per call with
 * the session, the tool, the reason and the arguments, answered with Allow
 * once or Deny on the card; what waits on the user counts them once; and the
 * dialog closes with Not now on a screen without an Escape key.
 */
import { defaultSettings, type ApprovalSnapshot, type PendingApproval } from '@syndatis-agent/permissions';
import type { DashboardTask } from '@syndatis-agent/session-view';
import { act, cleanup, fireEvent, render, screen, waitFor, within } from '@testing-library/react';
import React from 'react';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';

vi.mock('../../src/lib/api', () => ({
  decidePermission: vi.fn(),
  subscribePermissionApprovals: vi.fn(),
}));

import { PermissionApprovalsProvider, useApprovalSession } from '../../src/components/PermissionApprovals';
import { decidePermission, subscribePermissionApprovals } from '../../src/lib/api';
import { ApprovalCards, needYouCount, risksOver } from '../../src/mobile/MobileApprovals';

const thresholds = defaultSettings().thresholds;
const row = (id: string, sessionId: string, over: Partial<PendingApproval> = {}): PendingApproval => ({
  id, sessionId, sessionTitle: `Chat ${sessionId}`,
  tool: { name: 'shell_exec', arguments: { command: 'rm -rf build' } },
  reason: 'Risk thresholds exceeded: accidentalRemoval.', thresholds, createdAt: new Date().toISOString(), ...over,
});
const task = (id: string, state: DashboardTask['state'], active: string[] = []): DashboardTask => ({
  id, title: id, kind: 'chat', projectId: 'p', taskId: 'p:default', status: state === 'needs-input' ? 'waiting-input' : 'running', state,
  lastActivityAt: new Date().toISOString(), summary: '', active: active.map((a) => ({ id: a, title: a, kind: 'chat', status: 'running', updatedAt: '' })),
});

let push: (value: ApprovalSnapshot) => void;
beforeEach(() => {
  vi.resetAllMocks();
  vi.mocked(subscribePermissionApprovals).mockImplementation(async (callback) => { push = callback; return () => {}; });
  vi.mocked(decidePermission).mockResolvedValue({ ok: true });
});
afterEach(cleanup);

describe('needYouCount', () => {
  it('counts the tasks that ask, and an approval only when no such task already counts its session', () => {
    const running = [task('a', 'needs-input', ['a-child']), task('b', 'running')];
    expect(needYouCount(running, [])).toBe(1);
    // The asking task's own question, and one in a session under it: still one.
    expect(needYouCount(running, [{ sessionId: 'a' }, { sessionId: 'a-child' }])).toBe(1);
    // A running task's session waiting on an approval needs the user too.
    expect(needYouCount(running, [{ sessionId: 'b' }])).toBe(2);
    expect(needYouCount([], [{ sessionId: 'x' }, { sessionId: 'y' }])).toBe(2);
  });
});

describe('risksOver', () => {
  it('lists only the risks above their thresholds, worst first', () => {
    const scores = { ...Object.fromEntries(Object.keys(thresholds).map((k) => [k, 0])), accidentalRemoval: 0.5, malicious: 0.9 } as PendingApproval['thresholds'];
    expect(risksOver({ scores, thresholds }).map((r) => r.risk)).toEqual(['malicious', 'accidentalRemoval']);
    expect(risksOver({ thresholds })).toEqual([]);
  });
});

describe('ApprovalCards', () => {
  it('shows nothing while nothing waits', async () => {
    render(<PermissionApprovalsProvider><ApprovalCards onOpenSession={vi.fn()} /></PermissionApprovalsProvider>);
    await act(async () => push({ pending: [] }));
    expect(screen.queryByTestId('m-approvals')).toBeNull();
  });

  it('answers each call on its card: Allow once, Deny, or Open its session', async () => {
    const open = vi.fn();
    render(<PermissionApprovalsProvider><ApprovalCards onOpenSession={open} /></PermissionApprovalsProvider>);
    await act(async () => push({ pending: [row('ap-1', 's1'), row('ap-2', 's2', { tool: { name: 'fs_write', arguments: { path: 'a.txt' } } })] }));
    // No session is open here, so the dialog stays shut: the cards ask.
    expect(screen.queryByRole('alertdialog')).toBeNull();
    const cards = screen.getAllByTestId('m-approval');
    expect(cards).toHaveLength(2);
    expect(within(cards[0]).getByText('Chat s1')).toBeTruthy();
    expect(within(cards[0]).getByText('Risk thresholds exceeded: accidentalRemoval.')).toBeTruthy();
    expect(within(cards[0]).getByLabelText('Arguments').textContent).toContain('rm -rf build');

    fireEvent.click(within(cards[0]).getByRole('button', { name: 'Allow once' }));
    await waitFor(() => expect(decidePermission).toHaveBeenCalledWith('ap-1', true));
    await waitFor(() => expect(screen.getAllByTestId('m-approval')).toHaveLength(1));

    const second = screen.getByTestId('m-approval');
    fireEvent.click(within(second).getByRole('button', { name: 'Open' }));
    expect(open).toHaveBeenCalledWith('s2');
    fireEvent.click(within(second).getByRole('button', { name: 'Deny' }));
    await waitFor(() => expect(decidePermission).toHaveBeenCalledWith('ap-2', false));
    await waitFor(() => expect(screen.queryByTestId('m-approvals')).toBeNull());
  });

  it('says why a decision failed and leaves the call to answer again', async () => {
    vi.mocked(decidePermission).mockRejectedValueOnce(new Error('This approval is no longer pending.'));
    render(<PermissionApprovalsProvider><ApprovalCards onOpenSession={vi.fn()} /></PermissionApprovalsProvider>);
    await act(async () => push({ pending: [row('ap-1', 's1')] }));
    fireEvent.click(screen.getByRole('button', { name: 'Allow once' }));
    expect(await screen.findByRole('alert')).toHaveProperty('textContent', 'This approval is no longer pending.');
    expect((screen.getByRole('button', { name: 'Allow once' }) as HTMLButtonElement).disabled).toBe(false);
  });
});

describe('the approval dialog', () => {
  it('closes with Not now without deciding; the call keeps waiting on its card', async () => {
    function OpenSession() { useApprovalSession('s1'); return null; }
    render(<PermissionApprovalsProvider><OpenSession /><ApprovalCards onOpenSession={vi.fn()} /></PermissionApprovalsProvider>);
    await act(async () => push({ pending: [row('ap-1', 's1')] }));
    expect(screen.getByRole('alertdialog')).toBeTruthy();
    fireEvent.click(screen.getByRole('button', { name: 'Not now' }));
    await waitFor(() => expect(screen.queryByRole('alertdialog')).toBeNull());
    expect(decidePermission).not.toHaveBeenCalled();
    expect(screen.getByTestId('m-approval')).toBeTruthy();
  });
});
