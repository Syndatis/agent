import { afterEach, beforeEach, describe, expect, test, vi } from 'vitest';

import type { ProjectWithTasks, Task } from '../../src/lib/api.js';
import {
  GENERAL_PROJECT_ID,
  defaultTaskId,
  generalFallback,
  normalizeScopeName,
  readRememberedScope,
  rememberScope,
  resolveScopeSelection,
  scopeForProject,
  scopeLabel,
  visibleProjects,
  visibleTasks,
} from '../../src/lib/workspace-scope.js';

function task(id: string, projectId: string, name: string, extra: Partial<Task> = {}): Task {
  return {
    id,
    projectId,
    name,
    archived: false,
    builtin: false,
    createdAt: '',
    updatedAt: '',
    ...extra,
  };
}

function project(
  id: string,
  name: string,
  tasks: Task[],
  extra: Partial<ProjectWithTasks> = {},
): ProjectWithTasks {
  return {
    id,
    name,
    archived: false,
    builtin: false,
    createdAt: '',
    updatedAt: '',
    tasks,
    ...extra,
  };
}

const general = project(
  GENERAL_PROJECT_ID,
  'General',
  [task(defaultTaskId(GENERAL_PROJECT_ID), GENERAL_PROJECT_ID, 'Default', { builtin: true })],
  { builtin: true },
);

const rpg = project('my-rpg-engine', 'My RPG Engine', [
  task('my-rpg-engine:default', 'my-rpg-engine', 'Default', { builtin: true }),
  task('my-rpg-engine:combat', 'my-rpg-engine', 'Combat'),
  task('my-rpg-engine:old', 'my-rpg-engine', 'Old', { archived: true }),
]);

function memoryStorage(): Storage {
  const values = new Map<string, string>();
  return {
    get length() { return values.size; },
    clear: () => values.clear(),
    getItem: (key) => values.get(key) ?? null,
    key: (index) => [...values.keys()][index] ?? null,
    removeItem: (key) => { values.delete(key); },
    setItem: (key, value) => { values.set(key, String(value)); },
  };
}

describe('resolveScopeSelection', () => {
  test('falls back to General / Default when nothing is remembered', () => {
    expect(resolveScopeSelection([general, rpg])).toEqual({
      projectId: GENERAL_PROJECT_ID,
      taskId: 'general:default',
    });
  });

  test('honours a remembered project and task', () => {
    expect(
      resolveScopeSelection([general, rpg], {
        projectId: 'my-rpg-engine',
        taskId: 'my-rpg-engine:combat',
      }),
    ).toEqual({ projectId: 'my-rpg-engine', taskId: 'my-rpg-engine:combat' });
  });

  test('a remembered project that was deleted falls back to General', () => {
    expect(resolveScopeSelection([general], { projectId: 'gone', taskId: 'gone:x' })).toEqual({
      projectId: GENERAL_PROJECT_ID,
      taskId: 'general:default',
    });
  });

  test('an archived project is not selectable', () => {
    const archived = project('shelved', 'Shelved', [], { archived: true });
    expect(resolveScopeSelection([general, archived], { projectId: 'shelved' })).toEqual({
      projectId: GENERAL_PROJECT_ID,
      taskId: 'general:default',
    });
  });

  test('an archived task falls back to the project Default', () => {
    expect(
      resolveScopeSelection([general, rpg], {
        projectId: 'my-rpg-engine',
        taskId: 'my-rpg-engine:old',
      }),
    ).toEqual({ projectId: 'my-rpg-engine', taskId: 'my-rpg-engine:default' });
  });

  test('a task belonging to another project is dropped, not carried across', () => {
    expect(
      resolveScopeSelection([general, rpg], {
        projectId: GENERAL_PROJECT_ID,
        taskId: 'my-rpg-engine:combat',
      }),
    ).toEqual({ projectId: GENERAL_PROJECT_ID, taskId: 'general:default' });
  });

  test('an empty listing still yields a usable scope', () => {
    expect(resolveScopeSelection([])).toEqual({
      projectId: GENERAL_PROJECT_ID,
      taskId: 'general:default',
    });
  });

  test('a listing without General picks its first project', () => {
    expect(resolveScopeSelection([rpg])).toEqual({
      projectId: 'my-rpg-engine',
      taskId: 'my-rpg-engine:default',
    });
  });
});

