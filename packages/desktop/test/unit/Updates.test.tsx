/**
 * @vitest-environment jsdom
 *
 * The update notice and panel: new upstream commits, the update that brings
 * them in, and why one failed.
 */
import { cleanup, fireEvent, render, screen, waitFor } from '@testing-library/react';
import React from 'react';
import { afterEach, describe, expect, it, vi } from 'vitest';

const api = vi.hoisted(() => ({
  getUpdateStatus: vi.fn(),
  checkForUpdates: vi.fn(),
  saveUpdateSettings: vi.fn(),
  startUpdate: vi.fn(),
}));

vi.mock('../../src/lib/api', async (importOriginal) => ({
  ...(await importOriginal<typeof import('../../src/lib/api')>()),
  ...api,
}));

import UpdateNotice, { updateNotice } from '../../src/components/UpdateNotice';
import UpdatesPanel from '../../src/components/UpdatesPanel';
import type { UpdateStatus } from '../../src/lib/api';

afterEach(() => {
  cleanup();
  vi.clearAllMocks();
  vi.restoreAllMocks();
});

const config = { watch: true, autoUpdate: false, checkMinutes: 30, repository: 'https://github.com/Syndatis/agent', branch: 'main' };
const commit = (sha: string, subject: string) => ({ sha, subject, author: 'A. Dev', date: '2026-12-09T10:00:00Z' });
const status = (over: Partial<UpdateStatus> = {}): UpdateStatus => ({
  enabled: true, config, running: 'a'.repeat(40), checkout: 'a'.repeat(40), upstream: 'c'.repeat(40), remote: 'origin', checkoutBranch: 'main',
  behind: 0, commits: [], diverged: false, dirty: false, waitingFor: 0, checkedAt: '2026-12-09T11:00:00Z', ...over,
});

describe('updateNotice', () => {
  it('says nothing while the server runs the newest commit, and names new commits, a held update, a run and a failure', () => {
    expect(updateNotice(status())).toBeNull();
    expect(updateNotice(status({ behind: 2 }))).toEqual({ label: '2 new commits upstream', tone: 'available' });
    expect(updateNotice(status({ behind: 1, waitingFor: 3 }))?.label).toBe('1 new commit upstream; the update waits for running sessions');
    const run = { trigger: 'auto' as const, from: 'a'.repeat(40), to: 'c'.repeat(40), startedAt: '2026-12-09T11:00:00Z' };
    expect(updateNotice(status({ behind: 1, update: { ...run, state: 'updating', step: 'Building' } }))).toEqual({ label: 'Updating the server: Building', tone: 'busy' });
    expect(updateNotice(status({ behind: 1, update: { ...run, state: 'failed', step: 'Building' } }))?.tone).toBe('failed');
    // A failure for an older commit does not hide that a newer one has come.
    expect(updateNotice(status({ behind: 1, upstream: 'd'.repeat(40), update: { ...run, state: 'failed', step: 'Building' } }))?.tone).toBe('available');
  });
});

describe('UpdateNotice', () => {
  it('opens the panel from the count of new commits', async () => {
    api.getUpdateStatus.mockResolvedValue(status({ behind: 3 }));
    const onOpen = vi.fn();
    render(<UpdateNotice onOpen={onOpen} />);
    fireEvent.click(await screen.findByRole('button', { name: '3 new commits upstream' }));
    expect(onOpen).toHaveBeenCalled();
  });
});

describe('UpdatesPanel', () => {
  it('lists the new commits, starts an update once confirmed, and saves the settings', async () => {
    api.getUpdateStatus.mockResolvedValue(status({ behind: 2, commits: [commit('c'.repeat(40), 'feat: newer'), commit('b'.repeat(40), 'fix: older')] }));
    const updating = status({ behind: 2, update: { trigger: 'manual', state: 'updating', step: 'Fetching', from: 'a'.repeat(40), to: 'c'.repeat(40), startedAt: '2026-12-09T11:01:00Z' } });
    // The server reports the run from then on, to the panel's own polling too.
    api.startUpdate.mockImplementation(async () => { api.getUpdateStatus.mockResolvedValue(updating); return updating; });
    api.saveUpdateSettings.mockImplementation(async (patch) => status({ config: { ...config, ...patch } }));
    vi.spyOn(window, 'confirm').mockReturnValue(true);
    render(<UpdatesPanel onClose={vi.fn()} />);

    await screen.findByText('feat: newer');
    expect(screen.getByText('fix: older')).toBeTruthy();
    fireEvent.click(screen.getByRole('button', { name: 'Update and restart' }));
    await screen.findByText(/Update started/);
    expect(api.startUpdate).toHaveBeenCalledTimes(1);
    expect(screen.getByRole('region', { name: 'Last update' }).textContent).toContain('Updating: Fetching');

    fireEvent.click(screen.getByLabelText(/Update, rebuild and restart by itself/));
    fireEvent.change(screen.getByLabelText('Check every (min)'), { target: { value: '15' } });
    fireEvent.click(screen.getByRole('button', { name: 'Save settings' }));
    await screen.findByText('Settings saved.');
    expect(api.saveUpdateSettings).toHaveBeenCalledWith({ ...config, autoUpdate: true, checkMinutes: 15 });
  });

  it('offers no update for a checkout that cannot be fast-forwarded, and shows why the last one failed', async () => {
    api.getUpdateStatus.mockResolvedValue(status({
      behind: 1, diverged: true, commits: [commit('c'.repeat(40), 'feat: newer')],
      update: { trigger: 'auto', state: 'failed', step: 'Building', from: 'a'.repeat(40), to: 'c'.repeat(40), startedAt: '2026-12-09T11:01:00Z', error: 'pnpm build failed (exit 2).', output: 'TS2305: no exported member' },
    }));
    render(<UpdatesPanel onClose={vi.fn()} />);
    await screen.findByText(/cannot be fast-forwarded/);
    expect((screen.getByRole('button', { name: 'Update and restart' }) as HTMLButtonElement).disabled).toBe(true);
    expect(screen.getByText('pnpm build failed (exit 2).')).toBeTruthy();
    expect(screen.getByText('TS2305: no exported member')).toBeTruthy();
    await waitFor(() => expect(api.getUpdateStatus).toHaveBeenCalled());
  });

  it('names the local packages an update keeps', async () => {
    api.getUpdateStatus.mockResolvedValue(status({ dirty: true, localPackages: ['packages/private'] }));
    render(<UpdatesPanel onClose={vi.fn()} />);
    expect(await screen.findByText('packages/private')).toBeTruthy();
    expect(screen.getByText('Local packages')).toBeTruthy();
  });
});
