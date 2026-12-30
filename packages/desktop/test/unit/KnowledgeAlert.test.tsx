/**
 * @vitest-environment jsdom
 *
 * The sidebar's alert for a knowledge base that fails: which states show it, what it says, and a check by hand.
 */
import { cleanup, fireEvent, render, screen, waitFor } from '@testing-library/react';
import React from 'react';
import { afterEach, describe, expect, it, vi } from 'vitest';

const api = vi.hoisted(() => ({ getKnowledgeHealth: vi.fn(), checkKnowledgeHealth: vi.fn() }));

vi.mock('../../src/lib/api', async (importOriginal) => ({
  ...(await importOriginal<typeof import('../../src/lib/api')>()),
  ...api,
}));

import KnowledgeAlert from '../../src/components/KnowledgeAlert';

afterEach(() => {
  cleanup();
  vi.clearAllMocks();
});

const down = { state: 'search-down', since: '2026-12-21T03:22:00.000Z', error: 'Invalid range 0..0 for object of size 0 bytes' };

describe('KnowledgeAlert', () => {
  it.each(['ok', 'off', 'not-installed'])('shows nothing while the base is %s', async (state) => {
    api.getKnowledgeHealth.mockResolvedValue({ state, error: 'x' });
    const { container } = render(<KnowledgeAlert />);
    await waitFor(() => expect(api.getKnowledgeHealth).toHaveBeenCalled());
    await Promise.resolve();
    expect(container.textContent).toBe('');
  });

  it('names what is down, with the reason, and goes away once a check finds it works', async () => {
    api.getKnowledgeHealth.mockResolvedValue(down);
    api.checkKnowledgeHealth.mockRejectedValueOnce(new Error('Failed to reach server')).mockResolvedValue({ state: 'ok' });
    render(<KnowledgeAlert />);
    fireEvent.click(await screen.findByRole('button', { name: 'Semantic search in the knowledge base is down' }));
    expect(screen.getByRole('status').textContent).toContain('only entries that share its words');
    expect(screen.getByText(down.error)).toBeTruthy();

    fireEvent.click(screen.getByRole('button', { name: 'Check now' }));
    expect((await screen.findByRole('alert')).textContent).toBe('Failed to reach server');

    fireEvent.click(screen.getByRole('button', { name: 'Check now' }));
    expect(await screen.findByText('The knowledge base works.')).toBeTruthy();
    expect(screen.queryByRole('alert')).toBeNull();
    expect(screen.queryByRole('button', { name: /Semantic search/ })).toBeNull();
    fireEvent.click(screen.getByRole('button', { name: 'Close' }));
    expect(screen.queryByRole('dialog')).toBeNull();
  });

  it('says that the engine does not start', async () => {
    api.getKnowledgeHealth.mockResolvedValue({ state: 'engine-down', since: down.since, error: 'locked by another process' });
    render(<KnowledgeAlert />);
    expect(await screen.findByRole('button', { name: 'The knowledge base does not start' })).toBeTruthy();
  });
});
