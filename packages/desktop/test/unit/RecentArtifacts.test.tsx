/**
 * @vitest-environment jsdom
 *
 * The artifacts list of the project window and the dashboard: most recently
 * updated first, each a link that opens in a new tab, naming its scope.
 */
import { cleanup, fireEvent, render, screen, waitFor } from '@testing-library/react';
import React from 'react';
import { afterEach, beforeEach, describe, expect, test, vi } from 'vitest';

const api = vi.hoisted(() => ({
  listArtifacts: vi.fn(),
  deleteArtifact: vi.fn(async () => undefined),
  artifactUrl: vi.fn(async (href: string) => `http://srv${href}`),
}));
vi.mock('../../src/lib/api', async (importOriginal) => ({ ...(await importOriginal<typeof import('../../src/lib/api')>()), ...api }));

import RecentArtifacts from '../../src/components/RecentArtifacts';

const artifact = (id: string, extra: Record<string, unknown> = {}) => ({
  id, name: id, scope: 'task', projectId: 'p1', taskId: 'p1:combat', createdAt: '', updatedAt: '',
  fileCount: 3, size: 2048, modified: new Date(Date.now() - 5 * 60_000).toISOString(), path: `/a/${id}/files`,
  href: `/api/artifacts/${id}/tok/`, url: '', ...extra,
});

beforeEach(() => {
  api.listArtifacts.mockResolvedValue({
    artifacts: [
      artifact('Dashboard', { description: 'Runs per commit' }),
      artifact('Shared', { scope: 'global', projectId: undefined, taskId: undefined, fileCount: 1 }),
    ],
    truncated: true,
    total: 5,
  });
});

afterEach(() => {
  cleanup();
  vi.clearAllMocks();
});

describe('RecentArtifacts', () => {
  test('lists artifacts as links on this server, naming scope and project', async () => {
    render(<RecentArtifacts projectName={(id) => (id === 'p1' ? 'Engine' : id)} limit={2} />);
    const link = await screen.findByRole('link', { name: 'Dashboard' });
    expect(api.listArtifacts).toHaveBeenCalledWith({ projectId: undefined, limit: 2 });
    expect(link.getAttribute('href')).toBe('http://srv/api/artifacts/Dashboard/tok/');
    expect(link.getAttribute('target')).toBe('_blank');
    expect(screen.getByText('Engine · task combat')).toBeTruthy();
    expect(screen.getByText('global')).toBeTruthy();
    expect(screen.getByText(/3 files, 2.0 KB/)).toBeTruthy();
    expect(screen.getByText(/1 file, /)).toBeTruthy();
    expect(screen.getByText(/Runs per commit/)).toBeTruthy();
    expect(screen.getByText('The 2 most recently updated of 5.')).toBeTruthy();
  });

  test('deletes an artifact after asking, and says when there is nothing', async () => {
    const confirm = vi.spyOn(window, 'confirm').mockReturnValue(true);
    render(<RecentArtifacts />);
    fireEvent.click(await screen.findByRole('button', { name: 'Delete Dashboard' }));
    await waitFor(() => expect(api.deleteArtifact).toHaveBeenCalledWith('Dashboard'));
    expect(confirm).toHaveBeenCalled();
    expect(api.listArtifacts).toHaveBeenCalledTimes(2);
    confirm.mockRestore();

    cleanup();
    api.listArtifacts.mockResolvedValue({ artifacts: [] });
    render(<RecentArtifacts />);
    expect(await screen.findByText(/No artifacts yet/)).toBeTruthy();
  });
});
