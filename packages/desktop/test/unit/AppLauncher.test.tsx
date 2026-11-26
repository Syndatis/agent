/**
 * @vitest-environment jsdom
 *
 * Every request to open the launcher opens a fresh one: "New chat" while the
 * launcher shows its Workflow tab comes back on Chat, although the mode App
 * asks for ('chat') did not change.
 */
import { act, cleanup, fireEvent, render, screen } from '@testing-library/react';
import React from 'react';
import { afterEach, expect, it, vi } from 'vitest';

vi.mock('../../src/lib/api', async (importOriginal) => ({
  ...(await importOriginal<typeof import('../../src/lib/api')>()),
  isTauriDesktop: () => true,
  hasStoredServerUrl: () => false,
  ensureLoggedIn: async () => true,
  getLastLoginError: () => null,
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
  default: ({ onNewChat, onOpenWorkflowRunner }: { onNewChat: () => void; onOpenWorkflowRunner: () => void }) => (
    <div>
      <button onClick={onNewChat}>New chat</button>
      <button onClick={onOpenWorkflowRunner}>Run a workflow</button>
    </div>
  ),
}));
vi.mock('../../src/components/AgentSessionLauncher', () => ({
  default: function Launcher({ initialMode }: { initialMode: string }) {
    const [mode, setMode] = React.useState(initialMode);
    return (
      <div>
        <span data-testid="launcher-mode">{mode}</span>
        <button onClick={() => setMode('workflow')}>Workflow tab</button>
      </div>
    );
  },
}));

import { App } from '../../src/App';

afterEach(cleanup);

it('"New chat" opens the launcher on Chat even when it already shows the Workflow tab', async () => {
  render(<App />);
  const newChat = await screen.findByRole('button', { name: 'New chat' });
  await act(async () => {
    fireEvent.click(newChat);
  });
  expect(screen.getByTestId('launcher-mode').textContent).toBe('chat');
  fireEvent.click(screen.getByRole('button', { name: 'Workflow tab' }));
  expect(screen.getByTestId('launcher-mode').textContent).toBe('workflow');

  fireEvent.click(screen.getByRole('button', { name: 'New chat' }));
  expect(screen.getByTestId('launcher-mode').textContent).toBe('chat');

  fireEvent.click(screen.getByRole('button', { name: 'Run a workflow' }));
  expect(screen.getByTestId('launcher-mode').textContent).toBe('workflow');
});
