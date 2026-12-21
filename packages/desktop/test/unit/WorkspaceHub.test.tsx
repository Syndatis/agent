/** @vitest-environment jsdom */
import { cleanup, fireEvent, render, screen, waitFor, within } from '@testing-library/react';
import React from 'react';
import { afterEach, beforeEach, expect, test, vi } from 'vitest';

import WorkspaceHub from '../../src/components/WorkspaceHub';
import * as api from '../../src/lib/api';

vi.mock('../../src/lib/api', () => ({
  getWorkspaceOverview: vi.fn(), getProjectOverview: vi.fn(), getConnections: vi.fn().mockResolvedValue([]),
  getDefaultConnectionId: vi.fn().mockResolvedValue(null),
  getExecutorModels: vi.fn().mockResolvedValue({ models: [{ id: 'test-model', name: 'Test model', efforts: ['low', 'high'] }], efforts: ['low', 'high'] }),
  createAgentSession: vi.fn().mockResolvedValue('created'), sendSessionMessage: vi.fn().mockResolvedValue(undefined),
  updateWorkStatus: vi.fn().mockResolvedValue(undefined), createProject: vi.fn(), createTask: vi.fn(),
  setProjectArchived: vi.fn().mockResolvedValue({}), setTaskArchived: vi.fn().mockResolvedValue({}),
}));
const now = '2026-09-27T10:00:00Z';
const project = { id: 'demo', name: 'Demo project', archived: false, builtin: false, createdAt: now, updatedAt: now, status: 'active' as const,
  tasks: [{ id: 'demo:default', projectId: 'demo', name: 'Default', archived: false, builtin: true, createdAt: now, updatedAt: now, status: 'blocked' as const, statusNote: 'Review needed' }] };
const overview = { generatedAt: now, projects: [project], historyLimits: { chats: 2000, workflows: 200 }, historyMayBeTruncated: false,
  sessions: [{ id: 'session-1', kind: 'codex' as const, title: 'Fix the parser', status: 'completed', updatedAt: now, projectId: 'demo', taskId: 'demo:default', summary: 'Added UTF-8 handling and verified tests.' }] };
beforeEach(() => {
  vi.clearAllMocks();
  vi.mocked(api.getProjectOverview).mockResolvedValue(structuredClone(overview));
  HTMLDialogElement.prototype.showModal = function () { this.setAttribute('open', ''); };
});
afterEach(cleanup);

test('All projects asks for the whole workspace; a project asks for itself alone', async () => {
  vi.mocked(api.getWorkspaceOverview).mockResolvedValue(structuredClone(overview));
  render(<WorkspaceHub onOpenSession={() => {}} />);
  expect(await screen.findByRole('button', { name: /Fix the parser/ })).toBeTruthy();
  expect(api.getWorkspaceOverview).toHaveBeenCalled();
  expect(api.getProjectOverview).not.toHaveBeenCalled();
  cleanup();
  render(<WorkspaceHub onOpenSession={() => {}} projectId="demo" />);
  expect(await screen.findByRole('button', { name: /Fix the parser/ })).toBeTruthy();
  expect(api.getProjectOverview).toHaveBeenCalledWith('demo');
});

test('moving to another project shows it loading, and an answer for the old one is not shown as the new one', async () => {
  const other = { ...project, id: 'other', name: 'Other project', tasks: [{ ...project.tasks[0], id: 'other:default', projectId: 'other' }] };
  const both = [project, other];
  let answerDemo: (value: typeof overview) => void = () => {};
  vi.mocked(api.getProjectOverview).mockImplementation((id: string) => id === 'demo'
    ? new Promise((resolve) => { answerDemo = resolve as typeof answerDemo; })
    : Promise.resolve({ ...overview, projects: both, sessions: [{ ...overview.sessions[0], id: 'session-2', title: 'Tune the cache', projectId: 'other', taskId: 'other:default' }] }));
  const { rerender } = render(<WorkspaceHub onOpenSession={() => {}} projectId="demo" />);
  expect(screen.getByRole('status').textContent).toContain('Loading');
  expect(screen.getByRole('main').getAttribute('aria-busy')).toBe('true');
  rerender(<WorkspaceHub onOpenSession={() => {}} projectId="other" />);
  answerDemo({ ...overview, projects: both });
  expect(await screen.findByRole('button', { name: /Tune the cache/ })).toBeTruthy();
  expect(screen.queryByRole('button', { name: /Fix the parser/ })).toBeNull();
  expect(screen.queryByRole('status')).toBeNull();
  expect(screen.getByRole('main').getAttribute('aria-busy')).toBe('false');
  expect(api.getProjectOverview).toHaveBeenLastCalledWith('other');
});

