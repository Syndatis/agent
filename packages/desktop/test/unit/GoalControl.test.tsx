/**
 * @vitest-environment jsdom
 *
 * The goal pill in a top-level chat's header: set a goal, then pause,
 * resume, mark realized, abort or clear it.
 */
import type { ChatGoal } from '@syndatis-agent/session-view';
import { cleanup, fireEvent, render, screen, waitFor } from '@testing-library/react';
import React from 'react';
import { afterEach, describe, expect, test, vi } from 'vitest';

const api = vi.hoisted(() => ({ setSessionGoal: vi.fn() }));
vi.mock('../../src/lib/api', async (importOriginal) => ({ ...(await importOriginal<typeof import('../../src/lib/api')>()), ...api }));

// Imported after vi.mock above so the component picks up the mock.
import GoalControl from '../../src/components/GoalControl';

afterEach(() => {
  cleanup();
  vi.clearAllMocks();
});

const goal = (over: Partial<ChatGoal> = {}): ChatGoal => ({
  text: 'Ship the kernel', state: 'on', setAt: '', updatedAt: '', reminders: 0, idleReminders: 0, failedTurns: 0, ...over,
});

describe('GoalControl', () => {
  test('sets a goal', async () => {
    const onChange = vi.fn();
    api.setSessionGoal.mockResolvedValue(goal());
    render(<GoalControl sessionId="s1" goal={null} onChange={onChange} />);
    fireEvent.click(screen.getByRole('button', { name: /Set goal/ }));
    expect((screen.getByRole('button', { name: 'Start' }) as HTMLButtonElement).disabled).toBe(true);
    fireEvent.change(screen.getByLabelText('Goal text'), { target: { value: 'Ship the kernel' } });
    fireEvent.click(screen.getByRole('button', { name: 'Start' }));
    await waitFor(() => expect(onChange).toHaveBeenCalledWith(goal()));
    expect(api.setSessionGoal).toHaveBeenCalledWith('s1', { state: 'on', text: 'Ship the kernel' });
  });

  test('a goal that is on can be paused, realized, aborted or cleared; a paused one resumed', async () => {
    api.setSessionGoal.mockResolvedValue(null);
    const { rerender } = render(<GoalControl sessionId="s1" goal={goal()} onChange={vi.fn()} />);
    fireEvent.click(screen.getByRole('button', { name: /Goal · on/ }));
    for (const name of ['Pause', 'Mark realized', 'Abort', 'Clear']) expect(screen.getByRole('button', { name })).toBeTruthy();
    expect(screen.queryByRole('button', { name: 'Save' })).toBeNull();
    fireEvent.click(screen.getByRole('button', { name: 'Pause' }));
    await waitFor(() => expect(api.setSessionGoal).toHaveBeenCalledWith('s1', { state: 'paused' }));

    rerender(<GoalControl sessionId="s1" goal={goal({ state: 'paused', outcome: '3 reminders in a row were answered without doing anything.' })} onChange={vi.fn()} />);
    expect(screen.getByText(/3 reminders in a row/)).toBeTruthy();
    fireEvent.click(screen.getByRole('button', { name: 'Resume' }));
    await waitFor(() => expect(api.setSessionGoal).toHaveBeenLastCalledWith('s1', { state: 'on' }));
    fireEvent.click(screen.getByRole('button', { name: 'Clear' }));
    await waitFor(() => expect(api.setSessionGoal).toHaveBeenLastCalledWith('s1', { state: 'off' }));
  });

  test('a stopped chat shows its goal on hold', () => {
    render(<GoalControl sessionId="s1" goal={goal({ stoppedAt: 'now' })} onChange={vi.fn()} />);
    expect(screen.getByRole('button', { name: /Goal · on hold/ })).toBeTruthy();
  });

  test("a Claude Code chat's /goal is only set, changed or cleared; one met can be set again", async () => {
    api.setSessionGoal.mockResolvedValue(goal({ agent: 'claude-code' }));
    const { rerender } = render(<GoalControl sessionId="s1" goal={goal({ agent: 'claude-code' })} onChange={vi.fn()} agent="claude-code" />);
    fireEvent.click(screen.getByRole('button', { name: /Goal · on/ }));
    expect(screen.getByRole('button', { name: 'Clear' })).toBeTruthy();
    for (const name of ['Pause', 'Mark realized', 'Abort']) expect(screen.queryByRole('button', { name })).toBeNull();
    expect(screen.getByText(/Sent to Claude Code as \/goal/)).toBeTruthy();
    fireEvent.change(screen.getByLabelText('Goal text'), { target: { value: 'pnpm test passes' } });
    fireEvent.click(screen.getByRole('button', { name: 'Save' }));
    await waitFor(() => expect(api.setSessionGoal).toHaveBeenCalledWith('s1', { state: 'on', text: 'pnpm test passes' }));

    rerender(<GoalControl sessionId="s1" goal={goal({ agent: 'claude-code', state: 'realized', outcome: 'The tests pass.' })} onChange={vi.fn()} agent="claude-code" />);
    expect(screen.getByText('The tests pass.')).toBeTruthy();
    expect(screen.getByRole('button', { name: 'Turn back on' })).toBeTruthy();
  });

  test("a Codex chat's thread goal can be paused and marked complete, but not aborted", () => {
    render(<GoalControl sessionId="s1" goal={goal({ agent: 'codex' })} onChange={vi.fn()} agent="codex" />);
    fireEvent.click(screen.getByRole('button', { name: /Goal · on/ }));
    for (const name of ['Pause', 'Mark realized', 'Clear']) expect(screen.getByRole('button', { name })).toBeTruthy();
    expect(screen.queryByRole('button', { name: 'Abort' })).toBeNull();
    expect(screen.getByText(/Codex's own thread goal/)).toBeTruthy();
  });

  test("a Mistral Agents chat's goal, kept by the server, takes every move a native chat's does", () => {
    render(<GoalControl sessionId="s1" goal={goal()} onChange={vi.fn()} agent="mistral-agents" />);
    fireEvent.click(screen.getByRole('button', { name: /Goal · on/ }));
    for (const name of ['Pause', 'Mark realized', 'Abort', 'Clear']) expect(screen.getByRole('button', { name })).toBeTruthy();
    expect(screen.getByText(/Kept by Syndatis/)).toBeTruthy();
  });

  test('shows nothing for Antigravity, which has no goal', () => {
    const { container } = render(<GoalControl sessionId="s1" goal={null} onChange={vi.fn()} agent="antigravity" />);
    expect(container.innerHTML).toBe('');
    expect(screen.queryByRole('button')).toBeNull();
  });
});
