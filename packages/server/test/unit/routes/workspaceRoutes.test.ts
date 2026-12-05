import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { dirname, join } from 'node:path';
import { fileURLToPath } from 'node:url';

import { RulesStore, WorkspaceRegistry, createArtifact, getRulesStore, listArtifacts, setRulesStore, setWorkspaceRegistry } from '@syndatis-agent/core/services';
import express, { type RequestHandler } from 'express';
import request from 'supertest';

import { createTasksRouter, createWorkspaceRouter, type ScopeDeletionOptions } from '../../../src/routes/workspaceRoutes.js';
import { errorHandler } from '../../../src/server/errorHandler.js';
import { DELETION_STEPS, ScopeDeletionJournal, type DeletionStep, type ScopeDeletionStores } from '../../../src/services/scope-deletion.js';

const SCRATCH = join(dirname(fileURLToPath(import.meta.url)), '../../../../../.synagent/scratch/fixes-bc');

/**
 * Deleting a project or task is the operation with teeth: it destroys the
 * knowledge scoped to it and RE-FILES its sessions. Both halves are asserted
 * here, and so is the refusal to delete when the knowledge could not be
 * purged — ids come from names, so a project recreated under the same name
 * would otherwise inherit the previous one's entries.
 */
const purgeScopes = vi.fn();
const openKnowledgeBase = vi.fn();

vi.mock('@syndatis-agent/core/services', async (importOriginal) => {
  const actual = await importOriginal<Record<string, unknown>>();
  return { ...actual, openKnowledgeBase: () => openKnowledgeBase() };
});

let dir: string;
let registry: WorkspaceRegistry;
let history: { reassignScope: ReturnType<typeof vi.fn>; setScope: ReturnType<typeof vi.fn> };

beforeEach(() => {
  mkdirSync(SCRATCH, { recursive: true });
  dir = mkdtempSync(join(SCRATCH, 'workspace-routes-'));
  registry = new WorkspaceRegistry(join(dir, 'workspace.json'));
  registry.ensureDefaults();
  setWorkspaceRegistry(registry);
  purgeScopes.mockReset().mockResolvedValue({ deleted: 3 });
  openKnowledgeBase.mockReset().mockResolvedValue({ kb: { purgeScopes } });
  history = { reassignScope: vi.fn().mockResolvedValue(2), setScope: vi.fn().mockResolvedValue(undefined) };
});

afterEach(() => {
  setWorkspaceRegistry(null);
  rmSync(dir, { recursive: true, force: true });
});

function buildApp(authenticated = true, options: ScopeDeletionOptions = {}, todos?: unknown): express.Application {
  const app = express();
  app.use(express.json());
  const stubSession: RequestHandler = (req, _res, next) => {
    (req as unknown as { session: unknown }).session = authenticated ? { apiKey: 'k' } : {};
    next();
  };
  app.use(stubSession);
  // One record of stopped deletions for both routers, in this test's own directory.
  const deletion = { journal: new ScopeDeletionJournal(join(dir, 'workspace-deletions.json')), ...options };
  app.use('/api/projects', createWorkspaceRouter(history as never, todos as never, deletion));
  app.use('/api/tasks', createTasksRouter(history as never, todos as never, deletion));
  app.use(errorHandler);
  return app;
}