test('shows session outcomes and independent task status; opens the original session', async () => {
  const open = vi.fn(); render(<WorkspaceHub onOpenSession={open} projectId="demo" />);
  expect(await screen.findByText('Review needed')).toBeTruthy();
  fireEvent.click(screen.getByRole('button', { name: /Fix the parser/ }));
  expect(open).toHaveBeenCalledWith('session-1');
  expect(screen.getByText('Blocked')).toBeTruthy();
});

test('opens the requested project dashboard, including archived projects', async () => {
  vi.mocked(api.getProjectOverview).mockResolvedValue({ ...overview, projects: [{ ...project, archived: true }] });
  render(<WorkspaceHub onOpenSession={() => {}} projectId="demo" />);
  expect(await screen.findByRole('heading', { name: 'Demo project archived' })).toBeTruthy();
  expect(screen.getByRole('heading', { name: 'Project status' })).toBeTruthy();
  expect(await screen.findByRole('button', { name: /Fix the parser/ })).toBeTruthy();
  expect((screen.getByRole('checkbox', { name: 'Include archived' }) as HTMLInputElement).checked).toBe(true);
});

test('a project is archived and restored from its status panel; the sidebar is told to reload', async () => {
  const changed = vi.fn();
  render(<WorkspaceHub onOpenSession={() => {}} projectId="demo" onScopesChanged={changed} />);
  fireEvent.click(await screen.findByRole('button', { name: 'Archive project' }));
  await waitFor(() => expect(api.setProjectArchived).toHaveBeenCalledWith('demo', true));
  await waitFor(() => expect(changed).toHaveBeenCalledOnce());
  expect(api.getProjectOverview).toHaveBeenCalledTimes(2);

  cleanup();
  vi.mocked(api.getProjectOverview).mockResolvedValue({ ...overview, projects: [{ ...project, archived: true }] });
  render(<WorkspaceHub onOpenSession={() => {}} projectId="demo" />);
  fireEvent.click(await screen.findByRole('button', { name: 'Unarchive project' }));
  await waitFor(() => expect(api.setProjectArchived).toHaveBeenCalledWith('demo', false));
  expect(screen.getByText('archived')).toBeTruthy();
});

test('a task is archived from its card; the built-in Default task and General project offer no archive', async () => {
  const extra = { ...project.tasks[0], id: 'demo:parser', name: 'Parser', builtin: false, statusNote: 'Parsing' };
  vi.mocked(api.getProjectOverview).mockResolvedValue({ ...overview, projects: [{ ...project, tasks: [...project.tasks, extra] }] });
  render(<WorkspaceHub onOpenSession={() => {}} projectId="demo" />);
  await screen.findByText('Parsing');
  // One task button: the Default task has none.
  const buttons = screen.getAllByRole('button', { name: 'Archive' });
  expect(buttons).toHaveLength(1);
  fireEvent.click(buttons[0]);
  await waitFor(() => expect(api.setTaskArchived).toHaveBeenCalledWith('demo:parser', true));

  cleanup();
  vi.mocked(api.getProjectOverview).mockResolvedValue({ ...overview, projects: [{ ...project, id: 'general', name: 'General', builtin: true }] });
  render(<WorkspaceHub onOpenSession={() => {}} projectId="general" />);
  await screen.findByRole('heading', { name: 'Project status' });
  expect(screen.queryByRole('button', { name: 'Archive project' })).toBeNull();
});

test('a refused archive says why', async () => {
  vi.mocked(api.setProjectArchived).mockRejectedValueOnce(new Error('The project cannot be archived.'));
  render(<WorkspaceHub onOpenSession={() => {}} projectId="demo" />);
  fireEvent.click(await screen.findByRole('button', { name: 'Archive project' }));
  expect(await screen.findByText('The project cannot be archived.')).toBeTruthy();
});

