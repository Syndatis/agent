/**
 * The Sessions view's project → task → session grouping.
 *
 * Every rule here decides whether one of the user's conversations is visible
 * at all, and the failure mode is silent: a session with nowhere to go simply
 * does not render, which reads as lost history rather than as a bug in the
 * tree. The fallbacks are what keep that from happening — an unscoped row
 * from before the feature existed, a task deleted out from under its
 * sessions, a projects fetch that failed on its own — so each of them is
 * pinned individually.
 */
import { describe, expect, it } from 'vitest';

import type { ProjectWithTasks, Task } from '../../src/api/types';
import { groupSessions, type ScopedSession } from '../../src/views/session-grouping';

function task(id: string, projectId: string, name: string, over: Partial<Task> = {}): Task {
  return {
    id,
    projectId,
    name,
    archived: false,
    builtin: false,
    createdAt: '2026-01-01T00:00:00.000Z',
    updatedAt: '2026-01-01T00:00:00.000Z',
    ...over,
  };
}

function project(
  id: string,
  name: string,
  tasks: Task[],
  over: Partial<ProjectWithTasks> = {},
): ProjectWithTasks {
  return {
    id,
    name,
    archived: false,
    builtin: false,
    createdAt: '2026-01-01T00:00:00.000Z',
    updatedAt: '2026-01-01T00:00:00.000Z',
    tasks: [task(`${id}:default`, id, 'Default', { builtin: true }), ...tasks],
    ...over,
  };
}

const general = (): ProjectWithTasks => project('general', 'General', [], { builtin: true });

function session(id: string, over: Partial<ScopedSession> = {}): ScopedSession {
  return { id, updatedAt: '2026-01-02T00:00:00.000Z', ...over };
}

/** Sessions of one task, by id, for terse assertions. */
function idsIn(
  tree: ReturnType<typeof groupSessions<ScopedSession>>,
  projectId: string,
  taskId: string,
): string[] {
  const node = tree.find((p) => p.project.id === projectId);
  return node?.tasks.find((t) => t.task.id === taskId)?.sessions.map((s) => s.id) ?? [];
}