describe('workspaceRoutes', () => {
  test('requires auth', async () => {
    expect((await request(buildApp(false)).get('/api/projects')).status).toBe(401);
  });

  describe('listing', () => {
    test('returns every project with its tasks, General first', async () => {
      registry.createProject({ name: 'My RPG Engine' });
      const res = await request(buildApp()).get('/api/projects');
      expect(res.status).toBe(200);
      expect(res.body.projects.map((p: { id: string }) => p.id)).toEqual(['general', 'my-rpg-engine']);
      expect(res.body.projects[1].tasks.map((t: { id: string }) => t.id)).toEqual(['my-rpg-engine:default']);
    });

    test('hides archived projects and tasks unless asked', async () => {
      const project = registry.createProject({ name: 'Old' });
      registry.updateProject(project.id, { archived: true });
      const plain = await request(buildApp()).get('/api/projects');
      expect(plain.body.projects.map((p: { id: string }) => p.id)).toEqual(['general']);
      const all = await request(buildApp()).get('/api/projects?includeArchived=1');
      expect(all.body.projects.map((p: { id: string }) => p.id)).toContain('old');
    });
  });

  describe('creating', () => {
    test('a project comes with its Default task', async () => {
      const res = await request(buildApp()).post('/api/projects').send({ name: 'Notes' });
      expect(res.status).toBe(201);
      expect(res.body.project).toMatchObject({ id: 'notes', name: 'Notes', builtin: false, archived: false });
      expect(res.body.tasks.map((t: { name: string }) => t.name)).toEqual(['Default']);
    });

    test('a task belongs to its project', async () => {
      const res = await request(buildApp()).post('/api/projects/general/tasks').send({ name: 'PR 42' });
      expect(res.status).toBe(201);
      expect(res.body.task).toMatchObject({ id: 'general:pr-42', projectId: 'general' });
    });

    test('rejects a nameless project and an unknown parent', async () => {
      expect((await request(buildApp()).post('/api/projects').send({})).status).toBe(400);
      expect((await request(buildApp()).post('/api/projects/nope/tasks').send({ name: 'x' })).status).toBe(404);
    });

    test('carries a default directory through creation', async () => {
      const res = await request(buildApp())
        .post('/api/projects')
        .send({ name: 'Renderer', defaultDirectory: '/work/renderer' });
      expect(res.status).toBe(201);
      expect(res.body.project.defaultDirectory).toBe('/work/renderer');
    });
  });

  describe('updating', () => {
    test('renames and archives', async () => {
      const task = registry.createTask({ projectId: 'general', name: 'Temp' });
      const renamed = await request(buildApp()).patch(`/api/tasks/${task.id}`).send({ name: 'Renamed' });
      expect(renamed.body.task).toMatchObject({ name: 'Renamed', archived: false });
      const archived = await request(buildApp()).patch(`/api/tasks/${task.id}`).send({ archived: true });
      expect(archived.body.task.archived).toBe(true);
    });

    test('a built-in cannot be archived, and says why', async () => {
      const res = await request(buildApp()).patch('/api/projects/general').send({ archived: true });
      expect(res.status).toBe(409);
      expect(res.body.error).toMatch(/cannot be archived/);
    });

    test('404s for what does not exist', async () => {
      expect((await request(buildApp()).patch('/api/projects/ghost').send({ name: 'x' })).status).toBe(404);
      expect((await request(buildApp()).patch('/api/tasks/ghost:task').send({ name: 'x' })).status).toBe(404);
    });

    test('sets and clears the restricted flag', async () => {
      const project = registry.createProject({ name: 'Client' });
      const restricted = await request(buildApp()).patch(`/api/projects/${project.id}`).send({ restricted: true });
      expect(restricted.body.project.restricted).toBe(true);
      // `false` clears it: an `if (changes.restricted)` bug would leave it on.
      const cleared = await request(buildApp()).patch(`/api/projects/${project.id}`).send({ restricted: false });
      expect(cleared.body.project.restricted).toBeFalsy();
    });

    test('sets and clears a project default directory', async () => {
      const project = registry.createProject({ name: 'Repo' });
      const set = await request(buildApp())
        .patch(`/api/projects/${project.id}`)
        .send({ defaultDirectory: '/srv/repo' });
      expect(set.body.project.defaultDirectory).toBe('/srv/repo');
      // Empty string is meaningful: it clears the default.
      const cleared = await request(buildApp())
        .patch(`/api/projects/${project.id}`)
        .send({ defaultDirectory: '' });
      expect(cleared.body.project.defaultDirectory).toBeUndefined();
    });
  });

  describe('deleting a task', () => {
    test('purges its knowledge and re-files its sessions', async () => {
      const task = registry.createTask({ projectId: 'general', name: 'Finished' });
      const res = await request(buildApp()).delete(`/api/tasks/${task.id}`);

      expect(res.status).toBe(200);
      expect(purgeScopes).toHaveBeenCalledWith({ projectIds: [], taskIds: [task.id] });
      expect(res.body).toMatchObject({
        knowledgeDeleted: 3,
        sessionsReassigned: 2,
        movedTo: { projectId: 'general', taskId: 'general:default' },
      });
      // The conversations moved to the project's Default task; they are not deleted.
      expect(history.reassignScope).toHaveBeenCalledWith(
        { projectIds: [], taskIds: [task.id] },
        { projectId: 'general', taskId: 'general:default' },
      );
      expect(registry.getTask(task.id)).toBeUndefined();
    });

    test('refuses a built-in task without purging anything first', async () => {
      // The purge runs before the delete, so the refusal has to come before
      // the purge — otherwise a deletion that cannot happen still destroys
      // the Default task's knowledge.
      const res = await request(buildApp()).delete('/api/tasks/general:default');
      expect(res.status).toBe(409);
      expect(purgeScopes).not.toHaveBeenCalled();
      expect(registry.getTask('general:default')).toBeDefined();
    });
  });

  describe('deleting a project', () => {
    test('takes its tasks, purges every scope, and moves its sessions to General', async () => {
      const project = registry.createProject({ name: 'Gone' });
      const task = registry.createTask({ projectId: project.id, name: 'Work' });

      const res = await request(buildApp()).delete(`/api/projects/${project.id}`);
      expect(res.status).toBe(200);
      const purged = purgeScopes.mock.calls[0][0] as { projectIds: string[]; taskIds: string[] };
      expect(purged.projectIds).toEqual([project.id]);
      expect(purged.taskIds.sort()).toEqual([`${project.id}:default`, task.id].sort());
      expect(res.body.movedTo).toEqual({ projectId: 'general', taskId: 'general:default' });
      // No TODO store on this router: nothing to remove, and the deletion goes through.
      expect(res.body.todosDeleted).toBe(0);
      expect(registry.getProject(project.id)).toBeUndefined();
      expect(registry.getTask(task.id)).toBeUndefined();
    });

    test("takes its rules, so a project recreated under the name starts clean", async () => {
      setRulesStore(new RulesStore(join(dir, 'rules.json')));
      try {
        const project = registry.createProject({ name: 'Gone' });
        getRulesStore().set({ scope: 'project', projectId: project.id }, { text: 'Only for Gone.' });
        getRulesStore().set({ scope: 'global' }, { text: 'Everywhere.' });
        const res = await request(buildApp()).delete(`/api/projects/${project.id}`);
        expect(res.body.rulesDeleted).toBe(1);
        expect(getRulesStore().list({ scope: 'project', projectId: project.id })).toEqual([]);
        expect(getRulesStore().list({ scope: 'global' })).toHaveLength(1);
      } finally {
        setRulesStore(null);
      }
    });

    test('takes its artifacts and its tasks\', and a deleted task takes only its own', async () => {
      const previous = process.env.SYNDATIS_ARTIFACTS_DIR;
      process.env.SYNDATIS_ARTIFACTS_DIR = join(dir, 'artifacts');
      try {
        const project = registry.createProject({ name: 'Gone' });
        const task = registry.createTask({ projectId: project.id, name: 'Work' });
        const other = registry.createTask({ projectId: project.id, name: 'Other' });
        await createArtifact({ name: 'Status', scope: 'project', workspace: { projectId: project.id, taskId: task.id } });
        await createArtifact({ name: 'Log', scope: 'task', workspace: { projectId: project.id, taskId: task.id } });
        await createArtifact({ name: 'Kept', scope: 'task', workspace: { projectId: project.id, taskId: other.id } });
        await createArtifact({ name: 'Shared', scope: 'global' });
        const taskGone = await request(buildApp()).delete(`/api/tasks/${task.id}`);
        expect(taskGone.body.artifactsDeleted).toBe(1);
        expect((await listArtifacts({ projectId: project.id })).map((h) => h.meta.id).sort()).toEqual([`project:${project.id}:status`, `task:${other.id}:kept`]);
        const res = await request(buildApp()).delete(`/api/projects/${project.id}`);
        expect(res.body.artifactsDeleted).toBe(2);
        expect((await listArtifacts()).map((h) => h.meta.id)).toEqual(['global:shared']);
      } finally {
        if (previous === undefined) delete process.env.SYNDATIS_ARTIFACTS_DIR;
        else process.env.SYNDATIS_ARTIFACTS_DIR = previous;
      }
    });

    test('refuses the General project without purging anything first', async () => {
      const res = await request(buildApp()).delete('/api/projects/general');
      expect(res.status).toBe(409);
      expect(purgeScopes).not.toHaveBeenCalled();
      expect(registry.getProject('general')).toBeDefined();
    });
  });

  describe('when the knowledge base cannot be purged', () => {
    test('nothing is deleted, and the answer says to retry or force', async () => {
      openKnowledgeBase.mockResolvedValue({ error: 'spawn grizabella-mcp ENOENT' });
      const task = registry.createTask({ projectId: 'general', name: 'Stuck' });

      const res = await request(buildApp()).delete(`/api/tasks/${task.id}`);
      expect(res.status).toBe(503);
      expect(res.body.reason).toBe('knowledge_unavailable');
      expect(res.body.error).toMatch(/could not be deleted.*ENOENT/s);
      expect(res.body.error).toMatch(/force=1/);
      // The grouping survives, so a retry can still do the whole job.
      expect(registry.getTask(task.id)).toBeDefined();
      expect(history.reassignScope).not.toHaveBeenCalled();
    });

    test('force deletes the grouping anyway, and reports no knowledge removed', async () => {
      openKnowledgeBase.mockResolvedValue({ error: 'unreachable' });
      const task = registry.createTask({ projectId: 'general', name: 'Forced' });

      const res = await request(buildApp()).delete(`/api/tasks/${task.id}?force=1`);
      expect(res.status).toBe(200);
      expect(res.body.knowledgeDeleted).toBe(0);
      expect(registry.getTask(task.id)).toBeUndefined();
    });

    test('a knowledge base that is switched off does not block a deletion', async () => {
      // Nothing was ever recorded, so there is nothing that could resurface.
      openKnowledgeBase.mockResolvedValue({});
      const task = registry.createTask({ projectId: 'general', name: 'No engine' });
      const res = await request(buildApp()).delete(`/api/tasks/${task.id}`);
      expect(res.status).toBe(200);
      expect(res.body.knowledgeDeleted).toBe(0);
    });

    test('a purge that throws is reported, not swallowed', async () => {
      purgeScopes.mockRejectedValue(new Error('graph tier down'));
      const task = registry.createTask({ projectId: 'general', name: 'Throws' });
      const res = await request(buildApp()).delete(`/api/tasks/${task.id}`);
      expect(res.status).toBe(503);
      expect(res.body.error).toMatch(/graph tier down/);
      expect(registry.getTask(task.id)).toBeDefined();
    });
  });

  describe('a deletion that stops part-way', () => {
    /** The real steps, with `step` failing the first `times` it is reached. */
    const failing = (step: DeletionStep, times = 1) => {
      let left = times;
      const reached: DeletionStep[] = [];
      const stores = (base: ScopeDeletionStores): ScopeDeletionStores => {
        const wrap = <T>(name: DeletionStep, run: () => Promise<T> | T): (() => Promise<T>) => async () => {
          reached.push(name);
          if (name === step && left > 0) { left -= 1; throw new Error(`${name} store is down`); }
          return run();
        };
        return {
          preflight: base.preflight,
          knowledge: wrap('knowledge', base.knowledge),
          ...(base.rules ? { rules: wrap('rules', base.rules) } : {}),
          artifacts: wrap('artifacts', base.artifacts),
          todos: wrap('todos', base.todos),
          registry: wrap('registry', base.registry),
          sessions: wrap('sessions', base.sessions),
        };
      };
      return { stores, reached };
    };
    const todos = () => ({
      addressFor: (base: string) => base,
      preflight: vi.fn().mockResolvedValue(undefined),
      purgeScopes: vi.fn().mockResolvedValue({ deleted: 2, purged: [], kept: [] }),
      scopesDeleted: vi.fn(),
    });
    const withRules = async (run: () => Promise<void>) => {
      setRulesStore(new RulesStore(join(dir, 'rules.json')));
      try { await run(); } finally { setRulesStore(null); }
    };

    test.each(DELETION_STEPS.map((step) => [step] as const))('a project: %s fails; the answer says what is gone, what failed and what is left; the same DELETE finishes', async (step) => {
      await withRules(async () => {
        const project = registry.createProject({ name: 'Half gone' });
        const task = registry.createTask({ projectId: project.id, name: 'Work' });
        getRulesStore().set({ scope: 'project', projectId: project.id }, { text: 'Only for Half gone.' });
        // What a second pass finds once the first has removed it: nothing.
        purgeScopes.mockReset().mockResolvedValueOnce({ deleted: 3 }).mockResolvedValue({ deleted: 0 });
        const store = todos();
        store.purgeScopes.mockResolvedValueOnce({ deleted: 2, purged: [], kept: [] }).mockResolvedValue({ deleted: 0, purged: [], kept: [] });
        const fault = failing(step);
        const refile = vi.fn().mockReturnValue(1);
        const app = buildApp(true, { stores: fault.stores, refile }, store);
        const at = DELETION_STEPS.indexOf(step);

        const res = await request(app).delete(`/api/projects/${project.id}`);
        // Nothing finished before the first step: the store is what is unavailable. After that, a partial deletion.
        expect(res.status).toBe(at === 0 ? 503 : 500);
        expect(res.body.partial).toBe(true);
        expect(res.body.deletion).toMatchObject({
          kind: 'project', id: project.id, attempts: 1,
          failed: { step, error: `${step} store is down` },
          notAttempted: DELETION_STEPS.slice(at + 1),
        });
        // What each finished step removed, by name; the steps after the failure were never reached.
        const removed: Record<DeletionStep, number> = { knowledge: 3, rules: 1, artifacts: 0, todos: 2, registry: 0, sessions: 2 };
        expect(res.body.deletion.completed).toEqual(DELETION_STEPS.slice(0, at).map((name) => ({ step: name, removed: removed[name] })));
        expect(fault.reached).toEqual(DELETION_STEPS.slice(0, at + 1));
        expect(res.body.error).toContain(`'Half gone' was only partly deleted`);
        expect(res.body.error).toContain(`failed: ${step} store is down`);
        expect(res.body.error).toContain('Send the same DELETE again to finish');
        if (at > 0) expect(res.body.error).toContain('Already removed and not recoverable: its knowledge (3)');
        else expect(res.body.error).toContain('Nothing had been removed yet');
        // The grouping is still there unless the registry step itself finished.
        const registryDone = at > DELETION_STEPS.indexOf('registry');
        expect(registry.getProject(project.id) === undefined).toBe(registryDone);
        expect(history.reassignScope).not.toHaveBeenCalled();
        expect(refile).not.toHaveBeenCalled();
        // On file and listed until it is finished.
        const pending = (await request(app).get('/api/projects/deletions')).body.pending;
        expect(pending).toMatchObject([{ kind: 'project', id: project.id, name: 'Half gone', attempts: 1, failed: { step } }]);
        const listed = (await request(app).get('/api/projects')).body.projects.find((p: { id: string }) => p.id === project.id);
        if (registryDone) expect(listed).toBeUndefined();
        else expect(listed.deletionPending).toMatchObject({ failed: { step }, notAttempted: DELETION_STEPS.slice(at + 1) });

        // The same DELETE finishes it, also when the registry entry is already gone.
        const again = await request(app).delete(`/api/projects/${project.id}`);
        expect(again.status).toBe(200);
        // The totals over both attempts: what the first removed is not forgotten.
        expect(again.body).toMatchObject({
          deleted: { projectIds: [project.id], taskIds: expect.arrayContaining([task.id, `${project.id}:default`]) },
          knowledgeDeleted: 3, rulesDeleted: 1, artifactsDeleted: 0, todosDeleted: 2, sessionsReassigned: 2,
          movedTo: { projectId: 'general', taskId: 'general:default' }, attempts: 2,
        });
        expect(registry.getProject(project.id)).toBeUndefined();
        expect(registry.getTask(task.id)).toBeUndefined();
        expect(getRulesStore().list({ scope: 'project', projectId: project.id })).toEqual([]);
        expect(history.reassignScope).toHaveBeenCalledTimes(1);
        expect(refile).toHaveBeenCalledWith(again.body.deleted, { projectId: 'general', taskId: 'general:default' });
        expect((await request(app).get('/api/projects/deletions')).body.pending).toEqual([]);
        // Finished: there is nothing left under that id to delete.
        expect((await request(app).delete(`/api/projects/${project.id}`)).status).toBe(404);
      });
    });

    test.each((['knowledge', 'artifacts', 'todos', 'registry', 'sessions'] as const).map((step) => [step] as const))('a task: %s fails, and the same DELETE finishes', async (step) => {
      const task = registry.createTask({ projectId: 'general', name: 'Half done' });
      purgeScopes.mockReset().mockResolvedValueOnce({ deleted: 3 }).mockResolvedValue({ deleted: 0 });
      const fault = failing(step);
      const app = buildApp(true, { stores: fault.stores }, todos());
      const steps = DELETION_STEPS.filter((name) => name !== 'rules');
      const at = steps.indexOf(step);

      const res = await request(app).delete(`/api/tasks/${task.id}`);
      expect(res.status).toBe(at === 0 ? 503 : 500);
      expect(res.body.deletion).toMatchObject({ kind: 'task', id: task.id, failed: { step }, notAttempted: DELETION_STEPS.slice(DELETION_STEPS.indexOf(step) + 1) });
      // A task has no rules of its own: that step removes nothing and never fails.
      expect(fault.reached).toEqual(steps.slice(0, at + 1));
      expect(registry.getTask(task.id) === undefined).toBe(at > steps.indexOf('registry'));
      expect((await request(app).get('/api/projects/deletions')).body.pending).toMatchObject([{ kind: 'task', id: task.id }]);

      const again = await request(app).delete(`/api/tasks/${task.id}`);
      expect(again.status).toBe(200);
      expect(again.body).toMatchObject({ knowledgeDeleted: 3, sessionsReassigned: 2, movedTo: { projectId: 'general', taskId: 'general:default' }, attempts: 2 });
      expect(again.body.rulesDeleted).toBeUndefined();
      expect(registry.getTask(task.id)).toBeUndefined();
      expect(history.reassignScope).toHaveBeenCalledTimes(1);
      expect((await request(app).get('/api/projects/deletions')).body.pending).toEqual([]);
    });

    test('a step that keeps failing keeps the deletion pending, and counts the attempts', async () => {
      const project = registry.createProject({ name: 'Stuck' });
      const app = buildApp(true, { stores: failing('artifacts', 2).stores }, todos());
      expect((await request(app).delete(`/api/projects/${project.id}`)).body.deletion.attempts).toBe(1);
      const second = await request(app).delete(`/api/projects/${project.id}`);
      expect(second.status).toBe(500);
      expect(second.body.deletion).toMatchObject({ attempts: 2, failed: { step: 'artifacts' }, completed: [{ step: 'knowledge', removed: 6 }, { step: 'rules', removed: 0 }] });
      expect(registry.getProject(project.id)).toBeDefined();
      expect((await request(app).delete(`/api/projects/${project.id}`)).body).toMatchObject({ knowledgeDeleted: 9, attempts: 3 });
    });

    test('a store that cannot do its part is found before anything is destroyed', async () => {
      // The TODO store cannot be opened.
      const project = registry.createProject({ name: 'Untouched' });
      const store = todos();
      store.preflight.mockRejectedValue(new Error('SQLITE_CANTOPEN: unable to open database file'));
      const app = buildApp(true, {}, store);
      const res = await request(app).delete(`/api/projects/${project.id}`);
      expect(res.status).toBe(503);
      expect(res.body.error).toMatch(/TODO store is unavailable.*SQLITE_CANTOPEN.*Nothing was removed/s);
      expect(res.body.reason).toBe('todos_unavailable');
      expect(res.body.partial).toBeUndefined();
      expect(store.preflight).toHaveBeenCalledWith([`project:${project.id}`, `task:${project.id}:default`]);
      expect(purgeScopes).not.toHaveBeenCalled();
      expect(store.purgeScopes).not.toHaveBeenCalled();
      expect(registry.getProject(project.id)).toBeDefined();
      expect((await request(app).get('/api/projects/deletions')).body.pending).toEqual([]);

      // The rules file does not parse: the store refuses every write.
      await withRules(async () => {
        writeFileSync(join(dir, 'rules.json'), '{ not json');
        const broken = await request(buildApp(true, {}, todos())).delete(`/api/projects/${project.id}`);
        expect(broken.status).toBe(503);
        expect(broken.body.error).toMatch(/rules file cannot be written.*Nothing was removed/s);
        expect(broken.body.reason).toBe('rules_unwritable');
        expect(purgeScopes).not.toHaveBeenCalled();
        expect(registry.getProject(project.id)).toBeDefined();
      });
    });

    /** A journal on the test's own file whose writes fail with a full disk while `full()` says so. */
    class FullDiskJournal extends ScopeDeletionJournal {
      puts = 0;
      constructor(path: string, private readonly full: (put: number) => boolean) { super(path); }
      override put(entry: Parameters<ScopeDeletionJournal['put']>[0]): void {
        this.puts += 1;
        if (this.full(this.puts)) throw Object.assign(new Error('ENOSPC: no space left on device, write'), { code: 'ENOSPC' });
        super.put(entry);
      }
    }
    const diskFull = (step: DeletionStep) => (base: ScopeDeletionStores): ScopeDeletionStores =>
      ({ ...base, [step]: async () => { throw Object.assign(new Error('SQLITE_FULL: database or disk is full'), { code: 'SQLITE_FULL' }); } });

    test('the disk fills: the TODO purge fails and so does the record of it; the answer still says what is gone, and the deletion is still on file', async () => {
      await withRules(async () => {
        const project = registry.createProject({ name: 'Full disk' });
        getRulesStore().set({ scope: 'project', projectId: project.id }, { text: 'Only for Full disk.' });
        purgeScopes.mockReset().mockResolvedValueOnce({ deleted: 3 }).mockResolvedValue({ deleted: 0 });
        const store = todos();
        // The record is written before the first step, while there is still room; nothing after that can be written.
        const journal = new FullDiskJournal(join(dir, 'workspace-deletions.json'), (put) => put > 1);
        const app = buildApp(true, { journal, stores: diskFull('todos') }, store);

        const res = await request(app).delete(`/api/projects/${project.id}`);
        // Not the bare 507 the error handler gives a full disk: the structured partial outcome.
        expect(res.status).toBe(500);
        expect(res.body.partial).toBe(true);
        expect(res.body.deletion).toMatchObject({
          kind: 'project', id: project.id, attempts: 1,
          completed: [{ step: 'knowledge', removed: 3 }, { step: 'rules', removed: 1 }, { step: 'artifacts', removed: 0 }],
          failed: { step: 'todos', error: 'SQLITE_FULL: database or disk is full' },
          notAttempted: ['registry', 'sessions'],
        });
        expect(res.body.recordError).toBe('ENOSPC: no space left on device, write');
        expect(res.body.error).toContain('Already removed and not recoverable: its knowledge (3), its rules (1), its artifacts (0)');
        expect(res.body.error).toContain('Removing its TODO lists failed: SQLITE_FULL: database or disk is full');
        expect(res.body.error).toContain('This outcome could not be recorded (ENOSPC: no space left on device, write)');
        expect(res.body.error).toContain('Send the same DELETE again to finish');
        // What was destroyed is destroyed, and the grouping is still there.
        expect(getRulesStore().list({ scope: 'project', projectId: project.id })).toEqual([]);
        expect(registry.getProject(project.id)).toBeDefined();
        expect(history.reassignScope).not.toHaveBeenCalled();

        // The record made before the first step survived: the deletion is listed, with what it could still say.
        const pending = (await request(app).get('/api/projects/deletions')).body.pending;
        expect(pending).toMatchObject([{ kind: 'project', id: project.id, name: 'Full disk', attempts: 1, completed: [], underWay: 'knowledge' }]);
        expect(pending[0].failed).toBeUndefined();
        const listed = (await request(app).get('/api/projects')).body.projects.find((p: { id: string }) => p.id === project.id);
        expect(listed.deletionPending).toMatchObject({ underWay: 'knowledge' });

        // Room again: the same DELETE finishes, and says its counts leave out what the first attempt could not record.
        const again = await request(buildApp(true, { journal: new ScopeDeletionJournal(join(dir, 'workspace-deletions.json')) }, store)).delete(`/api/projects/${project.id}`);
        expect(again.status).toBe(200);
        expect(again.body).toMatchObject({ knowledgeDeleted: 0, rulesDeleted: 0, todosDeleted: 2, sessionsReassigned: 2, attempts: 2, countsIncomplete: true });
        expect(again.body.recordError).toBeUndefined();
        expect(registry.getProject(project.id)).toBeUndefined();
        expect(store.scopesDeleted).toHaveBeenCalledWith(again.body.deleted);
        expect((await request(app).get('/api/projects/deletions')).body.pending).toEqual([]);
      });
    });

    test('a record that cannot be written at all refuses the deletion before anything is destroyed', async () => {
      await withRules(async () => {
        const project = registry.createProject({ name: 'No record' });
        getRulesStore().set({ scope: 'project', projectId: project.id }, { text: 'Only for No record.' });
        const store = todos();
        const reached: string[] = [];
        const journal = new FullDiskJournal(join(dir, 'workspace-deletions.json'), () => true);
        const watch = (base: ScopeDeletionStores): ScopeDeletionStores => Object.fromEntries(Object.entries(base).map(([name, run]) =>
          [name, name === 'preflight' ? run : (...args: unknown[]) => { reached.push(name); return (run as (...a: unknown[]) => unknown)(...args); }])) as unknown as ScopeDeletionStores;
        const res = await request(buildApp(true, { journal, stores: watch }, store)).delete(`/api/projects/${project.id}`);
        expect(res.status).toBe(503);
        expect(res.body.error).toMatch(/record of this deletion could not be written \(ENOSPC: no space left on device, write\), so it was not started\. Nothing was removed/);
        expect(res.body.partial).toBeUndefined();
        // No step ran: nothing of the project is gone.
        expect(reached).toEqual([]);
        expect(purgeScopes).not.toHaveBeenCalled();
        expect(store.purgeScopes).not.toHaveBeenCalled();
        expect(getRulesStore().list({ scope: 'project', projectId: project.id })).toHaveLength(1);
        expect(registry.getProject(project.id)).toBeDefined();
      });
    });

    test('the server stops between two steps: what was removed is on file, and the same DELETE carries on', async () => {
      const task = registry.createTask({ projectId: 'general', name: 'Cut off' });
      purgeScopes.mockReset().mockResolvedValueOnce({ deleted: 3 }).mockResolvedValue({ deleted: 0 });
      const store = todos();
      const file = join(dir, 'workspace-deletions.json');
      // The process dies during the TODO step: the step never returns, and nothing after it runs.
      const never = (base: ScopeDeletionStores): ScopeDeletionStores => ({ ...base, todos: () => new Promise(() => undefined) });
      void request(buildApp(true, { stores: never }, store)).delete(`/api/tasks/${task.id}`).then(() => undefined, () => undefined);
      const journal = new ScopeDeletionJournal(file);
      await vi.waitFor(() => expect(journal.get('task', task.id)?.underWay).toBe('todos'));
      // What a restarted server reads: the steps that finished, with their counts, and the step that was under way.
      expect(journal.get('task', task.id)).toMatchObject({
        kind: 'task', id: task.id, name: 'Cut off', attempts: 1,
        completed: { knowledge: 3, rules: 0, artifacts: 0 }, underWay: 'todos', notAttempted: ['registry', 'sessions'],
      });
      expect(journal.get('task', task.id)!.failed).toBeUndefined();
      expect(registry.getTask(task.id)).toBeDefined();

      const app = buildApp(true, {}, store);
      expect((await request(app).get('/api/projects/deletions')).body.pending).toMatchObject([{ kind: 'task', id: task.id, underWay: 'todos', completed: [{ step: 'knowledge', removed: 3 }, { step: 'rules', removed: 0 }, { step: 'artifacts', removed: 0 }] }]);
      const again = await request(app).delete(`/api/tasks/${task.id}`);
      expect(again.status).toBe(200);
      // The totals keep what the cut-off attempt recorded.
      expect(again.body).toMatchObject({ knowledgeDeleted: 3, todosDeleted: 2, attempts: 2, countsIncomplete: true });
      expect(registry.getTask(task.id)).toBeUndefined();
      expect(journal.list()).toEqual([]);
    });

    test('a finished deletion whose record cannot be cleared says so, and is cleared by the same DELETE', async () => {
      const task = registry.createTask({ projectId: 'general', name: 'Sticky' });
      const file = join(dir, 'workspace-deletions.json');
      class Sticky extends ScopeDeletionJournal {
        override clear(): void { throw Object.assign(new Error('ENOSPC: no space left on device, write'), { code: 'ENOSPC' }); }
      }
      const res = await request(buildApp(true, { journal: new Sticky(file) }, todos())).delete(`/api/tasks/${task.id}`);
      expect(res.status).toBe(200);
      expect(res.body).toMatchObject({ knowledgeDeleted: 3, sessionsReassigned: 2, recordError: 'ENOSPC: no space left on device, write' });
      expect(registry.getTask(task.id)).toBeUndefined();
      const app = buildApp(true, {}, todos());
      expect((await request(app).get('/api/projects/deletions')).body.pending).toMatchObject([{ kind: 'task', id: task.id }]);
      expect((await request(app).delete(`/api/tasks/${task.id}`)).status).toBe(200);
      expect((await request(app).get('/api/projects/deletions')).body.pending).toEqual([]);
    });

    test('TODO lists kept for a surviving run are reported, not counted as deleted', async () => {
      const project = registry.createProject({ name: 'Bound' });
      const store = todos();
      const kept = [{ list: `project:${project.id}`, at: '2026-11-15T18:00:00.000Z', neededBy: ['run-live'] }];
      store.purgeScopes.mockResolvedValue({ deleted: 1, purged: [`task:${project.id}:default`], kept });
      const res = await request(buildApp(true, {}, store)).delete(`/api/projects/${project.id}`);
      expect(res.status).toBe(200);
      expect(res.body).toMatchObject({ todosDeleted: 1, todosKept: kept });
    });
  });

  describe('a caller\'s mistake is a 4xx with the registry\'s reason', () => {
    test('a project name with no letter or digit answers 400, as a task name does', async () => {
      const project = await request(buildApp()).post('/api/projects').send({ name: '!!!' });
      expect(project.status).toBe(400);
      expect(project.body.error).toMatch(/must contain at least one ASCII letter or digit/);
      const task = await request(buildApp()).post('/api/projects/general/tasks').send({ name: '!!!' });
      expect(task.status).toBe(400);
    });

    test('an unknown status answers 400', async () => {
      const res = await request(buildApp()).patch('/api/projects/general').send({ status: 'sleeping' });
      expect(res.status).toBe(400);
      expect(res.body.error).toMatch(/status must be/);
    });
  });
});