test('launches with the selected task, provider, directory and read-only default', async () => {
  const open = vi.fn(); render(<WorkspaceHub onOpenSession={open} projectId="demo" />);
  fireEvent.click(await screen.findByRole('button', { name: 'New task' }));
  fireEvent.change(screen.getByLabelText('Executor'), { target: { value: 'codex' } });
  await screen.findByRole('option', { name: 'Test model' });
  fireEvent.change(screen.getByLabelText('Model'), { target: { value: 'test-model' } });
  fireEvent.change(screen.getByLabelText('Effort'), { target: { value: 'high' } });
  fireEvent.change(screen.getByLabelText('Working directory on server'), { target: { value: '/tmp/checkout' } });
  fireEvent.change(screen.getByLabelText('Assignment'), { target: { value: 'Review the parser' } });
  fireEvent.click(screen.getByRole('button', { name: 'Launch task' }));
  await waitFor(() => expect(open).toHaveBeenCalledWith('created'));
  expect(api.createAgentSession).toHaveBeenCalledWith(expect.objectContaining({ type: 'coding', provider: 'codex', projectId: 'demo', taskId: 'demo:default', access: 'read-only', model: 'test-model', effort: 'high', projectDirectory: '/tmp/checkout' }));
  expect(api.sendSessionMessage).toHaveBeenCalledWith('created', 'Review the parser');
});

