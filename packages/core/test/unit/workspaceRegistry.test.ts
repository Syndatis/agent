import { mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';

import { afterEach, beforeEach, describe, expect, it } from 'vitest';

import {
  DEFAULT_TASK_NAME,
  GENERAL_PROJECT_ID,
  WorkspaceRegistry,
  defaultTaskId,
  slugify,
} from '../../src/services/workspace/WorkspaceRegistry.js';

let dir: string;
let file: string;
let registry: WorkspaceRegistry;

beforeEach(() => {
  dir = mkdtempSync(join(tmpdir(), 'workspace-registry-'));
  file = join(dir, 'workspace.json');
  registry = new WorkspaceRegistry(file);
  registry.ensureDefaults();
});

afterEach(() => rmSync(dir, { recursive: true, force: true }));

describe('defaults', () => {
  it('starts with a General project holding a Default task', () => {
    const projects = registry.listProjects();
    expect(projects.map((p) => p.id)).toEqual([GENERAL_PROJECT_ID]);
    expect(projects[0].builtin).toBe(true);
    const tasks = registry.listTasks(GENERAL_PROJECT_ID);
    expect(tasks.map((t) => [t.id, t.name, t.builtin])).toEqual([
      [defaultTaskId(GENERAL_PROJECT_ID), DEFAULT_TASK_NAME, true],
    ]);
  });

  it('gives every new project its own Default task', () => {
    const project = registry.createProject({ name: 'My RPG Engine' });
    expect(project.id).toBe('my-rpg-engine');
    expect(registry.listTasks(project.id).map((t) => t.id)).toEqual([defaultTaskId('my-rpg-engine')]);
  });

  it('persists across instances, and re-reads what another wrote', () => {
    registry.createProject({ name: 'Alpha' });
    const second = new WorkspaceRegistry(file);
    expect(second.listProjects().map((p) => p.name)).toEqual(['General', 'Alpha']);
  });
});

describe('ids', () => {
  it('slugifies names and keeps them unique', () => {
    expect(slugify('My RPG Engine')).toBe('my-rpg-engine');
    expect(registry.createProject({ name: 'Notes' }).id).toBe('notes');
    expect(registry.createProject({ name: 'notes!' }).id).toBe('notes-2');
  });

  it('scopes task ids by project, so two projects may both have "review"', () => {
    const a = registry.createProject({ name: 'A' });
    const b = registry.createProject({ name: 'B' });
    expect(registry.createTask({ projectId: a.id, name: 'Review' }).id).toBe('a:review');
    expect(registry.createTask({ projectId: b.id, name: 'Review' }).id).toBe('b:review');
  });

  it('rejects a name with nothing to slugify', () => {
    expect(() => registry.createProject({ name: '  ' })).toThrow(/name/);
    expect(() => registry.createProject({ name: '///' })).toThrow(/letter or digit/);
  });
});

describe('archiving', () => {
  it('hides an archived project and task from the default listing, not from lookup', () => {
    const project = registry.createProject({ name: 'Old' });
    const task = registry.createTask({ projectId: project.id, name: 'Done' });
    registry.updateProject(project.id, { archived: true });
    registry.updateTask(task.id, { archived: true });

    expect(registry.listProjects().map((p) => p.id)).toEqual([GENERAL_PROJECT_ID]);
    expect(registry.listProjects({ includeArchived: true }).map((p) => p.id)).toContain(project.id);
    expect(registry.listTasks(project.id).map((t) => t.id)).toEqual([defaultTaskId(project.id)]);
    expect(registry.listTasks(project.id, { includeArchived: true })).toHaveLength(2);
    // Archiving is not deletion: the rows, and so the knowledge, are still there.
    expect(registry.getProject(project.id)?.archived).toBe(true);
    expect(registry.getTask(task.id)?.archived).toBe(true);
  });

  it('refuses to archive or delete the built-in project and task', () => {
    expect(() => registry.updateProject(GENERAL_PROJECT_ID, { archived: true })).toThrow(/cannot be archived/);
    expect(() => registry.deleteProject(GENERAL_PROJECT_ID)).toThrow(/cannot be deleted/);
    const def = defaultTaskId(GENERAL_PROJECT_ID);
    expect(() => registry.updateTask(def, { archived: true })).toThrow(/cannot be archived/);
    expect(() => registry.deleteTask(def)).toThrow(/cannot be deleted/);
  });
});

describe('deletion', () => {
  it('deleting a project takes its tasks, and reports every scope to purge', () => {
    const project = registry.createProject({ name: 'Gone' });
    const one = registry.createTask({ projectId: project.id, name: 'One' });
    const two = registry.createTask({ projectId: project.id, name: 'Two' });

    const result = registry.deleteProject(project.id);
    expect(result.projectIds).toEqual([project.id]);
    expect(result.taskIds.sort()).toEqual([defaultTaskId(project.id), one.id, two.id].sort());
    expect(registry.getProject(project.id)).toBeUndefined();
    expect(registry.getTask(one.id)).toBeUndefined();
    // The other project is untouched.
    expect(registry.listProjects().map((p) => p.id)).toEqual([GENERAL_PROJECT_ID]);
  });

  it('deleting a task reports just that task', () => {
    const task = registry.createTask({ projectId: GENERAL_PROJECT_ID, name: 'PR 42' });
    expect(registry.deleteTask(task.id)).toEqual({ projectIds: [], taskIds: [task.id] });
    expect(registry.getTask(task.id)).toBeUndefined();
  });
});

describe('default directory', () => {
  it('stores a project default directory on create and survives reload', () => {
    const project = registry.createProject({ name: 'Trellis', defaultDirectory: '/home/user/src/trellis.cpp' });
    expect(project.defaultDirectory).toBe('/home/user/src/trellis.cpp');
    const reloaded = new WorkspaceRegistry(file);
    expect(reloaded.getProject(project.id)?.defaultDirectory).toBe('/home/user/src/trellis.cpp');
  });

  it('updates and clears the directory (empty string means no default)', () => {
    const project = registry.createProject({ name: 'Repo' });
    expect(project.defaultDirectory).toBeUndefined();
    registry.updateProject(project.id, { defaultDirectory: '/srv/repo' });
    expect(registry.getProject(project.id)?.defaultDirectory).toBe('/srv/repo');
    // An empty string clears it rather than storing a useless empty path.
    registry.updateProject(project.id, { defaultDirectory: '' });
    expect(registry.getProject(project.id)?.defaultDirectory).toBeUndefined();
  });

  it('trims a hand-edited directory and drops a blank one', () => {
    writeFileSync(
      file,
      JSON.stringify({
        projects: [
          { id: 'a', name: 'A', defaultDirectory: '  /srv/a  ' },
          { id: 'b', name: 'B', defaultDirectory: '   ' },
        ],
        tasks: [],
      }),
    );
    const fresh = new WorkspaceRegistry(file);
    fresh.ensureDefaults();
    expect(fresh.getProject('a')?.defaultDirectory).toBe('/srv/a');
    expect(fresh.getProject('b')?.defaultDirectory).toBeUndefined();
  });
});

describe('resolveScope', () => {
  it('fills in General / Default when the session names nothing', () => {
    expect(registry.resolveScope(undefined)).toEqual({
      projectId: GENERAL_PROJECT_ID,
      taskId: defaultTaskId(GENERAL_PROJECT_ID),
    });
  });

  it('falls back instead of throwing when the task was deleted under the session', () => {
    // A session must still open after the user deletes the task it was filed
    // under — the alternative is a chat nobody can read.
    const project = registry.createProject({ name: 'Live' });
    const task = registry.createTask({ projectId: project.id, name: 'Temp' });
    registry.deleteTask(task.id);
    expect(registry.resolveScope({ projectId: project.id, taskId: task.id })).toEqual({
      projectId: project.id,
      taskId: defaultTaskId(project.id),
    });
    expect(registry.resolveScope({ projectId: 'nope', taskId: 'nope:nope' })).toEqual({
      projectId: GENERAL_PROJECT_ID,
      taskId: defaultTaskId(GENERAL_PROJECT_ID),
    });
  });

  it('will not pair a task with a project it does not belong to', () => {
    const a = registry.createProject({ name: 'A' });
    const b = registry.createProject({ name: 'B' });
    const bTask = registry.createTask({ projectId: b.id, name: 'Work' });
    expect(registry.resolveScope({ projectId: a.id, taskId: bTask.id })).toEqual({
      projectId: a.id,
      taskId: defaultTaskId(a.id),
    });
  });
});

describe('the file on disk', () => {
  it('is written atomically as readable JSON, with no temp file left behind', () => {
    registry.createProject({ name: 'Readable' });
    const parsed = JSON.parse(readFileSync(file, 'utf8'));
    expect(parsed.projects.map((p: { id: string }) => p.id)).toContain('readable');
    expect(readFileSync(file, 'utf8')).toContain('\n  "projects"');
  });

  it('survives a hand-edited file: unusable rows are dropped, not fatal', () => {
    writeFileSync(
      file,
      JSON.stringify({
        projects: [{ id: 'kept', name: 'Kept' }, { name: 'no id' }, 'nonsense'],
        tasks: [
          { id: 'kept:a', projectId: 'kept', name: 'A' },
          { id: 'orphan', projectId: 'gone', name: 'Orphan' },
        ],
      }),
    );
    const fresh = new WorkspaceRegistry(file);
    fresh.ensureDefaults();
    expect(fresh.listProjects().map((p) => p.id).sort()).toEqual([GENERAL_PROJECT_ID, 'kept']);
    // The orphan went with its missing project; the real task stayed.
    expect(fresh.listTasks('kept').map((t) => t.id).sort()).toEqual(['kept:a', 'kept:default']);
    expect(fresh.getTask('orphan')).toBeUndefined();
  });

  it('treats an absent file as an empty workspace', () => {
    const missing = new WorkspaceRegistry(join(dir, 'nothing-here.json'));
    expect(missing.ensureDefaults().projects.map((p) => p.id)).toEqual([GENERAL_PROJECT_ID]);
  });

  it('never writes over a file that does not parse, and keeps serving the last good registry', () => {
    registry.createProject({ name: 'My RPG Engine' });
    registry.createProject({ name: 'Llama Work' });
    const broken = readFileSync(file, 'utf8').replace(/\n\s*\]\s*,\s*\n\s*"tasks"/, ',\n  ],\n  "tasks"');
    expect(() => JSON.parse(broken)).toThrow();
    writeFileSync(file, broken);

    // The running registry keeps what it last read; a fresh one has General only.
    expect(registry.listProjects().map((p) => p.id).sort()).toEqual([GENERAL_PROJECT_ID, 'llama-work', 'my-rpg-engine']);
    const fresh = new WorkspaceRegistry(file);
    expect(fresh.ensureDefaults().projects.map((p) => p.id)).toEqual([GENERAL_PROJECT_ID]);
    expect(fresh.resolveScope(undefined)).toEqual({ projectId: GENERAL_PROJECT_ID, taskId: defaultTaskId(GENERAL_PROJECT_ID) });

    // Every change is refused, naming the file, and the file is left as it was.
    expect(() => registry.createProject({ name: 'Another' })).toThrow(/workspace\.json is not valid JSON/);
    expect(() => fresh.updateProject('my-rpg-engine', { name: 'x' })).toThrow(/not valid JSON/);
    expect(readFileSync(file, 'utf8')).toBe(broken);
  });

  it('picks up a hand edit made while it runs, and saves over it only with it included', () => {
    registry.createProject({ name: 'First' });
    const data = JSON.parse(readFileSync(file, 'utf8'));
    data.projects.push({ id: 'by-hand', name: 'By Hand' });
    writeFileSync(file, `${JSON.stringify(data, null, 2)}\n\n`);
    expect(registry.getProject('by-hand')?.name).toBe('By Hand');
    registry.createProject({ name: 'Second' });
    const ids = JSON.parse(readFileSync(file, 'utf8')).projects.map((p: { id: string }) => p.id);
    expect(ids).toEqual(expect.arrayContaining(['first', 'by-hand', 'second']));
  });
});

