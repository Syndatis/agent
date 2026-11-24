/**
 * @vitest-environment jsdom
 *
 * The phone's list of a session's deliverables (Info tab): one row per
 * top-level name, a folder dated by its newest file, sorted and filtered on
 * request, the sort remembered for the next session opened.
 */
import { cleanup, fireEvent, render, screen } from '@testing-library/react';
import React from 'react';
import { afterEach, beforeEach, describe, expect, test, vi } from 'vitest';

const api = vi.hoisted(() => ({
  listDeliverables: vi.fn(),
  deliverableUrl: vi.fn(async (href: string) => `http://srv${href}`),
}));
vi.mock('../../src/lib/api', async (importOriginal) => ({ ...(await importOriginal<typeof import('../../src/lib/api')>()), ...api }));

import { deliverableRows, SessionDeliverables } from '../../src/mobile/SessionDeliverables';

const at = (minutesAgo: number) => new Date(Date.now() - minutesAgo * 60_000).toISOString();
const entry = (path: string, minutesAgo: number, size = 10) => ({
  path, size, modified: at(minutesAgo), href: `/api/deliverables/s1/t/${path}`, url: '',
});

beforeEach(() => {
  api.listDeliverables.mockResolvedValue({
    folder: '/w/.synagent/deliverables', folderHref: '', folderUrl: '',
    entries: [
      entry('zeta.md', 5),
      entry('site/app.js', 30, 100),
      entry('Alpha.pdf', 60, 50),
      entry('site/index.html', 120, 20),
    ],
  });
});

afterEach(() => {
  cleanup();
  vi.clearAllMocks();
  localStorage.clear();
});

const names = () => screen.getAllByRole('link').map((a) => a.textContent);

describe('deliverableRows', () => {
  test('a folder is one row, linked by its index.html, dated by its newest file, sized as a whole', () => {
    const dated = (path: string, modified: string, size: number) => ({ ...entry(path, 0, size), modified });
    const rows = deliverableRows([
      dated('site/app.js', '2026-11-20T10:00:00.000Z', 100),
      dated('site/index.html', '2026-11-18T10:00:00.000Z', 20),
      dated('a.md', '2026-11-21T10:00:00.000Z', 1),
    ]);
    expect(rows.map((r) => [r.name, r.path, r.entry.path, r.modified, r.size])).toEqual([
      ['site/', 'site/', 'site/index.html', '2026-11-20T10:00:00.000Z', 120],
      ['a.md', 'a.md', 'a.md', '2026-11-21T10:00:00.000Z', 1],
    ]);
  });
});

describe('SessionDeliverables', () => {
  test('newest first, then by name or size, with the choice remembered', async () => {
    render(<SessionDeliverables sessionId="s1" />);
    await screen.findByRole('link', { name: 'zeta.md' });
    expect(names()).toEqual(['zeta.md', 'site/', 'Alpha.pdf']);
    expect(screen.getByText('30 min ago')).toBeTruthy();

    const sort = screen.getByRole('combobox', { name: 'Sort deliverables' });
    fireEvent.change(sort, { target: { value: 'name' } });
    expect(names()).toEqual(['Alpha.pdf', 'site/', 'zeta.md']);
    fireEvent.change(sort, { target: { value: 'name-desc' } });
    expect(names()).toEqual(['zeta.md', 'site/', 'Alpha.pdf']);
    fireEvent.change(sort, { target: { value: 'largest' } });
    expect(names()).toEqual(['site/', 'Alpha.pdf', 'zeta.md']);
    expect(localStorage.getItem('syndatis.deliverables.session.sort')).toBe('largest');

    cleanup();
    render(<SessionDeliverables sessionId="s2" />);
    await screen.findByRole('link', { name: 'zeta.md' });
    expect(names()).toEqual(['site/', 'Alpha.pdf', 'zeta.md']);
  });

  test('the filter narrows the rows and says how many match', async () => {
    render(<SessionDeliverables sessionId="s1" />);
    await screen.findByRole('link', { name: 'zeta.md' });
    const filter = screen.getByRole('searchbox', { name: 'Filter deliverables' });
    fireEvent.change(filter, { target: { value: 'SITE' } });
    expect(names()).toEqual(['site/']);
    expect(screen.getByText('1 of 3')).toBeTruthy();
    fireEvent.change(filter, { target: { value: 'missing' } });
    expect(screen.queryAllByRole('link')).toHaveLength(0);
    expect(screen.getByText('No deliverables match “missing”.')).toBeTruthy();
    // The heading still counts what was published.
    expect(screen.getByRole('heading').textContent).toBe('Deliverables (3)');
  });
});
