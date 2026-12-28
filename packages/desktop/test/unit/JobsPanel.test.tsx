/** @vitest-environment jsdom */
import { cleanup, fireEvent, render, screen, waitFor } from '@testing-library/react';
import React from 'react';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';

const api = vi.hoisted(() => ({
  jobs: { list: vi.fn(), create: vi.fn(), update: vi.fn(), remove: vi.fn(), run: vi.fn() }, listProjects: vi.fn(), getRecentChatTrees: vi.fn(),
}));
vi.mock('../../src/lib/api', async (original) => ({ ...(await original<object>()), ...api }));

import JobsPanel from '../../src/components/JobsPanel';

const job = {
  id: 'job_1', name: 'CI watch', projectId: 'general', taskId: 'general:default', status: 'active', repeat: false, createdAt: '2026-12-20T10:00:00Z', nextAt: '2026-12-20T10:05:00Z', fireCount: 0,
  trigger: { kind: 'hook', minutes: 5, command: 'test -f done', cwd: '/w', when: 'success', timeoutSeconds: 60 }, action: { kind: 'message', sessionId: 's1', prompt: 'It finished.' },
  lastCheck: { at: '2026-12-20T10:00:00Z', exitCode: 1, met: false, output: '' }, runs: [],
};

beforeEach(() => {
  for (const mock of [...Object.values(api.jobs), api.listProjects, api.getRecentChatTrees]) mock.mockReset().mockResolvedValue(undefined);
  api.jobs.list.mockResolvedValue({ jobs: [job], running: true });
  api.listProjects.mockResolvedValue([{ id: 'general', name: 'General', tasks: [] }]);
  api.getRecentChatTrees.mockResolvedValue([{ sessionId: 's1', title: 'My chat' }]);
});
afterEach(cleanup);

describe('JobsPanel', () => {
  it('shows what a hook waits for and acts on it', async () => {
    const onOpen = vi.fn();
    render(<JobsPanel onClose={() => {}} onOpenSession={onOpen} />);
    expect((await screen.findByRole('article', { name: 'CI watch' })).textContent).toMatch(/Hook, checked every 5 min, fires once.*test -f done succeeds.*not met/);
    fireEvent.click(screen.getByRole('button', { name: 'Open session' }));
    expect(onOpen).toHaveBeenCalledWith('s1');
    fireEvent.click(screen.getByRole('button', { name: 'Pause' }));
    await waitFor(() => expect(api.jobs.update).toHaveBeenCalledWith('job_1', { status: 'paused' }));
  });

  it('creates a hook that writes to a chat, and a timer that starts one', async () => {
    render(<JobsPanel onClose={() => {}} />);
    fireEvent.click(await screen.findByRole('button', { name: 'New job' }));
    const type = (label: string | RegExp, value: string) => fireEvent.change(screen.getByLabelText(label), { target: { value } });
    type('Name', 'Nightly'); type('Prompt', 'Look at it');
    fireEvent.click(screen.getByRole('button', { name: 'Create job' }));
    await waitFor(() => expect(api.jobs.create).toHaveBeenLastCalledWith({ name: 'Nightly', trigger: { kind: 'every', minutes: 60 }, projectId: 'general', action: { kind: 'chat', prompt: 'Look at it' } }));

    fireEvent.click(await screen.findByRole('button', { name: 'New job' }));
    type('Name', 'Watch'); type('Prompt', 'Go'); type('Fires', 'hook'); type('Command to check', 'make check'); type('Fire when it', 'failure'); type('Then', 's1');
    fireEvent.click(screen.getByRole('button', { name: 'Create job' }));
    await waitFor(() => expect(api.jobs.create).toHaveBeenLastCalledWith({
      name: 'Watch', projectId: 'general', trigger: { kind: 'hook', minutes: 60, command: 'make check', when: 'failure' }, action: { kind: 'message', sessionId: 's1', prompt: 'Go' },
    }));
  });
});
