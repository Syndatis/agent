/** @vitest-environment jsdom */
import { cleanup, fireEvent, render, screen, waitFor } from '@testing-library/react';
import React from 'react';
import { afterEach, beforeEach, expect, test, vi } from 'vitest';

import WorkspaceHub from '../../src/components/WorkspaceHub';
import * as api from '../../src/lib/api';

vi.mock('../../src/lib/api', () => ({
  getWorkspaceOverview: vi.fn(), getConnections: vi.fn().mockResolvedValue([]),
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
  vi.mocked(api.getWorkspaceOverview).mockResolvedValue(structuredClone(overview));
  HTMLDialogElement.prototype.showModal = function () { this.setAttribute('open', ''); };
});
afterEach(cleanup);

test('shows session outcomes and independent task status; opens the original session', async () => {
  const open = vi.fn(); render(<WorkspaceHub onOpenSession={open} projectId="demo" />);
  expect(await screen.findByText('Review needed')).toBeTruthy();
  fireEvent.click(screen.getByRole('button', { name: /Fix the parser/ }));
  expect(open).toHaveBeenCalledWith('session-1');
  expect(screen.getByText('Blocked')).toBeTruthy();
});

test('opens the requested project dashboard, including archived projects', async () => {
  vi.mocked(api.getWorkspaceOverview).mockResolvedValue({ ...overview, projects: [{ ...project, archived: true }] });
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
  expect(api.getWorkspaceOverview).toHaveBeenCalledTimes(2);

  cleanup();
  vi.mocked(api.getWorkspaceOverview).mockResolvedValue({ ...overview, projects: [{ ...project, archived: true }] });
  render(<WorkspaceHub onOpenSession={() => {}} projectId="demo" />);
  fireEvent.click(await screen.findByRole('button', { name: 'Unarchive project' }));
  await waitFor(() => expect(api.setProjectArchived).toHaveBeenCalledWith('demo', false));
  expect(screen.getByText('archived')).toBeTruthy();
});

test('a task is archived from its card; the built-in Default task and General project offer no archive', async () => {
  const extra = { ...project.tasks[0], id: 'demo:parser', name: 'Parser', builtin: false, statusNote: 'Parsing' };
  vi.mocked(api.getWorkspaceOverview).mockResolvedValue({ ...overview, projects: [{ ...project, tasks: [...project.tasks, extra] }] });
  render(<WorkspaceHub onOpenSession={() => {}} projectId="demo" />);
  await screen.findByText('Parsing');
  // One task button: the Default task has none.
  const buttons = screen.getAllByRole('button', { name: 'Archive' });
  expect(buttons).toHaveLength(1);
  fireEvent.click(buttons[0]);
  await waitFor(() => expect(api.setTaskArchived).toHaveBeenCalledWith('demo:parser', true));

  cleanup();
  vi.mocked(api.getWorkspaceOverview).mockResolvedValue({ ...overview, projects: [{ ...project, id: 'general', name: 'General', builtin: true }] });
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
