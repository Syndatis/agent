/**
 * @vitest-environment jsdom
 *
 * The directory browser shows the folder it will select: while a listing
 * loads, the parent and "Select" buttons wait for it, and a listing that
 * answers after a newer one is ignored.
 */
import { act, cleanup, fireEvent, render, screen } from '@testing-library/react';
import React from 'react';
import { afterEach, expect, test, vi } from 'vitest';

type Listing = { path: string; parent: string; entries: Array<{ name: string; path: string; type: 'dir' | 'file' }> };
const pending: Array<{ path?: string; resolve: (listing: Listing) => void }> = [];
const api = vi.hoisted(() => ({ listProjectFiles: vi.fn() }));
vi.mock('../../src/lib/api', () => api);
api.listProjectFiles.mockImplementation((path?: string) => new Promise<Listing>((resolve) => pending.push({ path, resolve })));

import DirectoryPicker from '../../src/components/DirectoryPicker';

afterEach(() => { cleanup(); pending.length = 0; });

const listing = (path: string, parent: string, dirs: string[] = []): Listing => ({
  path, parent, entries: dirs.map((name) => ({ name, path: `${path}/${name}`, type: 'dir' })),
});

test('waits for a listing before going up or selecting', async () => {
  const onChange = vi.fn();
  render(<DirectoryPicker value="/work" onChange={onChange} />);
  fireEvent.click(screen.getByRole('button', { name: 'Browse…' }));
  await act(async () => { pending[0].resolve(listing('/work', '/', ['repo'])); });

  fireEvent.click(screen.getByRole('button', { name: /repo/ }));
  expect((screen.getByRole('button', { name: /\.\. \(parent\)/ }) as HTMLButtonElement).disabled).toBe(true);
  expect((screen.getByRole('button', { name: 'Select this folder' }) as HTMLButtonElement).disabled).toBe(true);
  await act(async () => { pending[1].resolve(listing('/work/repo', '/work')); });
  expect(screen.getByTitle('/work/repo')).toBeTruthy();
  fireEvent.click(screen.getByRole('button', { name: 'Select this folder' }));
  expect(onChange).toHaveBeenCalledWith('/work/repo');
});

test('drops a listing that answers after a newer one', async () => {
  // StrictMode runs the opening effect twice, so two listings are in flight.
  render(<React.StrictMode><DirectoryPicker value="/work" onChange={vi.fn()} /></React.StrictMode>);
  fireEvent.click(screen.getByRole('button', { name: 'Browse…' }));
  expect(pending.length).toBeGreaterThanOrEqual(2);
  const [older, newer] = [pending[pending.length - 2], pending[pending.length - 1]];
  await act(async () => { newer.resolve(listing('/work', '/', ['repo'])); });
  await act(async () => { older.resolve(listing('/stale', '/')); });
  expect(screen.getByTitle('/work')).toBeTruthy();
  expect(screen.queryByTitle('/stale')).toBeNull();
  expect((screen.getByRole('button', { name: 'Select this folder' }) as HTMLButtonElement).disabled).toBe(false);
});
