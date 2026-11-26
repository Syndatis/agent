/**
 * The Projects tab's shaping: what runs in each project now, the search, a
 * project's top-level sessions with what they started counted on them, and
 * their grouping by task.
 */
import type { WorkspaceActivity } from '@syndatis-agent/session-view';
import { describe, expect, it } from 'vitest';

import type { ProjectWithTasks, Task } from '../../src/lib/api';
import { filterProjects, liveCounts, projectSessionRows, shortPath, taskSections } from '../../src/mobile/MobileProjects';

const task = (projectId: string, slug: string, name: string, extra: Partial<Task> = {}): Task => ({
  id: `${projectId}:${slug}`, projectId, name, archived: false, builtin: slug === 'default', createdAt: '', updatedAt: '', ...extra,
});
const rpg: ProjectWithTasks = {
  id: 'rpg', name: 'RPG engine', description: 'A game', archived: false, builtin: false, createdAt: '', updatedAt: '',
  defaultDirectory: '/home/me/rpg',
  tasks: [task('rpg', 'default', 'Default'), task('rpg', 'combat', 'Combat'), task('rpg', 'audio', 'Audio'), task('rpg', 'old', 'Old', { archived: true })],
};
const session = (id: string, extra: Partial<WorkspaceActivity> = {}): WorkspaceActivity => ({
  id, kind: 'chat', title: id, projectId: 'rpg', taskId: 'rpg:default', status: 'idle', updatedAt: '2026-11-20 10:00:00', summary: '', ...extra,
});
const live = {
  running: [
    { id: 'a', title: 'a', kind: 'chat', projectId: 'rpg', taskId: 'rpg:combat', status: 'running', state: 'running' as const, lastActivityAt: '', summary: '', active: [] },
    { id: 'b', title: 'b', kind: 'codex', projectId: 'rpg', taskId: 'rpg:combat', status: 'waiting-input', state: 'needs-input' as const, lastActivityAt: '', summary: '', active: [] },
  ],
  paused: [
    { id: 'c', title: 'c', kind: 'chat', projectId: 'general', taskId: 'general:default', status: 'idle', state: 'paused' as const, lastActivityAt: '', summary: '', active: [] },
  ],
};

describe('liveCounts', () => {
  it('counts running, needing the user and paused per project and per task', () => {
    expect(liveCounts(live, 'projectId').get('rpg')).toEqual({ running: 1, needs: 1, paused: 0 });
    expect(liveCounts(live, 'projectId').get('general')).toEqual({ running: 0, needs: 0, paused: 1 });
    expect(liveCounts(live, 'taskId').get('rpg:combat')).toEqual({ running: 1, needs: 1, paused: 0 });
    expect(liveCounts(undefined, 'projectId').size).toBe(0);
  });
});

describe('filterProjects', () => {
  it('matches a project by its name, description or a task of it', () => {
    const general = { ...rpg, id: 'general', name: 'General', description: undefined, tasks: [task('general', 'default', 'Default')] };
    expect(filterProjects([general, rpg], 'combat').map((x) => x.id)).toEqual(['rpg']);
    expect(filterProjects([general, rpg], 'GAME').map((x) => x.id)).toEqual(['rpg']);
    expect(filterProjects([general, rpg], ' ').map((x) => x.id)).toEqual(['general', 'rpg']);
    // An archived task is not searched.
    expect(filterProjects([rpg], 'old')).toEqual([]);
  });
});

describe('projectSessionRows', () => {
  it('lists top-level sessions newest first, counts what each started and takes the live state', () => {
    const rows = projectSessionRows([
      session('old', { updatedAt: '2026-11-01 09:00:00', status: 'completed' }),
      session('a', { updatedAt: '2026-11-20T12:00:00Z', status: 'idle', projectDirectory: '/home/me/rpg/wt' }),
      session('a1', { parentSessionId: 'a' }),
      session('a2', { parentSessionId: 'a1' }),
      session('b', { updatedAt: '2026-11-20 11:00:00', kind: 'codex' }),
      // Started by a session filed elsewhere: top-level here.
      session('orphan', { updatedAt: '2026-11-19 11:00:00', parentSessionId: 'elsewhere' }),
    ], live);
    expect(rows.map((r) => r.id)).toEqual(['a', 'b', 'orphan', 'old']);
    expect(rows[0]).toMatchObject({ spawned: 2, status: 'running', directory: '/home/me/rpg/wt' });
    expect(rows[1]).toMatchObject({ spawned: 0, status: 'waiting-input', kind: 'codex' });
    expect(rows[3]).toMatchObject({ status: 'completed' });
  });

  it('keeps both sessions of a parent loop and names an untitled session by its kind', () => {
    const rows = projectSessionRows([
      session('x', { parentSessionId: 'y', title: '' }),
      session('y', { parentSessionId: 'x', kind: 'workflow' }),
      session('z', { title: '  ', kind: 'claude-code' }),
    ]);
    expect(rows.map((r) => r.id)).toEqual(['x', 'y', 'z']);
    expect(rows.map((r) => r.title)).toEqual(['Chat', 'y', 'Claude Code']);
  });
});

describe('taskSections', () => {
  it('puts the tasks with sessions first, most recent leading, then the rest in picker order', () => {
    const rows = projectSessionRows([
      session('c1', { taskId: 'rpg:combat', updatedAt: '2026-11-20 08:00:00' }),
      session('d1', { taskId: 'rpg:default', updatedAt: '2026-11-21 08:00:00' }),
      session('o1', { taskId: 'rpg:old', updatedAt: '2026-11-01 08:00:00' }),
      // Its task is gone from the listing: filed under Default.
      session('g1', { taskId: 'rpg:gone', updatedAt: '2026-11-02 08:00:00' }),
    ]);
    const sections = taskSections(rpg, rows);
    expect(sections.map((s) => [s.task.name, s.rows.map((r) => r.id)])).toEqual([
      ['Default', ['d1', 'g1']],
      ['Combat', ['c1']],
      ['Old', ['o1']],
      ['Audio', []],
    ]);
  });

  it('leaves out an archived task without sessions', () => {
    expect(taskSections(rpg, []).map((s) => s.task.name)).toEqual(['Default', 'Audio', 'Combat']);
  });
});

describe('shortPath', () => {
  it('keeps the last two parts of a long path', () => {
    expect(shortPath('/work/tools/project')).toBe('…/tools/project');
    expect(shortPath('/home/me')).toBe('/home/me');
  });
});
