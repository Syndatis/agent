// @vitest-environment jsdom
import { defaultSettings, type ApprovalSnapshot, type PendingApproval, type PublicPermissionSettings } from '@syndatis-agent/permissions';
import { act, cleanup, fireEvent, render, screen, waitFor } from '@testing-library/react';
import React from 'react';
import { afterEach, beforeEach, expect, test, vi } from 'vitest';

import CompletionBell from '../../src/components/CompletionBell';
import { PermissionApprovalsProvider, useApprovalSession, useAskedByApprovalDialog } from '../../src/components/PermissionApprovals';
import PermissionSettings from '../../src/components/PermissionSettings';
import { decidePermission, getPermissionAssistantDraft, getPermissionSettings, savePermissionSettings, startPermissionAssistant, subscribePermissionApprovals } from '../../src/lib/api';

vi.mock('../../src/lib/api', () => ({
  decidePermission: vi.fn(), subscribePermissionApprovals: vi.fn(), getPermissionSettings: vi.fn(), savePermissionSettings: vi.fn(),
  startPermissionAssistant: vi.fn(), getPermissionAssistantDraft: vi.fn(),
  getSessionCompletions: vi.fn(async () => ({ completions: [], generatedAt: new Date().toISOString() })),
}));
const assistantMounts: string[] = [];
vi.mock('../../src/components/AgentSessionView', () => ({
  default: function AssistantView({ sessionId }: { sessionId: string }) {
    // Once per mount: a view reused for another session would not log again.
    // eslint-disable-next-line react-hooks/exhaustive-deps
    React.useEffect(() => { assistantMounts.push(sessionId); }, []);
    return <div>Assistant conversation</div>;
  },
}));
const publicSettings = (): PublicPermissionSettings => ({ ...defaultSettings(), decision: { ...defaultSettings().decision, hasApiKey: true } });
const row = (sessionId = 'chat'): PendingApproval => ({ id: sessionId + '-approval', sessionId, sessionTitle: 'Review chat', tool: { name: 'shell_exec', arguments: { command: 'rm data' } }, reason: 'Risk thresholds exceeded: accidentalRemoval.', thresholds: defaultSettings().thresholds, createdAt: new Date().toISOString() });
let snapshot: (value: ApprovalSnapshot) => void;
function OpenSession({ id }: { id: string }) { useApprovalSession(id); return <div>Open session</div>; }
beforeEach(() => {
  vi.resetAllMocks(); localStorage.clear(); assistantMounts.length = 0;
  vi.mocked(subscribePermissionApprovals).mockImplementation(async callback => { snapshot = callback; return () => {}; });
  vi.mocked(getPermissionSettings).mockResolvedValue(publicSettings());
  vi.mocked(savePermissionSettings).mockResolvedValue(publicSettings());
  vi.mocked(decidePermission).mockResolvedValue({ ok: true });
});
afterEach(cleanup);

test('current-session approval pops up immediately and allows exactly one call', async () => {
  render(<PermissionApprovalsProvider><OpenSession id="chat" /></PermissionApprovalsProvider>);
  await act(async () => snapshot({ pending: [row()] }));
  expect(screen.getByRole('alertdialog').textContent).toContain('rm data');
  expect(document.activeElement?.textContent).toBe('Deny');
  fireEvent.click(screen.getByRole('button', { name: 'Allow once' }));
  await waitFor(() => expect(screen.queryByRole('alertdialog')).toBeNull());
  expect(decidePermission).toHaveBeenCalledExactlyOnceWith('chat-approval', true);
});

test('another session updates notification badge immediately; opening it shows the approval', async () => {
  const open = vi.fn();
  render(<PermissionApprovalsProvider><OpenSession id="other" /><CompletionBell onOpen={open} /></PermissionApprovalsProvider>);
  await act(async () => snapshot({ pending: [row()] }));
  expect(screen.queryByRole('alertdialog')).toBeNull();
  fireEvent.click(screen.getByRole('button', { name: 'Notifications, 1 unread' }));
  expect(screen.getByText('Tool approvals (1)')).toBeTruthy();
  fireEvent.click(screen.getByRole('button', { name: 'Review chat: shell_exec' }));
  expect(open).toHaveBeenCalledWith('chat');
  expect(screen.getByRole('alertdialog')).toBeTruthy();
  fireEvent.click(screen.getByRole('button', { name: 'Deny' }));
  await waitFor(() => expect(decidePermission).toHaveBeenCalledExactlyOnceWith('chat-approval', false));
});

test('a tool-permission question the dialog asks is not asked inline as well', async () => {
  function Inline({ id, kind }: { id: string; kind?: string }) {
    useApprovalSession(id);
    const asked = useAskedByApprovalDialog(id, { kind });
    return <div>{asked ? 'dialog asks' : 'inline form'}</div>;
  }
  render(<PermissionApprovalsProvider><Inline id="chat" kind="tool-permission" /></PermissionApprovalsProvider>);
  // Before the approvals stream reports anything, the inline form stays.
  expect(screen.getByText('inline form')).toBeTruthy();
  await act(async () => snapshot({ pending: [row()] }));
  expect(screen.getByText('dialog asks')).toBeTruthy();
  cleanup();
  render(<PermissionApprovalsProvider><Inline id="chat" /></PermissionApprovalsProvider>);
  await act(async () => snapshot({ pending: [row()] }));
  // Any other question is still the session's own.
  expect(screen.getByText('inline form')).toBeTruthy();
});

