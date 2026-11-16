/**
 * @vitest-environment jsdom
 *
 * The disk-space alert and its panel. On 2026-11-09 a full root disk reached
 * the user only as "An internal server error occurred."
 */
import { cleanup, fireEvent, render, screen, waitFor } from '@testing-library/react';
import React from 'react';
import { afterEach, describe, expect, it, vi } from 'vitest';

const api = vi.hoisted(() => ({
  getDiskStatus: vi.fn(),
  saveDiskSettings: vi.fn(),
  startDiskCleanup: vi.fn(),
  getConnections: vi.fn(),
}));

vi.mock('../../src/lib/api', async (importOriginal) => ({
  ...(await importOriginal<typeof import('../../src/lib/api')>()),
  ...api,
}));

import DiskSpaceAlert from '../../src/components/DiskSpaceAlert';
import DiskSpacePanel from '../../src/components/DiskSpacePanel';

afterEach(() => {
  cleanup();
  vi.clearAllMocks();
});

const config = {
  enabled: true, thresholdPercent: 5, checkMinutes: 5, paths: [], workingDirectories: true,
  kinds: ['build-trees', 'scratch-logs', 'work-artifacts'], minAgeMinutes: 60, cooldownMinutes: 60,
};
const disk = (freePercent: number, low: boolean) => ({
  device: '64769', mount: '/', paths: ['/home/u/.synagent'], totalBytes: 1000e9, freeBytes: freePercent * 10e9, freePercent, low,
});
const status = (over: Record<string, unknown> = {}) => ({ enabled: true, config, disks: [disk(30, false)], cleanups: [], ...over });

describe('DiskSpaceAlert', () => {
  it('shows nothing while every disk has room', async () => {
    api.getDiskStatus.mockResolvedValue(status());
    const { container } = render(<DiskSpaceAlert onOpen={vi.fn()} />);
    await waitFor(() => expect(api.getDiskStatus).toHaveBeenCalled());
    expect(container.textContent).toBe('');
  });

  it('names a low disk and opens the panel', async () => {
    api.getDiskStatus.mockResolvedValue(status({
      disks: [disk(3.6, true)],
      cleanups: [{ device: '64769', mount: '/', trigger: 'auto', startedAt: '2026-11-09T18:00:00Z', sessionId: 'wf_1', status: 'running' }],
    }));
    const onOpen = vi.fn();
    render(<DiskSpaceAlert onOpen={onOpen} />);
    const button = await screen.findByRole('button', { name: 'Disk space low: / has 3.6% free; cleaning up' });
    expect(button.textContent).toContain('3%');
    fireEvent.click(button);
    expect(onOpen).toHaveBeenCalled();
  });
});

describe('DiskSpacePanel', () => {
  it('saves the settings as the server takes them, and starts a cleanup by hand', async () => {
    api.getDiskStatus.mockResolvedValue(status());
    api.getConnections.mockResolvedValue([{ id: 'mistral', name: 'Mistral', provider: 'mistral' }, { id: 'cc', name: 'My Claude', provider: 'claude-code' }]);
    api.saveDiskSettings.mockImplementation(async (patch) => status({ config: { ...config, ...patch, connectionId: undefined } }));
    api.startDiskCleanup.mockResolvedValue({ device: '64769', mount: '/', trigger: 'manual', startedAt: '2026-11-09T18:00:00Z', sessionId: 'wf_2' });
    const onOpenSession = vi.fn();
    render(<DiskSpacePanel onClose={vi.fn()} onOpenSession={onOpenSession} />);

    await screen.findByText(/300.0 GB free of 1000.0 GB/);
    // A cleanup is a workflow: a CLI connection cannot run one, so it is not offered.
    const models = [...(screen.getByLabelText('Cleanup model') as HTMLSelectElement).options].map((o) => o.value);
    expect(models).toContain('mistral'); expect(models).not.toContain('cc');
    fireEvent.change(screen.getByLabelText('Low below (% free)'), { target: { value: '8' } });
    fireEvent.change(screen.getByLabelText(/Other storage paths/), { target: { value: '/data/models\n\n /scratch ' } });
    fireEvent.click(screen.getByLabelText('Agent artifacts in working directories'));
    fireEvent.click(screen.getByRole('button', { name: 'Save settings' }));
    await screen.findByText('Settings saved.');
    expect(api.saveDiskSettings).toHaveBeenCalledWith(expect.objectContaining({
      thresholdPercent: 8,
      paths: ['/data/models', '/scratch'],
      kinds: ['build-trees', 'scratch-logs'],
      connectionId: null,
    }));

    fireEvent.click(screen.getByRole('button', { name: 'Clean up now' }));
    await waitFor(() => expect(onOpenSession).toHaveBeenCalledWith('wf_2'));
  });
});