it('status notes survive reload and invalid status cannot change a project', () => {
  const project = registry.createProject({ name: 'Status example' });
  const task = registry.createTask({ projectId: project.id, name: 'Implement' });
  registry.updateProject(project.id, { status: 'active', statusNote: 'Implementation underway', nextStep: 'Run validation' });
  registry.updateTask(task.id, { status: 'blocked', statusNote: 'Needs review' });
  expect(() => registry.updateProject(project.id, { status: 'invalid' as never, name: 'Unexpected rename' })).toThrow('status must');
  const restored = new WorkspaceRegistry(file);
  expect(restored.getProject(project.id)).toMatchObject({ name: 'Status example', status: 'active', statusNote: 'Implementation underway', nextStep: 'Run validation' });
  expect(restored.getTask(task.id)?.status).toBe('blocked');
});

describe('findProject', () => {
  it('finds a project by id, else by name in any case, archived ones included', () => {
    const rpg = registry.createProject({ name: 'My RPG Engine' });
    expect(registry.findProject(rpg.id)?.id).toBe(rpg.id);
    expect(registry.findProject(' my rpg engine ')?.id).toBe(rpg.id);
    registry.updateProject(rpg.id, { archived: true });
    expect(registry.findProject('My RPG Engine')?.id).toBe(rpg.id);
    expect(registry.findProject('nothing-like-it')).toBeUndefined();
  });
});

describe('the restricted flag', () => {
  it('keeps restricted:true through normalise, create and update', () => {
    const created = registry.createProject({ name: 'Client', restricted: true });
    expect(created.restricted).toBe(true);
    // A hand-edited file keeps the flag when it is read back.
    const raw = JSON.parse(readFileSync(file, 'utf8'));
    raw.projects.find((p: { id: string }) => p.id === created.id).restricted = true;
    writeFileSync(file, JSON.stringify(raw));
    expect(new WorkspaceRegistry(file).getProject(created.id)?.restricted).toBe(true);
    // And an update can set it on a project that did not start restricted.
    const plain = registry.createProject({ name: 'Plain' });
    expect(plain.restricted).toBeUndefined();
    expect(registry.updateProject(plain.id, { restricted: true }).restricted).toBe(true);
    // `false` clears it: an `if (changes.restricted)` bug would leave it on.
    expect(registry.updateProject(plain.id, { restricted: false }).restricted).toBeUndefined();
  });
});
