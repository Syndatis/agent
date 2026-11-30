/**
 * @vitest-environment jsdom
 *
 * The dashboard: running and paused tasks with Get status / Pause / Resume,
 * the timeline of when each was active and what was pushed, and the
 * dashboard's own chat. The sidebar's Dashboard command opens it.
 */
import type { DashboardData } from '@syndatis-agent/session-view';
import { cleanup, fireEvent, render, screen, waitFor, within } from '@testing-library/react';
import React from 'react';
import { afterEach, beforeEach, describe, expect, test, vi } from 'vitest';

const NOW = Date.parse('2026-10-19T12:00:00.000Z');
const ago = (minutes: number) => new Date(NOW - minutes * 60_000).toISOString();

function dashboard(): DashboardData {
  return {
    generatedAt: ago(0),
    projects: [
      { id: 'llama', name: 'Llama', tasks: [{ id: 'llama:default', name: 'Default' }, { id: 'llama:mtp', name: 'MTP' }] },
      { id: 'research', name: 'Research', tasks: [{ id: 'research:default', name: 'Default' }] },
    ],
    running: [{
      id: 'run-1', title: 'GLM profiling', kind: 'chat', projectId: 'llama', taskId: 'llama:mtp', status: 'running', state: 'running',
      lastActivityAt: ago(2), summary: '## Plan **Measure** the `ggml_vec_dot` path', active: [
        { id: 'sub-1', title: 'Measure wide MTP', kind: 'codex', status: 'running', updatedAt: ago(1) },
      ],
    }],
    paused: [{
      id: 'pause-1', title: 'Decode benchmark', kind: 'chat', projectId: 'research', taskId: 'research:default', status: 'interrupted', state: 'paused',
      lastActivityAt: ago(30), summary: '', active: [],
      pause: { sessionId: 'pause-1', title: 'Decode benchmark', kind: 'chat', projectId: 'research', taskId: 'research:default', pausedAt: ago(30), reason: 'restart',
        stopped: [{ id: 'sub-2', title: 'Finish GSM8K', kind: 'codex', status: 'stopped', updatedAt: ago(31) }] },
    }],
    timeline: {
      from: NOW - 24 * 3_600_000, to: NOW, bucketMs: 300_000,
      lanes: [{
        projectId: 'llama', name: 'Llama',
        rows: [{ id: 'run-1', title: 'GLM profiling', kind: 'chat', projectId: 'llama', taskId: 'llama:mtp', state: 'running', spans: [[NOW - 3_600_000, NOW]], lastActivityAt: NOW }],
        pushes: [{ at: NOW - 1_800_000, repo: 'llama.cpp', remote: 'origin', branch: 'mtp', sha: 'abcdef1234567', subject: 'Fix MTP', deleted: false, taskId: 'run-1', taskTitle: 'GLM profiling' }],
      }],
    },
  };
}

const api = vi.hoisted(() => ({
  getDashboard: vi.fn(),
  getDashboardChat: vi.fn(),
  restartDashboardChat: vi.fn(),
  getTaskStatusReport: vi.fn(),
  pauseTask: vi.fn(),
  resumeTask: vi.fn(),
}));

vi.mock('../../src/lib/api', async (importOriginal) => ({
  ...(await importOriginal<typeof import('../../src/lib/api')>()),
  ...api,
  getRecentChatTrees: async () => [],
  listProjects: async () => [],
}));

vi.mock('../../src/components/AgentSessionView', () => ({
  default: ({ sessionId, dashboardChat }: { sessionId: string; dashboardChat?: { restart: () => void } }) => (
    <div data-testid="chat">
      {`chat ${sessionId}`}
      {dashboardChat && <button type="button" onClick={dashboardChat.restart} aria-label="Restart chat" />}
    </div>
  ),
}));

// Imported after vi.mock above so the components pick up the mocks.
import DashboardTimeline, { timelineTicks } from '../../src/components/DashboardTimeline';
import Sidebar from '../../src/components/Sidebar';
import TaskDashboard from '../../src/components/TaskDashboard';
import { plainSummary, relativeTime } from '../../src/lib/dashboard-format';

