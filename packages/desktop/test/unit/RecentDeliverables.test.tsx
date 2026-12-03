/**
 * @vitest-environment jsdom
 *
 * The deliverables list of the project window and the dashboard: newest first
 * across working directories, each a link that opens in a new tab, with its
 * project and directory named where that tells the rows apart; sorted and
 * filtered on request, the sort remembered.
 */
import { cleanup, fireEvent, render, screen, waitFor } from '@testing-library/react';
import React from 'react';
import { afterEach, beforeEach, describe, expect, test, vi } from 'vitest';

const api = vi.hoisted(() => ({
  listRecentDeliverables: vi.fn(),
  deliverableUrl: vi.fn(async (href: string) => `http://srv${href}`),
}));
vi.mock('../../src/lib/api', async (importOriginal) => ({ ...(await importOriginal<typeof import('../../src/lib/api')>()), ...api }));
const download = vi.hoisted(() => ({ saveFromLink: vi.fn(async () => {}) }));
vi.mock('../../src/lib/download', () => download);

import RecentDeliverables from '../../src/components/RecentDeliverables';

// One time for every row: two `Date.now()` calls a millisecond apart reorder the newest-first list.
let fiveMinutesAgo = '';
const entry = (path: string, directory: string, extra: Record<string, unknown> = {}) => ({
  path, isDir: false, size: 2048, modified: fiveMinutesAgo,
  href: `/api/deliverables/s1/tok/${path}`, url: '', directory, projectId: 'p1', sessionId: 's1', ...extra,
});

beforeEach(() => {
  fiveMinutesAgo = new Date(Date.now() - 5 * 60_000).toISOString();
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
  localStorage.clear();
});

const linkNames = () => screen.getAllByRole('link').map((a) => a.textContent);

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

  test('a file can be downloaded; a folder, served one file at a time, cannot', async () => {
    render(<RecentDeliverables projectId="p1" />);
    await screen.findByRole('link', { name: 'report/' });
    const buttons = screen.getAllByRole('button', { name: 'Download' });
    expect(buttons).toHaveLength(1);
    fireEvent.click(buttons[0]);
    await waitFor(() => expect(download.saveFromLink).toHaveBeenCalledWith('http://srv/api/deliverables/s2/tok/plan.pdf', 'plan.pdf'));
  });

  test('a download that fails says so', async () => {
    download.saveFromLink.mockRejectedValueOnce(new Error('no browser to hand it to'));
    render(<RecentDeliverables projectId="p1" />);
    await screen.findByRole('link', { name: 'report/' });
    fireEvent.click(screen.getByRole('button', { name: 'Download' }));
    expect((await screen.findByRole('alert')).textContent).toBe('no browser to hand it to');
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

  test('sorts by name across as many as the server lists, and remembers the sort', async () => {
    render(<RecentDeliverables projectId="p1" limit={2} />);
    await screen.findByRole('link', { name: 'report/' });
    expect(linkNames()).toEqual(['report/', 'plan.pdf']);
    fireEvent.change(screen.getByRole('combobox', { name: 'Sort deliverables' }), { target: { value: 'name' } });
    expect(linkNames()).toEqual(['plan.pdf', 'report/']);
    // The newest `limit` are not what a name order is about: it asks for all the server lists.
    await waitFor(() => expect(api.listRecentDeliverables).toHaveBeenLastCalledWith({ projectId: 'p1', limit: 1000 }));
    expect(screen.getByText('Sorted and filtered among the newest 2 of 7.')).toBeTruthy();
    expect(localStorage.getItem('syndatis.deliverables.recent.sort')).toBe('name');

    cleanup();
    api.listRecentDeliverables.mockClear();
    render(<RecentDeliverables projectId="p1" limit={2} />);
    await screen.findByRole('link', { name: 'report/' });
    expect(api.listRecentDeliverables).toHaveBeenCalledWith({ projectId: 'p1', limit: 1000 });
    expect((screen.getByRole('combobox', { name: 'Sort deliverables' }) as HTMLSelectElement).value).toBe('name');
    expect(linkNames()).toEqual(['plan.pdf', 'report/']);
  });

  test('filters by name, project or directory, says how many match, and keeps no filter text', async () => {
    render(<RecentDeliverables projectName={(id) => (id === 'p2' ? 'Other' : 'Repo')} />);
    await screen.findByRole('link', { name: 'report/' });
    const filter = screen.getByRole('searchbox', { name: 'Filter deliverables' });
    fireEvent.change(filter, { target: { value: 'OTHER' } });
    expect(screen.getByText('1 of 2')).toBeTruthy();
    expect(linkNames()).toEqual(['plan.pdf']);
    fireEvent.change(filter, { target: { value: 'pdf report' } });
    expect(screen.getByText('No deliverables match “pdf report”.')).toBeTruthy();
    expect(screen.queryAllByRole('link')).toHaveLength(0);
    fireEvent.keyDown(filter, { key: 'Escape' });
    expect(linkNames()).toEqual(['report/', 'plan.pdf']);
    expect(screen.queryByText(/ of 2$/)).toBeNull();
    expect(Object.keys(localStorage).filter((k) => k.startsWith('syndatis.deliverables.'))).toEqual([]);
  });

  test('shows the newest few, and all of them on request', async () => {
    render(<RecentDeliverables limit={1} />);
    await screen.findByRole('link', { name: 'report/' });
    expect(linkNames()).toEqual(['report/']);
    expect(screen.getByText('The newest 1 of 7.')).toBeTruthy();
    fireEvent.click(screen.getByRole('button', { name: 'Show all' }));
    expect(linkNames()).toEqual(['report/', 'plan.pdf']);
    await waitFor(() => expect(api.listRecentDeliverables).toHaveBeenLastCalledWith({ projectId: undefined, limit: 1000 }));
    fireEvent.click(screen.getByRole('button', { name: 'Show fewer' }));
    expect(linkNames()).toEqual(['report/']);
  });

  test('a single deliverable gets no sort or filter', async () => {
    api.listRecentDeliverables.mockResolvedValue({ folders: [], entries: [entry('only.md', '/work/repo')] });
    render(<RecentDeliverables />);
    await screen.findByRole('link', { name: 'only.md' });
    expect(screen.queryByRole('searchbox')).toBeNull();
    expect(screen.queryByRole('combobox')).toBeNull();
  });
});
