/** @vitest-environment jsdom */
import { cleanup, fireEvent, render, screen, waitFor } from '@testing-library/react';
import React from 'react';
import { afterEach, expect, test, vi } from 'vitest';

vi.mock('../../src/lib/api', () => ({
  getSessionCompletions: vi.fn(async () => ({ generatedAt: '2026-11-05T12:05:00.000Z', completions: [] })),
}));
import CompletionBell, { notificationStorageKey } from '../../src/components/CompletionBell';
import styles from '../../src/components/CompletionBell.module.css';
import sidebar from '../../src/components/Sidebar.module.css';
import { getSessionCompletions } from '../../src/lib/api';

afterEach(() => { cleanup(); localStorage.clear(); });

test('badge counts unread sessions, distinguishes errors, opens and persistently marks a session read', async () => {
  localStorage.setItem(notificationStorageKey(), JSON.stringify({
    baselineAt: '2026-11-05T12:00:00.000Z', read: {},
    unread: { one: { id: 'one', title: 'Broken run', kind: 'codex', finishedAt: '2026-11-05T12:02:00.000Z', error: true } },
  }));
  const onOpen = vi.fn();
  const { container } = render(<div className={sidebar.commandGrid}><CompletionBell onOpen={onOpen} /></div>);
  const grid = container.firstElementChild!;
  const button = screen.getByRole('button', { name: 'Notifications, 1 unread' });
  const slot = button.parentElement!;
  const badge = screen.getByTestId('notification-badge');
  expect(grid.children).toHaveLength(1);
  expect(slot.classList.contains(sidebar.commandSlot)).toBe(true);
  expect(Array.from(slot.children)).toEqual([button]);
  expect(button.classList.contains(sidebar.commandButton)).toBe(true);
  expect(button.querySelector('span')?.textContent).toBe('Notifications');
  expect(badge.textContent).toBe('1');
  expect(badge.parentElement).toBe(button);
  expect(badge.classList.contains(styles.errorBadge)).toBe(true);
  fireEvent.click(button);
  expect(screen.getByText('Ended with an error')).toBeTruthy();
  fireEvent.click(screen.getByText('Broken run'));
  expect(onOpen).toHaveBeenCalledWith('one');
  await waitFor(() => expect(screen.queryByTestId('notification-badge')).toBeNull());
  expect(JSON.parse(localStorage.getItem(notificationStorageKey())!).read.one).toBe('2026-11-05T12:02:00.000Z');
});

test('successful completions use the unread overlay and keep the label separate', () => {
  localStorage.setItem(notificationStorageKey(), JSON.stringify({
    baselineAt: '2026-11-05T12:00:00.000Z', read: {},
    unread: { one: { id: 'one', title: 'Finished run', kind: 'codex', finishedAt: '2026-11-05T12:02:00.000Z', error: false } },
  }));
  render(<CompletionBell onOpen={() => {}} />);
  const button = screen.getByRole('button', { name: 'Notifications, 1 unread' });
  const badge = screen.getByTestId('notification-badge');
  expect(badge.classList.contains(styles.badge)).toBe(true);
  expect(badge.textContent).toBe('1');
  expect(badge.parentElement).toBe(button);
  expect(button.querySelector('span')?.textContent).toBe('Notifications');
});

test('refresh errors stay inside the popover and zero unread hides the badge', async () => {
  vi.mocked(getSessionCompletions).mockRejectedValueOnce(new Error('offline'));
  const { container } = render(<div className={sidebar.commandGrid}><CompletionBell onOpen={() => {}} /></div>);
  const grid = container.firstElementChild!;
  fireEvent.click(screen.getByRole('button', { name: 'Notifications, 0 unread' }));
  const error = await screen.findByRole('status');
  expect(error.textContent).toBe('Could not refresh notifications: offline');
  expect(error.parentElement?.classList.contains(styles.panel)).toBe(true);
  // Drawn in document.body: inside the sidebar it was clipped at the rail's edge.
  expect(error.parentElement?.parentElement).toBe(document.body);
  expect(grid.contains(error)).toBe(false);
  expect(grid.children).toHaveLength(1);
  expect(screen.queryByTestId('notification-badge')).toBeNull();
});

test('the panel closes on Escape and on a click outside it, not on one inside it', async () => {
  render(<CompletionBell onOpen={() => {}} />);
  const button = screen.getByRole('button', { name: 'Notifications, 0 unread' });
  fireEvent.click(button);
  const panel = screen.getByRole('dialog', { name: 'Finished sessions' });
  fireEvent.mouseDown(panel);
  expect(screen.queryByRole('dialog')).toBeTruthy();
  fireEvent.keyDown(document, { key: 'Escape' });
  expect(screen.queryByRole('dialog')).toBeNull();
  expect(button.getAttribute('aria-expanded')).toBe('false');
  fireEvent.click(button);
  fireEvent.mouseDown(document.body);
  expect(screen.queryByRole('dialog')).toBeNull();
});