describe('groupSessions', () => {
  it('files a session under the project and task it names', () => {
    const rpg = project('rpg', 'My RPG Engine', [task('rpg:combat', 'rpg', 'Combat')]);
    const tree = groupSessions([general(), rpg], [
      session('a', { projectId: 'rpg', taskId: 'rpg:combat' }),
    ]);

    expect(idsIn(tree, 'rpg', 'rpg:combat')).toEqual(['a']);
  });

  it('puts an unscoped session under General / Default', () => {
    // Every row predating the feature looks like this. Treating "no scope" as
    // "no home" would hide the entire back-catalogue.
    const tree = groupSessions([general(), project('rpg', 'My RPG Engine', [])], [
      session('a'),
      session('b', { projectId: '', taskId: '' }),
    ]);

    expect(idsIn(tree, 'general', 'general:default')).toEqual(['a', 'b']);
  });

  it('hides a session whose project is archived, rather than moving it', () => {
    // The distinction that matters: archived is not gone. Showing its
    // sessions under General would claim they had been re-filed.
    const old = project('old', 'Old Engine', [], { archived: true });
    const sessions = [session('a', { projectId: 'old', taskId: 'old:default' })];

    const hidden = groupSessions([general(), old], sessions);
    expect(hidden.map((p) => p.project.id)).toEqual(['general']);
    expect(idsIn(hidden, 'general', 'general:default')).toEqual([]);

    const shown = groupSessions([general(), old], sessions, { includeArchived: true });
    expect(idsIn(shown, 'old', 'old:default')).toEqual(['a']);
  });

  it('hides a session whose task is archived, and its project keeps the rest', () => {
    const rpg = project('rpg', 'My RPG Engine', [
      task('rpg:done', 'rpg', 'Finished', { archived: true }),
    ]);
    const sessions = [
      session('a', { projectId: 'rpg', taskId: 'rpg:done' }),
      session('b', { projectId: 'rpg', taskId: 'rpg:default' }),
    ];

    const tree = groupSessions([general(), rpg], sessions);
    expect(idsIn(tree, 'rpg', 'rpg:default')).toEqual(['b']);
    expect(tree.find((p) => p.project.id === 'rpg')!.sessionCount).toBe(1);
  });

  it("falls back to the project's Default when the named task is gone", () => {
    const rpg = project('rpg', 'My RPG Engine', []);
    const tree = groupSessions([general(), rpg], [
      session('a', { projectId: 'rpg', taskId: 'rpg:deleted-pr' }),
    ]);

    expect(idsIn(tree, 'rpg', 'rpg:default')).toEqual(['a']);
  });

  it('falls back to General / Default when the named project is gone', () => {
    const tree = groupSessions([general()], [
      session('a', { projectId: 'deleted', taskId: 'deleted:default' }),
    ]);

    expect(idsIn(tree, 'general', 'general:default')).toEqual(['a']);
  });

  it('invents General when the projects fetch returned nothing', () => {
    // The projects call is allowed to fail on its own. Losing it must not
    // also lose the sessions that were fetched successfully.
    const tree = groupSessions([], [session('a'), session('b', { projectId: 'rpg' })]);

    expect(tree.map((p) => p.project.id)).toEqual(['general']);
    expect(idsIn(tree, 'general', 'general:default')).toEqual(['a', 'b']);
  });

  it("invents a project's Default task when the fetch did not carry it", () => {
    // The server makes one for every project and refuses to remove it, so a
    // missing Default means a partial answer — not a task to file nothing in.
    const rpg = project('rpg', 'My RPG Engine', [], { tasks: [] });
    const tree = groupSessions([general(), rpg], [session('a', { projectId: 'rpg' })]);

    expect(idsIn(tree, 'rpg', 'rpg:default')).toEqual(['a']);
  });

  it('counts the sessions beneath each project and task', () => {
    const rpg = project('rpg', 'My RPG Engine', [task('rpg:combat', 'rpg', 'Combat')]);
    const tree = groupSessions([general(), rpg], [
      session('a', { projectId: 'rpg', taskId: 'rpg:combat' }),
      session('b', { projectId: 'rpg', taskId: 'rpg:combat' }),
      session('c', { projectId: 'rpg' }),
      session('d'),
    ]);

    const node = tree.find((p) => p.project.id === 'rpg')!;
    expect(node.sessionCount).toBe(3);
    expect(node.tasks.map((t) => [t.task.id, t.sessions.length])).toEqual([
      ['rpg:default', 1],
      ['rpg:combat', 2],
    ]);
    expect(tree.find((p) => p.project.id === 'general')!.sessionCount).toBe(1);
  });

  it('keeps an empty project and an empty task the user made deliberately', () => {
    const rpg = project('rpg', 'My RPG Engine', [task('rpg:combat', 'rpg', 'Combat')]);
    const tree = groupSessions([general(), rpg], []);

    expect(tree.map((p) => p.project.id)).toEqual(['general', 'rpg']);
    expect(tree[1].tasks.map((t) => t.task.id)).toEqual(['rpg:default', 'rpg:combat']);
    expect(tree[1].sessionCount).toBe(0);
  });

  it('orders General first, then projects by name', () => {
    const tree = groupSessions(
      [project('zebra', 'Zebra', []), project('alpha', 'Alpha', []), general()],
      [],
    );

    expect(tree.map((p) => p.project.name)).toEqual(['General', 'Alpha', 'Zebra']);
  });

  it('orders Default first within a project, then tasks by name', () => {
    const rpg = project('rpg', 'My RPG Engine', [
      task('rpg:z', 'rpg', 'Zoning'),
      task('rpg:a', 'rpg', 'Audio'),
    ]);
    const tree = groupSessions([general(), rpg], []);

    expect(tree[1].tasks.map((t) => t.task.name)).toEqual(['Default', 'Audio', 'Zoning']);
  });

  it('orders sessions newest first within a task', () => {
    const tree = groupSessions([general()], [
      session('old', { updatedAt: '2026-01-01T00:00:00.000Z' }),
      session('newest', { updatedAt: '2026-03-01T00:00:00.000Z' }),
      session('middle', { updatedAt: '2026-02-01T00:00:00.000Z' }),
    ]);

    expect(idsIn(tree, 'general', 'general:default')).toEqual(['newest', 'middle', 'old']);
  });

  it('sorts a session with no timestamp last, and ties by id', () => {
    // A stable order matters more than which end the undated row lands on:
    // rows that reshuffle on every ten-second poll move under the cursor.
    const tree = groupSessions([general()], [
      session('undated', { updatedAt: undefined }),
      session('b', { updatedAt: '2026-01-01T00:00:00.000Z' }),
      session('a', { updatedAt: '2026-01-01T00:00:00.000Z' }),
    ]);

    expect(idsIn(tree, 'general', 'general:default')).toEqual(['a', 'b', 'undated']);
  });
});
