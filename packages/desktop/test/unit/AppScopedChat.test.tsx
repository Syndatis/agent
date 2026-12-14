/**
 * @vitest-environment jsdom
 *
 * A project's New chat creates a chat at once. The connection picked through
 * the ">" beside it is the one that chat runs on: a text connection gets the
 * usual native tools, a CLI connection runs its CLI with none of them named,
 * and a chat that could not be created opens the launcher on the same
 * connection rather than dropping the pick.
 */
import { cleanup, fireEvent, render, screen, waitFor } from '@testing-library/react';
import React from 'react';
import { afterEach, beforeEach, expect, it, vi } from 'vitest';

const now = '2026-12-11T10:00:00Z';
const task = (projectId: string) => ({ id: `${projectId}:default`, projectId, name: 'Default', archived: false, builtin: true, createdAt: now, updatedAt: now });
const projects = [
  { id: 'demo', name: 'Demo project', archived: false, builtin: false, createdAt: now, updatedAt: now, defaultDirectory: '/repos/demo', tasks: [task('demo')] },
  { id: 'plain', name: 'Plain project', archived: false, builtin: false, createdAt: now, updatedAt: now, tasks: [task('plain')] },
];
const connections = [
  { id: 'starred', name: 'Starred', provider: 'openai' },
  { id: 'local', name: 'Local', provider: 'openai-compatible' },
  { id: 'cc', name: 'My Claude', provider: 'claude-code', metadata: { directory: '/work/cc' } },
];

vi.mock('../../src/lib/api', async (importOriginal) => ({
  ...(await importOriginal<typeof import('../../src/lib/api')>()),
  isTauriDesktop: () => true,
  hasStoredServerUrl: () => false,
  ensureLoggedIn: async () => true,
  getLastLoginError: () => null,
  getWorkspaceOverview: vi.fn(async () => ({
    generatedAt: now, projects, historyLimits: { chats: 2000, workflows: 200 }, historyMayBeTruncated: false, sessions: [],
  })),
  listProjects: vi.fn(async () => projects),
  getConnections: vi.fn(async () => connections),
  getDefaultConnectionId: vi.fn(async () => 'starred'),
  getProjectRoot: vi.fn(async () => '/global/root'),
  createAgentSession: vi.fn(async () => 'created'),
}));
vi.mock('../../src/lib/surface', async (importOriginal) => ({
  ...(await importOriginal<typeof import('../../src/lib/surface')>()),
  resolveSurface: () => 'desktop',
  isTauriMobile: () => false,
}));
vi.mock('../../src/components/PermissionApprovals', () => ({
  PermissionApprovalsProvider: ({ children }: { children: React.ReactNode }) => <>{children}</>,
}));
vi.mock('../../src/mobile/MobileApp', () => ({ default: () => null }));
vi.mock('../../src/components/TaskDashboard', () => ({ default: () => <div>dashboard</div> }));
vi.mock('../../src/components/Sidebar', () => ({
  default: ({ onOpenOverview }: { onOpenOverview: (id?: string) => void }) => (
    <div>
      <button onClick={() => onOpenOverview('demo')}>Open project</button>
      <button onClick={() => onOpenOverview('plain')}>Open plain project</button>
    </div>
  ),
}));
vi.mock('../../src/components/AgentSessionLauncher', () => ({
  default: ({ initialConnectionId }: { initialConnectionId?: string }) => (
    <div data-testid="launcher-connection">{initialConnectionId ?? 'none'}</div>
  ),
}));
vi.mock('../../src/components/AgentSessionView', () => ({
  default: ({ sessionId }: { sessionId: string }) => <div data-testid="session">{sessionId}</div>,
}));

import { App } from '../../src/App';
import { createAgentSession } from '../../src/lib/api';

const created = () => vi.mocked(createAgentSession).mock.calls[0][0] as Record<string, unknown>;

beforeEach(() => {
  vi.mocked(createAgentSession).mockClear();
});
afterEach(cleanup);

/** Open a project's overview and pick a connection from the ">" menu. */
async function pick(project: string, connection: string) {
  fireEvent.click(await screen.findByRole('button', { name: project }));
  fireEvent.click(await screen.findByRole('button', { name: 'New chat on another connection' }));
  fireEvent.click(await screen.findByRole('button', { name: connection }));
}

it("creates the chat on a picked text connection, in the project's directory, with the native tools", async () => {
  render(<App />);
  await pick('Open project', 'Local (openai-compatible)');
  await waitFor(() => expect(createAgentSession).toHaveBeenCalledOnce());
  expect(created()).toMatchObject({
    type: 'chat', connectionId: 'local', projectDirectory: '/repos/demo', projectId: 'demo', taskId: 'demo:default',
    nativePlugins: ['knowledge-base', 'file-system', 'code-structure', 'subagents'], allowAllSubagents: true,
  });
  expect((await screen.findByTestId('session')).textContent).toBe('created');
});

it('runs a picked CLI connection as its CLI: no native tools named, its own directory ahead of the global root', async () => {
  render(<App />);
  await pick('Open plain project', 'My Claude (Claude Code)');
  await waitFor(() => expect(createAgentSession).toHaveBeenCalledOnce());
  expect(created()).toEqual({ type: 'chat', connectionId: 'cc', projectDirectory: '/work/cc', projectId: 'plain', taskId: 'plain:default' });
});

it('still uses the starred default when no connection was picked', async () => {
  render(<App />);
  fireEvent.click(await screen.findByRole('button', { name: 'Open project' }));
  fireEvent.click(await screen.findByRole('button', { name: 'New chat' }));
  await waitFor(() => expect(createAgentSession).toHaveBeenCalledOnce());
  expect(created()).toMatchObject({ connectionId: 'starred', projectDirectory: '/repos/demo', allowAllSubagents: true });
});

it('opens the launcher on the picked connection when the chat cannot be created', async () => {
  vi.mocked(createAgentSession).mockRejectedValueOnce(new Error('The server refused it.'));
  render(<App />);
  await pick('Open project', 'Local (openai-compatible)');
  expect((await screen.findByTestId('launcher-connection')).textContent).toBe('local');
});