test('launches Antigravity and Mistral Agents like the other agents, with a caption on each', async () => {
  render(<WorkspaceHub onOpenSession={() => {}} projectId="demo" />);
  fireEvent.click(await screen.findByRole('button', { name: 'New task' }));
  fireEvent.change(screen.getByLabelText('Executor'), { target: { value: 'antigravity' } });
  await screen.findByText(/Google's own Antigravity terms/);
  fireEvent.change(screen.getByLabelText('Executor'), { target: { value: 'mistral-agents' } });
  await screen.findByText(/Mistral's own terms/);
  fireEvent.change(screen.getByLabelText('Working directory on server'), { target: { value: '/work/x' } });
  fireEvent.change(screen.getByLabelText('Assignment'), { target: { value: 'Read the parser' } });
  fireEvent.click(screen.getByRole('button', { name: 'Launch task' }));
  await waitFor(() => expect(api.createAgentSession).toHaveBeenCalledWith(expect.objectContaining({ type: 'coding', provider: 'mistral-agents', access: 'read-only' })));
});

test('the task launcher offers text connections only: a CLI one would start a CLI chat with the Syndatis tools ignored', async () => {
  vi.mocked(api.getConnections).mockResolvedValue([{ id: 'text', name: 'Text', provider: 'openai' }, { id: 'cc', name: 'My Claude', provider: 'claude-code' }] as never);
  render(<WorkspaceHub onOpenSession={() => {}} projectId="demo" />);
  fireEvent.click(await screen.findByRole('button', { name: 'New task' }));
  await screen.findByRole('option', { name: 'Text · openai' });
  expect([...(screen.getByLabelText('Connection') as HTMLSelectElement).options].map((o) => o.value)).toEqual(['', 'text']);
  // Under the CLI executor there is then no connection to pick: a one-off session, as before.
  fireEvent.change(screen.getByLabelText('Executor'), { target: { value: 'claude-code' } });
  expect(screen.queryByLabelText('Connection')).toBeNull();
});

test('saves a project status and next step through the API', async () => {
  render(<WorkspaceHub onOpenSession={() => {}} projectId="demo" />);
  fireEvent.click(await screen.findByRole('button', { name: 'Update status' }));
  fireEvent.change(screen.getByLabelText('Status'), { target: { value: 'blocked' } });
  fireEvent.change(screen.getByLabelText('Status note'), { target: { value: 'Tests need attention' } });
  fireEvent.change(screen.getByLabelText('Next step'), { target: { value: 'Fix CI' } });
  fireEvent.click(screen.getByRole('button', { name: 'Save status' }));
  await waitFor(() => expect(api.updateWorkStatus).toHaveBeenCalledWith('projects', 'demo', { status: 'blocked', statusNote: 'Tests need attention', nextStep: 'Fix CI' }));
});

test('per-task and header buttons open a new chat scoped to the right project/task', async () => {
  const onNewChat = vi.fn();
  render(<WorkspaceHub onOpenSession={() => {}} projectId="demo" onNewChat={onNewChat} />);
  fireEvent.click(await screen.findByRole('button', { name: 'Chat' }));
  expect(onNewChat).toHaveBeenCalledWith({ projectId: 'demo', taskId: 'demo:default' });
  onNewChat.mockClear();
  fireEvent.click(screen.getByRole('button', { name: 'New chat' }));
  expect(onNewChat).toHaveBeenCalledWith({ projectId: 'demo', taskId: 'demo:default' });
});

const chatConnections = [
  { id: 'text', name: 'Text', provider: 'openai' },
  { id: 'cc', name: 'My Claude', provider: 'claude-code' },
  { id: 'spent', name: 'Out of credit', provider: 'openai', active: false },
  { id: 'voice', name: 'Voice', provider: 'openai-tts' },
];

test('the ">" beside New chat offers the connections a chat can start on, and a pick starts the chat on it', async () => {
  vi.mocked(api.getConnections).mockResolvedValue(chatConnections as never);
  vi.mocked(api.getDefaultConnectionId).mockResolvedValue('text');
  const onNewChat = vi.fn();
  render(<WorkspaceHub onOpenSession={() => {}} projectId="demo" onNewChat={onNewChat} />);
  fireEvent.click(await screen.findByRole('button', { name: 'New chat on another connection' }));
  // A deactivated connection starts nothing and a speech one cannot chat.
  expect(await screen.findByRole('button', { name: 'My Claude (Claude Code)' })).toBeTruthy();
  expect(screen.getByRole('button', { name: 'Text (openai, default)' })).toBeTruthy();
  expect(screen.queryByRole('button', { name: /Out of credit/ })).toBeNull();
  expect(screen.queryByRole('button', { name: /Voice/ })).toBeNull();
  // The plain button is untouched: no connection, so the default is used.
  expect(onNewChat).not.toHaveBeenCalled();

  fireEvent.click(screen.getByRole('button', { name: 'My Claude (Claude Code)' }));
  expect(onNewChat).toHaveBeenCalledWith({ projectId: 'demo', taskId: 'demo:default' }, expect.objectContaining({ id: 'cc', provider: 'claude-code' }));
  expect(screen.queryByRole('button', { name: 'My Claude (Claude Code)' })).toBeNull();
});

test('the connection menu closes on Escape and on a press outside it', async () => {
  vi.mocked(api.getConnections).mockResolvedValue(chatConnections as never);
  render(<WorkspaceHub onOpenSession={() => {}} projectId="demo" onNewChat={() => {}} />);
  const more = await screen.findByRole('button', { name: 'New chat on another connection' });
  fireEvent.click(more);
  await screen.findByRole('button', { name: 'My Claude (Claude Code)' });
  fireEvent.keyDown(screen.getByRole('button', { name: 'My Claude (Claude Code)' }), { key: 'Escape' });
  expect(screen.queryByRole('button', { name: 'My Claude (Claude Code)' })).toBeNull();
  expect(document.activeElement).toBe(more);

  fireEvent.click(more);
  await screen.findByRole('button', { name: 'My Claude (Claude Code)' });
  fireEvent.mouseDown(document.body);
  expect(screen.queryByRole('button', { name: 'My Claude (Claude Code)' })).toBeNull();
});

test('the connection menu says so when the connections cannot be loaded or none can start a chat', async () => {
  vi.mocked(api.getConnections).mockRejectedValueOnce(new Error('The server is restarting.'));
  render(<WorkspaceHub onOpenSession={() => {}} projectId="demo" onNewChat={() => {}} />);
  fireEvent.click(await screen.findByRole('button', { name: 'New chat on another connection' }));
  const menu = await screen.findByRole('list', { name: 'Connections for the new chat' });
  expect((await within(menu).findByRole('alert')).textContent).toBe('The server is restarting.');

  cleanup();
  vi.mocked(api.getConnections).mockResolvedValue([{ id: 'spent', name: 'Out of credit', provider: 'openai', active: false }] as never);
  render(<WorkspaceHub onOpenSession={() => {}} projectId="demo" onNewChat={() => {}} />);
  fireEvent.click(await screen.findByRole('button', { name: 'New chat on another connection' }));
  expect(await screen.findByText('No active connections')).toBeTruthy();
});
