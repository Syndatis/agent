/** @vitest-environment jsdom */
import { cleanup, fireEvent, render, screen, waitFor } from '@testing-library/react';
import React from 'react';
import { afterEach, expect, test, vi } from 'vitest';

vi.mock('../../src/lib/api', () => ({
  restartServer: vi.fn(async () => ({ bootId: 'before' })),
  waitForServerRestart: vi.fn(async () => {}),
}));
import ServerRestartButton from '../../src/components/ServerRestartButton';
import styles from '../../src/components/Sidebar.module.css';
import { restartServer, waitForServerRestart } from '../../src/lib/api';

afterEach(() => { cleanup(); vi.clearAllMocks(); });

test('the restart button keeps its command slot and styling while disabled', async () => {
  let finish!: () => void;
  vi.mocked(waitForServerRestart).mockImplementationOnce(() => new Promise<void>((resolve) => { finish = resolve; }));
  const { container } = render(<div className={styles.commandGrid}><ServerRestartButton /></div>);
  const grid = container.firstElementChild!;
  const button = screen.getByRole('button', { name: 'Restart server' }) as HTMLButtonElement;
  const slot = button.parentElement!;
  expect(slot.classList.contains(styles.commandSlot)).toBe(true);
  expect(button.classList.contains(styles.commandButton)).toBe(true);
  expect(Array.from(slot.children)).toEqual([button]);
  fireEvent.click(button);
  expect(screen.getByRole('button', { name: 'Restarting…' })).toBe(button);
  expect(button.disabled).toBe(true);
  expect(button.parentElement).toBe(slot);
  expect(button.classList.contains(styles.commandButton)).toBe(true);
  expect(Array.from(grid.children)).toEqual([slot]);
  await waitFor(() => expect(waitForServerRestart).toHaveBeenCalledWith('before', expect.any(AbortSignal)));
  finish();
  await waitFor(() => expect(button.disabled).toBe(false));
  expect(screen.getByRole('button', { name: 'Restart server' })).toBe(button);
});

test('a restart error is an overlay inside the slot without adding a grid sibling', async () => {
  vi.mocked(restartServer).mockRejectedValueOnce(new Error('Restart unavailable'));
  const { container } = render(<div className={styles.commandGrid}>
    <ServerRestartButton /><button className={styles.commandButton}>Other command</button>
  </div>);
  const grid = container.firstElementChild!;
  const children = Array.from(grid.children);
  const button = screen.getByRole('button', { name: 'Restart server' }) as HTMLButtonElement;
  fireEvent.click(button);
  const error = await screen.findByRole('alert');
  expect(error.textContent).toBe('Restart unavailable');
  expect(error.classList.contains(styles.commandError)).toBe(true);
  expect(error.parentElement).toBe(button.parentElement);
  expect(Array.from(grid.children)).toEqual(children);
  expect(grid.children).toHaveLength(2);
  expect(button.disabled).toBe(false);
});
