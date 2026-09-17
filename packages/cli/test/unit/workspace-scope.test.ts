import { describe, expect, it } from 'vitest';

import type { ProjectWithTasks } from '../../src/lib/server-client';
import { resolveScopeFlags } from '../../src/lib/workspace-scope';

function project(id: string, name: string, tasks: Array<[string, string]>): ProjectWithTasks {
  return {
    id,
    name,
    archived: false,
    builtin: id === 'general',
    createdAt: '2026-01-01T00:00:00.000Z',
    updatedAt: '2026-01-01T00:00:00.000Z',
    tasks: tasks.map(([taskId, taskName]) => ({
      id: `${id}:${taskId}`,
      projectId: id,
      name: taskName,
      archived: false,
      builtin: taskId === 'default',
      createdAt: '2026-01-01T00:00:00.000Z',
      updatedAt: '2026-01-01T00:00:00.000Z',
    })),
  };
}

const registry: ProjectWithTasks[] = [
  project('general', 'General', [['default', 'Default']]),
  project('my-rpg-engine', 'My RPG Engine', [
    ['default', 'Default'],
    ['combat', 'Combat'],
  ]),
  project('side-quest', 'Side Quest', [
    ['default', 'Default'],
    ['combat', 'Combat'],
  ]),
];

describe('resolveScopeFlags', () => {
  it('sends nothing when neither flag is given, so the server keeps filing under General/Default', () => {
    expect(resolveScopeFlags(registry, {})).toEqual({});
    expect(resolveScopeFlags(registry, { project: '   ' })).toEqual({});
  });

  it('takes an exact id', () => {
    expect(resolveScopeFlags(registry, { project: 'my-rpg-engine' })).toEqual({
      projectId: 'my-rpg-engine',
    });
    expect(resolveScopeFlags(registry, { task: 'my-rpg-engine:combat' })).toEqual({
      projectId: 'my-rpg-engine',
      taskId: 'my-rpg-engine:combat',
    });
  });

  it('resolves a human-typed name whatever its case', () => {
    expect(resolveScopeFlags(registry, { project: 'my rpg ENGINE' })).toEqual({
      projectId: 'my-rpg-engine',
    });
    expect(resolveScopeFlags(registry, { project: 'MY-RPG-ENGINE' })).toEqual({
      projectId: 'my-rpg-engine',
    });
    expect(resolveScopeFlags(registry, { project: 'My RPG Engine', task: 'combat' })).toEqual({
      projectId: 'my-rpg-engine',
      taskId: 'my-rpg-engine:combat',
    });
  });

  it('derives the project from the task alone rather than asking for both', () => {
    expect(resolveScopeFlags(registry, { task: 'my-rpg-engine:combat' })).toEqual({
      projectId: 'my-rpg-engine',
      taskId: 'my-rpg-engine:combat',
    });
  });

  it('refuses a task name that several projects share instead of guessing one', () => {
    expect(() => resolveScopeFlags(registry, { task: 'Combat' })).toThrow(
      /matches more than one task: Combat \(my-rpg-engine:combat\), Combat \(side-quest:combat\)/,
    );
    // Naming the project disambiguates it.
    expect(resolveScopeFlags(registry, { project: 'side-quest', task: 'Combat' })).toEqual({
      projectId: 'side-quest',
      taskId: 'side-quest:combat',
    });
  });

  it('lists what is available when the name matches nothing', () => {
    expect(() => resolveScopeFlags(registry, { project: 'nope' })).toThrow(
      /unknown project 'nope'\. Available projects: General \(general\), My RPG Engine \(my-rpg-engine\), Side Quest \(side-quest\)/,
    );
    expect(() => resolveScopeFlags(registry, { project: 'general', task: 'combat' })).toThrow(
      /unknown task 'combat' in project 'General'\. Available tasks: Default \(general:default\)/,
    );
  });

  it('marks archived rows in the listing rather than hiding them from the message', () => {
    const archived: ProjectWithTasks[] = [
      { ...project('retired', 'Retired', [['default', 'Default']]), archived: true },
    ];
    expect(() => resolveScopeFlags(archived, { project: 'nope' })).toThrow(
      /Retired \(retired\) \[archived\]/,
    );
  });
});
