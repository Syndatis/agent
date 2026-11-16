import type { DashboardTask } from '@syndatis-agent/session-view';
import { describe, expect, it } from 'vitest';

import { dashboardGroups, taskDescription, taskScopeLabel } from '../../src/views/dashboard-tree';

function task(id: string, overrides: Partial<DashboardTask> = {}): DashboardTask {
  return {
    id,
    title: `Task ${id}`,
    kind: 'chat',
    projectId: 'rpg',
    taskId: 'rpg:default',
    status: 'running',
    state: 'running',
    lastActivityAt: '2026-11-16T10:00:00Z',
    summary: '',
    active: [],
    ...overrides,
  };
}

const projects = [{ id: 'rpg', name: 'RPG', tasks: [{ id: 'rpg:default', name: 'Default' }, { id: 'rpg:combat', name: 'Combat' }] }];

describe('dashboardGroups', () => {
  it('puts what waits on the user first and leaves empty groups out', () => {
    const groups = dashboardGroups({
      running: [task('a'), task('b', { state: 'needs-input' })],
      paused: [],
    });
    expect(groups.map((g) => [g.key, g.tasks.map((t) => t.id)])).toEqual([
      ['needs-input', ['b']],
      ['running', ['a']],
    ]);
  });
});

describe('task labels', () => {
  it('names the project, and the task unless it is the Default one', () => {
    expect(taskScopeLabel(task('a'), projects)).toBe('RPG');
    expect(taskScopeLabel(task('a', { taskId: 'rpg:combat' }), projects)).toBe('RPG / Combat');
    expect(taskScopeLabel(task('a', { projectId: 'gone', taskId: 'gone:default' }), projects)).toBe('gone');
  });

  it('adds the goal, what runs under it and a pause', () => {
    const description = taskDescription(
      task('a', {
        goal: { text: 'g', state: 'on', stoppedAt: 'x' },
        active: [{ id: 'c', title: 'child', kind: 'chat', status: 'running', updatedAt: '' }],
        pause: { sessionId: 'a', title: '', kind: 'chat', projectId: 'rpg', taskId: 'rpg:default', pausedAt: '', reason: 'restart', stopped: [] },
      }),
      projects,
    );
    expect(description).toBe('RPG · goal on hold · 1 running under it · stopped by a restart');
  });
});