beforeEach(() => {
  localStorage.clear();
  api.getDashboard.mockImplementation(async () => dashboard());
  api.getDashboardChat.mockResolvedValue('sess_dash');
  api.getTaskStatusReport.mockResolvedValue({ text: '- Waiting on **CI**.', generatedAt: ago(0), connection: 'DS Flash' });
  api.pauseTask.mockResolvedValue({});
  api.resumeTask.mockResolvedValue(undefined);
});

afterEach(() => {
  cleanup();
  vi.clearAllMocks();
});

/** A task's card (the timeline has a button with the same name). */
const card = (title: string) =>
  screen.getAllByRole('button', { name: title }).map((b) => b.closest('article')).find(Boolean) as HTMLElement;

describe('TaskDashboard', () => {
  test('lists running and paused tasks, with what runs under them and where they are filed', async () => {
    const open = vi.fn();
    render(<TaskDashboard onOpenSession={open} />);
    expect(await screen.findAllByRole('button', { name: 'GLM profiling' })).toHaveLength(2);
    const running = card('GLM profiling');
    expect(within(running).getByText('Running')).toBeTruthy();
    expect(within(running).getByText('Plan Measure the ggml_vec_dot path')).toBeTruthy();
    expect(within(running).getByText('/ MTP')).toBeTruthy();
    fireEvent.click(within(running).getByRole('button', { name: /Measure wide MTP/ }));
    expect(open).toHaveBeenCalledWith('sub-1');

    const paused = card('Decode benchmark');
    expect(within(paused).getByText(/when the server restarted · stopped "Finish GSM8K"/)).toBeTruthy();
    expect(screen.getByTestId('chat').textContent).toBe('chat sess_dash');
  });

  test('Get status shows the report; Pause pauses', async () => {
    render(<TaskDashboard onOpenSession={vi.fn()} />);
    await screen.findAllByRole('button', { name: 'GLM profiling' });
    const running = card('GLM profiling');
    fireEvent.click(within(running).getByRole('button', { name: 'Get status' }));
    expect(await within(running).findByText('CI')).toBeTruthy();
    expect(api.getTaskStatusReport).toHaveBeenCalledWith('run-1');
    expect(within(running).getByRole('button', { name: 'Refresh status' })).toBeTruthy();

    fireEvent.click(within(running).getByRole('button', { name: 'Pause' }));
    await waitFor(() => expect(api.pauseTask).toHaveBeenCalledWith('run-1'));
  });

  test('a failed restart keeps the current chat and a successful retry opens the new chat', async () => {
    const confirm = vi.spyOn(window, 'confirm').mockReturnValueOnce(false).mockReturnValue(true);
    api.restartDashboardChat.mockRejectedValueOnce(new Error('Connection unavailable')).mockResolvedValueOnce('sess_new');
    try {
      render(<TaskDashboard onOpenSession={vi.fn()} />);
      const restart = await screen.findByRole('button', { name: 'Restart chat' });
      fireEvent.click(restart);
      expect(api.restartDashboardChat).not.toHaveBeenCalled();
      fireEvent.click(restart);
      expect(await screen.findByText('Could not restart the chat. Connection unavailable')).toBeTruthy();
      expect(screen.getByTestId('chat').textContent).toBe('chat sess_dash');
      fireEvent.click(restart);
      await waitFor(() => expect(screen.getByTestId('chat').textContent).toBe('chat sess_new'));
      expect(api.restartDashboardChat.mock.calls).toEqual([['sess_dash'], ['sess_dash']]);
    } finally {
      confirm.mockRestore();
    }
  });

  test('a closed status pane stays closed, after a reopen too, until status is asked for again', async () => {
    api.getDashboard.mockImplementation(async () => {
      const data = dashboard();
      data.running[0].report = { text: '- Waiting on **CI**.', generatedAt: ago(5), connection: 'DS Flash' };
      return data;
    });
    const first = render(<TaskDashboard onOpenSession={vi.fn()} />);
    await screen.findAllByRole('button', { name: 'GLM profiling' });
    expect(within(card('GLM profiling')).getByText('CI')).toBeTruthy();
    fireEvent.click(within(card('GLM profiling')).getByRole('button', { name: 'Hide the status report' }));
    expect(within(card('GLM profiling')).queryByText('CI')).toBeNull();

    first.unmount();
    render(<TaskDashboard onOpenSession={vi.fn()} />);
    await screen.findAllByRole('button', { name: 'GLM profiling' });
    expect(within(card('GLM profiling')).queryByText('CI')).toBeNull();

    fireEvent.click(within(card('GLM profiling')).getByRole('button', { name: 'Refresh status' }));
    expect(await within(card('GLM profiling')).findByText('CI')).toBeTruthy();
    expect(api.getTaskStatusReport).toHaveBeenCalledWith('run-1');
  });

  test('the timeline comes before the tasks', async () => {
    render(<TaskDashboard onOpenSession={vi.fn()} />);
    const timeline = await screen.findByRole('region', { name: 'Timeline' });
    const running = screen.getByRole('heading', { name: 'Running' });
    expect(timeline.compareDocumentPosition(running) & Node.DOCUMENT_POSITION_FOLLOWING).toBeTruthy();
  });

  test('Resume, with or without a note', async () => {
    render(<TaskDashboard onOpenSession={vi.fn()} />);
    await screen.findAllByRole('button', { name: 'Decode benchmark' });
    const paused = card('Decode benchmark');
    fireEvent.click(within(paused).getByRole('button', { name: 'Resume with a note…' }));
    fireEvent.change(within(paused).getByLabelText('Note for the task'), { target: { value: 'Skip the long pools.' } });
    fireEvent.click(within(paused).getAllByRole('button', { name: 'Resume' }).at(-1)!);
    await waitFor(() => expect(api.resumeTask).toHaveBeenCalledWith('pause-1', 'Skip the long pools.'));

    fireEvent.click(within(card('Decode benchmark')).getAllByRole('button', { name: 'Resume' })[0]);
    await waitFor(() => expect(api.resumeTask).toHaveBeenLastCalledWith('pause-1', undefined));
  });

  test('a failed action says why on its card', async () => {
    api.pauseTask.mockRejectedValue(new Error('It is already running.'));
    render(<TaskDashboard onOpenSession={vi.fn()} />);
    await screen.findAllByRole('button', { name: 'GLM profiling' });
    fireEvent.click(within(card('GLM profiling')).getByRole('button', { name: 'Pause' }));
    expect(await within(card('GLM profiling')).findByRole('alert')).toBeTruthy();
  });

  test('the timeline shows lanes, spans and pushes, and changes range', async () => {
    const open = vi.fn();
    render(<TaskDashboard onOpenSession={open} />);
    const timeline = await screen.findByRole('region', { name: 'Timeline' });
    expect(within(timeline).getByText('Llama')).toBeTruthy();
    expect(within(timeline).getByText(/1 task · 1 push/)).toBeTruthy();
    const push = within(timeline).getByRole('button', { name: /^Pushed mtp to origin/ });
    fireEvent.mouseEnter(push);
    expect(within(timeline).getByRole('tooltip').textContent).toContain('abcdef123 Fix MTP');
    fireEvent.click(within(timeline).getByRole('button', { name: /GLM profiling: active/ }));
    expect(open).toHaveBeenCalledWith('run-1');

    fireEvent.click(within(timeline).getByRole('button', { name: '7d' }));
    await waitFor(() => expect(api.getDashboard).toHaveBeenLastCalledWith(168));
  });

  test('leaves maintenance runs out of the timeline until asked for', async () => {
    api.getDashboard.mockImplementation(async () => {
      const data = dashboard();
      const consolidation = (id: string, projectId: string) => ({
        id, title: `Knowledge consolidation: ${projectId}`, kind: 'workflow', projectId, taskId: `${projectId}:default`, state: 'error',
        spans: [[NOW - 7_200_000, NOW - 7_000_000]] as Array<[number, number]>, lastActivityAt: NOW - 7_000_000, maintenance: true,
      });
      data.timeline.lanes[0].rows.push(consolidation('kc-llama', 'llama'));
      data.timeline.lanes.push({ projectId: 'research', name: 'Research', rows: [consolidation('kc-research', 'research')], pushes: [] });
      return data;
    });
    render(<TaskDashboard onOpenSession={vi.fn()} />);
    const timeline = await screen.findByRole('region', { name: 'Timeline' });
    expect(within(timeline).queryByText(/Knowledge consolidation/)).toBeNull();
    // A lane with nothing but upkeep goes too.
    expect(within(timeline).queryByText('Research')).toBeNull();
    fireEvent.click(within(timeline).getByRole('button', { name: 'Maintenance (2)' }));
    expect(within(timeline).getAllByText(/Knowledge consolidation/)).toHaveLength(2);
    expect(within(timeline).getByText('Research')).toBeTruthy();
    expect(localStorage.getItem('syndatis.timeline.showMaintenance')).toBe('1');
  });
});

