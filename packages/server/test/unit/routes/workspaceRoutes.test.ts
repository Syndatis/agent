import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';

import { RulesStore, WorkspaceRegistry, createArtifact, getRulesStore, listArtifacts, setRulesStore, setWorkspaceRegistry } from '@syndatis-agent/core/services';
import express, { type RequestHandler } from 'express';
import request from 'supertest';

import { createTasksRouter, createWorkspaceRouter } from '../../../src/routes/workspaceRoutes.js';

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
  dir = mkdtempSync(join(tmpdir(), 'workspace-routes-'));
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

function buildApp(authenticated = true): express.Application {
  const app = express();
  app.use(express.json());
  const stubSession: RequestHandler = (req, _res, next) => {
    (req as unknown as { session: unknown }).session = authenticated ? { apiKey: 'k' } : {};
    next();
  };
  app.use(stubSession);
  app.use('/api/projects', createWorkspaceRouter(history as never));
  app.use('/api/tasks', createTasksRouter(history as never));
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
        .send({ name: 'Trellis', defaultDirectory: '/home/dev/trellis.cpp' });
      expect(res.status).toBe(201);
      expect(res.body.project.defaultDirectory).toBe('/home/dev/trellis.cpp');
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
});