test('Escape closes the approval without deciding; the session asks inline and a notice opens it again', async () => {
  function Inline({ id }: { id: string }) {
    useApprovalSession(id);
    const asked = useAskedByApprovalDialog(id, { kind: 'tool-permission' });
    return <div>{asked ? 'dialog asks' : 'inline form'}</div>;
  }
  const open = vi.fn();
  render(<PermissionApprovalsProvider><Inline id="chat" /><CompletionBell onOpen={open} /></PermissionApprovalsProvider>);
  await act(async () => snapshot({ pending: [row()] }));
  expect(screen.getByText('dialog asks')).toBeTruthy();
  fireEvent.keyDown(screen.getByRole('alertdialog'), { key: 'Escape' });
  await waitFor(() => expect(screen.queryByRole('alertdialog')).toBeNull());
  expect(decidePermission).not.toHaveBeenCalled();
  expect(screen.getByText('inline form')).toBeTruthy();
  // Still pending: the next snapshot does not bring the dialog back, the notice does.
  await act(async () => snapshot({ pending: [row()] }));
  expect(screen.queryByRole('alertdialog')).toBeNull();
  fireEvent.click(screen.getByRole('button', { name: 'Notifications, 1 unread' }));
  fireEvent.click(screen.getByRole('button', { name: 'Review chat: shell_exec' }));
  expect(screen.getByRole('alertdialog')).toBeTruthy();
});

test('cancelled or already resolved approvals disappear without enabling a late allow', async () => {
  render(<PermissionApprovalsProvider><OpenSession id="chat" /></PermissionApprovalsProvider>);
  await act(async () => snapshot({ pending: [row()] }));
  expect(screen.getByRole('alertdialog')).toBeTruthy();
  await act(async () => snapshot({ pending: [] }));
  expect(screen.queryByRole('alertdialog')).toBeNull(); expect(decidePermission).not.toHaveBeenCalled();
});

test('settings expose only the two supported modes and require review before saving', async () => {
  render(<PermissionSettings />);
  const mode = await screen.findByLabelText('Permission mode');
  expect([...mode.querySelectorAll('option')].map(option => option.textContent)).toEqual(['Rule-based only', 'Rule-based + decision model']);
  const save = screen.getByRole('button', { name: 'Save reviewed settings' }) as HTMLButtonElement;
  expect(save.disabled).toBe(true);
  fireEvent.click(screen.getByRole('checkbox'));
  expect(save.disabled).toBe(false);
  fireEvent.change(screen.getByLabelText('malicious threshold'), { target: { value: '0.12' } });
  expect(save.disabled).toBe(true);
  fireEvent.click(screen.getByRole('checkbox')); fireEvent.click(save);
  await waitFor(() => expect(savePermissionSettings).toHaveBeenCalledTimes(1));
  expect(vi.mocked(savePermissionSettings).mock.calls[0][0].thresholds.malicious).toBe(0.12);
});

test('assistant drafts fill the editor for review and cannot apply themselves', async () => {
  vi.mocked(startPermissionAssistant).mockResolvedValue({ id: 'assistant' });
  const pack = { ...defaultSettings().packs[1], id: 'assistant-draft', name: 'Proposed pack' };
  vi.mocked(getPermissionAssistantDraft).mockResolvedValue({ pack, reviewRequired: true });
  render(<PermissionSettings />);
  fireEvent.click(await screen.findByRole('button', { name: 'Permission assistant' }));
  fireEvent.click(await screen.findByRole('button', { name: 'Import final pack for review' }));
  await waitFor(() => expect((screen.getByLabelText('Permission pack JSON') as HTMLTextAreaElement).value).toContain('Proposed pack'));
  expect(savePermissionSettings).not.toHaveBeenCalled();
  expect((screen.getByRole('button', { name: 'Save reviewed settings' }) as HTMLButtonElement).disabled).toBe(true);
  expect(screen.getByText(/The model may have added unwanted permissions/)).toBeTruthy();
  fireEvent.click(screen.getByRole('checkbox'));
  fireEvent.click(screen.getByRole('button', { name: 'Save reviewed settings' }));
  await waitFor(() => expect(savePermissionSettings).toHaveBeenCalledTimes(1));
  expect(vi.mocked(savePermissionSettings).mock.calls[0][0].activePackId).toBe('assistant-draft');
});

test('a failed allow can be tried again: the dialog keeps Allow once enabled and says why', async () => {
  vi.mocked(decidePermission).mockRejectedValueOnce(new Error('503 Service Unavailable')).mockResolvedValueOnce({ ok: true });
  render(<PermissionApprovalsProvider><OpenSession id="chat" /></PermissionApprovalsProvider>);
  await act(async () => snapshot({ pending: [row()] }));
  fireEvent.click(screen.getByRole('button', { name: 'Allow once' }));
  expect((await screen.findByRole('alert')).textContent).toBe('503 Service Unavailable');
  const allow = screen.getByRole('button', { name: 'Allow once' }) as HTMLButtonElement;
  await waitFor(() => expect(allow.disabled).toBe(false));
  fireEvent.click(allow);
  await waitFor(() => expect(screen.queryByRole('alertdialog')).toBeNull());
  expect(decidePermission).toHaveBeenCalledTimes(2);
});

test('a new permission assistant opens as its own conversation', async () => {
  vi.mocked(startPermissionAssistant).mockResolvedValueOnce({ id: 'assistant-1' }).mockResolvedValueOnce({ id: 'assistant-2' });
  render(<PermissionSettings />);
  fireEvent.click(await screen.findByRole('button', { name: 'Permission assistant' }));
  fireEvent.click(await screen.findByRole('button', { name: 'New permission assistant' }));
  await waitFor(() => expect(assistantMounts).toEqual(['assistant-1', 'assistant-2']));
});