describe('reflection timeline rows', () => {
  test.each(['columns', 'stacked'] as const)('opens the reflection and its source separately in %s', (variant) => {
    const data = dashboard();
    data.timeline.lanes[0].rows.push({
      id: 'reflection', title: 'Discuss the profile', kind: 'chat', projectId: 'llama', taskId: 'llama:mtp',
      state: 'idle', spans: [[NOW - 1_800_000, NOW - 1_500_000]], lastActivityAt: NOW - 1_500_000,
      reflectionOf: { id: 'run-1', title: 'GLM profiling' },
    });
    const open = vi.fn();
    render(<DashboardTimeline timeline={data.timeline} hours={24} onHoursChange={vi.fn()} onOpenSession={open} variant={variant} />);
    expect(screen.getByText('1 task · 1 reflection · 1 push')).toBeTruthy();
    expect(screen.getByText('Reflection on')).toBeTruthy();
    const source = screen.getByRole('link', { name: 'GLM profiling' });
    expect(source.getAttribute('href')).toContain('session=run-1');
    fireEvent.click(source);
    expect(open.mock.calls).toEqual([['run-1']]);
    fireEvent.click(screen.getByRole('button', { name: 'Discuss the profile' }));
    expect(open).toHaveBeenLastCalledWith('reflection');
    open.mockClear();
    fireEvent.click(screen.getByRole('button', { name: /Discuss the profile: active/ }));
    if (variant === 'stacked') {
      expect(open).not.toHaveBeenCalled();
      expect(screen.getByRole('tooltip').textContent).toContain('Discuss the profile');
    } else {
      expect(open).toHaveBeenCalledWith('reflection');
    }
  });
});

