/**
 * @vitest-environment jsdom
 *
 * The deliverables list of the project window and the dashboard: newest first
 * across working directories, each a link that opens in a new tab, with its
 * project and directory named where that tells the rows apart.
 */
import { cleanup, fireEvent, render, screen, waitFor } from '@testing-library/react';
import React from 'react';
import { afterEach, beforeEach, describe, expect, test, vi } from 'vitest';

const api = vi.hoisted(() => ({
  listRecentDeliverables: vi.fn(),
  deliverableUrl: vi.fn(async (href: string) => `http://srv${href}`),
}));
vi.mock('../../src/lib/api', async (importOriginal) => ({ ...(await importOriginal<typeof import('../../src/lib/api')>()), ...api }));

import RecentDeliverables from '../../src/components/RecentDeliverables';

const entry = (path: string, directory: string, extra: Record<string, unknown> = {}) => ({
  path, isDir: false, size: 2048, modified: new Date(Date.now() - 5 * 60_000).toISOString(),
  href: `/api/deliverables/s1/tok/${path}`, url: '', directory, projectId: 'p1', sessionId: 's1', ...extra,
});

beforeEach(() => {
  api.listRecentDeliverables.mockResolvedValue({
    folders: [
      { directory: '/work/repo', projectId: 'p1', sessionId: 's1', count: 2, folderHref: '', folderUrl: '' },
      { directory: '/work/other', projectId: 'p2', sessionId: 's2', count: 1, folderHref: '', folderUrl: '' },
    ],
    entries: [
      entry('report', '/work/repo', { isDir: true }),
      entry('plan.pdf', '/work/other', { projectId: 'p2', sessionId: 's2', href: '/api/deliverables/s2/tok/plan.pdf' }),
    ],
    truncated: true,
    total: 7,
  });
});

afterEach(() => {
  cleanup();
  vi.clearAllMocks();
});

describe('RecentDeliverables', () => {
  test('lists entries as links on this server, naming project and directory', async () => {
    render(<RecentDeliverables projectName={(id) => (id === 'p2' ? 'Other' : 'Repo')} limit={2} />);
    const page = await screen.findByRole('link', { name: 'report/' });
    expect(api.listRecentDeliverables).toHaveBeenCalledWith({ projectId: undefined, limit: 2 });
    expect(page.getAttribute('href')).toBe('http://srv/api/deliverables/s1/tok/report');
    expect(page.getAttribute('target')).toBe('_blank');
    expect(screen.getByRole('link', { name: 'plan.pdf' }).getAttribute('href')).toBe('http://srv/api/deliverables/s2/tok/plan.pdf');
    expect(screen.getByText(/Other · other/)).toBeTruthy();
    expect(screen.getAllByText(/5 min ago/)).toHaveLength(2);
    expect(screen.getByText('The newest 2 of 7.')).toBeTruthy();
  });

  test('copies a link, and says when there is nothing yet', async () => {
    const writeText = vi.fn().mockResolvedValue(undefined);
    Object.defineProperty(navigator, 'clipboard', { value: { writeText }, configurable: true });
    render(<RecentDeliverables projectId="p1" />);
    await screen.findByRole('link', { name: 'report/' });
    expect(api.listRecentDeliverables).toHaveBeenCalledWith({ projectId: 'p1', limit: 20 });
    fireEvent.click(screen.getAllByRole('button', { name: 'Copy link' })[1]);
    await waitFor(() => expect(writeText).toHaveBeenCalledWith('http://srv/api/deliverables/s2/tok/plan.pdf'));
    expect(await screen.findByRole('button', { name: 'Copied' })).toBeTruthy();

    cleanup();
    api.listRecentDeliverables.mockResolvedValue({ folders: [], entries: [] });
    render(<RecentDeliverables projectId="p1" />);
    expect(await screen.findByText(/No deliverables yet/)).toBeTruthy();
  });

  test('a failed listing says why', async () => {
    api.listRecentDeliverables.mockRejectedValue(new Error('engine down'));
    render(<RecentDeliverables />);
    expect((await screen.findByRole('alert')).textContent).toBe('engine down');
  });
});