describe('visibleProjects / visibleTasks', () => {
  test('hides archived rows and puts the built-ins first', () => {
    const archived = project('shelved', 'Shelved', [], { archived: true });
    const zebra = project('zebra', 'Zebra', []);
    expect(visibleProjects([zebra, archived, rpg, general]).map((p) => p.id)).toEqual([
      GENERAL_PROJECT_ID,
      'my-rpg-engine',
      'zebra',
    ]);
    expect(visibleTasks(rpg).map((t) => t.name)).toEqual(['Default', 'Combat']);
  });

  test('an unknown project has no tasks rather than throwing', () => {
    expect(visibleTasks(undefined)).toEqual([]);
  });
});

describe('scopeForProject', () => {
  test('selects the new project and its Default task', () => {
    expect(scopeForProject(rpg)).toEqual({
      projectId: 'my-rpg-engine',
      taskId: 'my-rpg-engine:default',
    });
  });

  test('synthesizes the Default id when the response carried no tasks', () => {
    expect(scopeForProject(project('fresh', 'Fresh', []))).toEqual({
      projectId: 'fresh',
      taskId: 'fresh:default',
    });
  });
});

describe('scopeLabel', () => {
  test('names both halves', () => {
    expect(scopeLabel([general, rpg], { projectId: 'my-rpg-engine', taskId: 'my-rpg-engine:combat' }))
      .toBe('My RPG Engine / Combat');
  });

  test('a row predating the registry reads as General / Default', () => {
    expect(scopeLabel([general], {})).toBe('General / Default');
    // Even with no listing at all: General is built in and cannot be renamed.
    expect(scopeLabel([], {})).toBe('General / Default');
  });

  test('an id that names nothing is shown verbatim rather than relabelled', () => {
    expect(scopeLabel([general], { projectId: 'gone', taskId: 'gone:feature' })).toBe(
      'gone / gone:feature',
    );
  });

  test('a deleted task under a live project still reads Default only when it is one', () => {
    expect(scopeLabel([rpg], { projectId: 'my-rpg-engine', taskId: 'my-rpg-engine:default' })).toBe(
      'My RPG Engine / Default',
    );
    expect(scopeLabel([rpg], { projectId: 'my-rpg-engine', taskId: 'my-rpg-engine:gone' })).toBe(
      'My RPG Engine / my-rpg-engine:gone',
    );
  });
});

describe('normalizeScopeName', () => {
  test('trims, and refuses a cancel or a blank entry', () => {
    expect(normalizeScopeName('  My RPG Engine  ')).toBe('My RPG Engine');
    expect(normalizeScopeName(null)).toBeNull();
    expect(normalizeScopeName(undefined)).toBeNull();
    expect(normalizeScopeName('   ')).toBeNull();
  });
});

describe('remembering the last scope', () => {
  beforeEach(() => {
    vi.stubGlobal('localStorage', memoryStorage());
  });
  afterEach(() => {
    vi.unstubAllGlobals();
  });

  test('round-trips through localStorage', () => {
    rememberScope({ projectId: 'my-rpg-engine', taskId: 'my-rpg-engine:combat' });
    expect(readRememberedScope()).toEqual({
      projectId: 'my-rpg-engine',
      taskId: 'my-rpg-engine:combat',
    });
  });

  test('a storage that throws on use does not break the launcher', () => {
    // Node exposes a localStorage global whose methods are undefined unless
    // the process was started with --localstorage-file; the classic typeof
    // guard passes and the call then throws.
    vi.stubGlobal('localStorage', {} as Storage);
    expect(readRememberedScope()).toEqual({});
    expect(() => rememberScope({ projectId: 'x', taskId: 'x:default' })).not.toThrow();
  });
});

describe('generalFallback', () => {
  test('stands in for a listing the server could not serve', () => {
    const fallback = generalFallback();
    expect(resolveScopeSelection([fallback])).toEqual({
      projectId: GENERAL_PROJECT_ID,
      taskId: 'general:default',
    });
    expect(visibleTasks(fallback).map((t) => t.name)).toEqual(['Default']);
  });
});