describe('helpers', () => {
  test('relative times', () => {
    expect(relativeTime(ago(0), NOW)).toBe('just now');
    expect(relativeTime(ago(5), NOW)).toBe('5 min ago');
    expect(relativeTime(ago(180), NOW)).toBe('3 h ago');
    expect(relativeTime(ago(72 * 60), NOW)).toBe('3 days ago');
  });

  test('summaries lose their Markdown, not their identifiers', () => {
    expect(plainSummary('# Title\n\n**Bold** and `snake_case_name` [link](http://x)\n```\ncode\n```')).toBe('Title Bold and snake_case_name link');
    expect(plainSummary('Pushed.\n\n| | |\n|---|:---:|\n| remote | origin |\n| ref | main |')).toBe('Pushed. remote · origin ref · main');
  });

  test('axis ticks fall on local hour boundaries, every 3 hours over a day', () => {
    const ticks = timelineTicks(NOW - 24 * 3_600_000, NOW);
    expect(ticks.length).toBeGreaterThanOrEqual(8);
    for (const tick of ticks) expect(new Date(tick.at).getMinutes()).toBe(0);
    expect(new Set(ticks.slice(1).map((t, i) => t.at - ticks[i].at))).toEqual(new Set([3 * 3_600_000]));
  });
});

describe('Sidebar', () => {
  test('Dashboard opens the dashboard; there is no separate project overview command', async () => {
    const onOpenDashboard = vi.fn();
    render(<Sidebar onOpenDashboard={onOpenDashboard} />);
    fireEvent.click(screen.getByRole('button', { name: 'Dashboard' }));
    expect(onOpenDashboard).toHaveBeenCalled();
    expect(screen.queryByRole('button', { name: 'Project overview' })).toBeNull();
    await waitFor(() => expect(screen.queryByText('Loading…')).toBeNull());
  });
});
