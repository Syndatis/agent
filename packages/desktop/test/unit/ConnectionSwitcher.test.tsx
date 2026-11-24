/**
 * @vitest-environment jsdom
 *
 * A chat is moved to another connection from its view, also mid-turn: a model
 * out of credit left a chat stuck on it until its turn ended, which it never did.
 */
import { cleanup, fireEvent, render, screen, waitFor } from '@testing-library/react';
import React from 'react';
import { afterEach, describe, expect, it, vi } from 'vitest';

const api = vi.hoisted(() => ({
  getConnections: vi.fn(),
  switchSessionConnection: vi.fn(),
}));

vi.mock('../../src/lib/api', async (importOriginal) => ({
  ...(await importOriginal<typeof import('../../src/lib/api')>()),
  ...api,
}));

import ConnectionSwitcher from '../../src/components/ConnectionSwitcher';

afterEach(() => {
  cleanup();
  vi.clearAllMocks();
});

const connections = [
  { id: 'go', name: 'Go plan', provider: 'openai-compatible', model: 'deepseek-v4.1-flash' },
  { id: 'free', name: 'Free tier', provider: 'openai-compatible', model: 'big-free' },
  { id: 'cc', name: 'Claude Code', provider: 'claude-code' },
  { id: 'step', name: 'StepFun', provider: 'openai-compatible', model: 'step-5', active: false },
];

describe('ConnectionSwitcher', () => {
  it('moves a running chat, with a note, and says it carries on', async () => {
    api.getConnections.mockResolvedValue(connections);
    api.switchSessionConnection.mockResolvedValue({ ok: true, connectionId: 'free', continued: true });
    const onSwitched = vi.fn();
    render(<ConnectionSwitcher sessionId="s1" connectionId="go" running onSwitched={onSwitched} />);
    const select = await screen.findByRole('combobox');
    await waitFor(() => expect(select.querySelectorAll('option')).toHaveLength(2));
    // A coding CLI is not something a chat can run on, nor is a deactivated connection.
    expect(screen.queryByText(/Claude Code/)).toBeNull();
    expect(screen.queryByText(/StepFun/)).toBeNull();
    expect(screen.getByText(/running turn is stopped/)).toBeTruthy();
    fireEvent.change(select, { target: { value: 'free' } });
    fireEvent.change(screen.getByPlaceholderText(/Why it moved/), { target: { value: 'Go ran out of credit.' } });
    fireEvent.click(screen.getByRole('button', { name: 'Switch' }));
    await waitFor(() => expect(onSwitched).toHaveBeenCalledWith({ connectionId: 'free', model: 'big-free', continued: true }));
    expect(api.switchSessionConnection).toHaveBeenCalledWith('s1', 'free', { model: undefined, note: 'Go ran out of credit.' });
  });

  it('shows why a switch was refused, and has nothing to switch to the same place', async () => {
    api.getConnections.mockResolvedValue(connections);
    api.switchSessionConnection.mockRejectedValue(new Error('The running turn did not stop within 60 s; try again.'));
    render(<ConnectionSwitcher sessionId="s1" connectionId="go" running={false} onSwitched={vi.fn()} />);
    const select = await screen.findByRole('combobox');
    await waitFor(() => expect(select.querySelectorAll('option')).toHaveLength(2));
    expect((screen.getByRole('button', { name: 'Switch' }) as HTMLButtonElement).disabled).toBe(true);
    expect(screen.queryByPlaceholderText(/Why it moved/)).toBeNull();
    fireEvent.change(select, { target: { value: 'free' } });
    fireEvent.click(screen.getByRole('button', { name: 'Switch' }));
    expect((await screen.findByRole('alert')).textContent).toContain('did not stop within 60 s');
  });

  it('selects the only available text connection when the current one was deactivated', async () => {
    api.getConnections.mockResolvedValue(connections.filter((c) => c.id !== 'free'));
    api.switchSessionConnection.mockResolvedValue({ ok: true, connectionId: 'go', continued: false });
    render(<ConnectionSwitcher sessionId="s1" connectionId="step" running={false} onSwitched={vi.fn()} />);
    await screen.findByRole('option', { name: /Go plan/ });
    fireEvent.click(screen.getByRole('button', { name: 'Switch' }));
    await waitFor(() => expect(api.switchSessionConnection).toHaveBeenCalledWith('s1', 'go', { model: undefined, note: undefined }));
  });
});
