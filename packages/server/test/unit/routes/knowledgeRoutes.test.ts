import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';

import { WorkspaceRegistry, setWorkspaceRegistry } from '@syndatis-agent/core/services';
import { ConsolidationStateStore, type DuplicateCluster } from '@syndatis-agent/core/services/knowledge/consolidation';
import express, { type RequestHandler } from 'express';
import request from 'supertest';
import type { Mock } from 'vitest';

import { createKnowledgeRouter, type KnowledgeRouterOptions } from '../../../src/routes/knowledgeRoutes.js';
import { errorHandler } from '../../../src/server/errorHandler.js';
import type { SweepOutcome, WeeklyOutcome } from '../../../src/services/KnowledgeConsolidation.js';

/**
 * The user's own view of their knowledge base, as opposed to an agent's: it
 * is not scope-filtered, because all of it is theirs. The other thing under
 * test here is the difference between "nothing on file" and "could not ask" —
 * they look identical in a tree and need opposite reactions.
 */
const kb = {
  scopeSummary: vi.fn(),
  topics: vi.fn(),
  query: vi.fn(),
  get: vi.fn(),
  relationsOf: vi.fn(),
  pendingConflicts: vi.fn(),
  update: vi.fn(),
  retire: vi.fn(),
  deleteEntry: vi.fn(),
  add: vi.fn(),
};
const openKnowledgeBase = vi.fn();
const health = { knowledgeHealth: vi.fn(), checkKnowledgeHealth: vi.fn() };
/** A refusal as the knowledge base throws one: its status on the error. */
const refusal = (status: number, message: string) => Object.assign(new Error(message), { status });

vi.mock('@syndatis-agent/core/services', async (importOriginal) => {
  const actual = await importOriginal<Record<string, unknown>>();
  return {
    ...actual,
    openKnowledgeBase: () => openKnowledgeBase(),
    knowledgeHealth: () => health.knowledgeHealth(),
    checkKnowledgeHealth: () => health.checkKnowledgeHealth(),
  };
});

let dir: string;
let registry: WorkspaceRegistry;

beforeEach(() => {
  dir = mkdtempSync(join(tmpdir(), 'knowledge-routes-'));
  registry = new WorkspaceRegistry(join(dir, 'workspace.json'));
  registry.ensureDefaults();
  setWorkspaceRegistry(registry);
  for (const fn of Object.values(kb)) fn.mockReset();
  openKnowledgeBase.mockReset().mockResolvedValue({ kb });
});

afterEach(() => {
  setWorkspaceRegistry(null);
  rmSync(dir, { recursive: true, force: true });
});

function buildApp(authenticated = true, options: KnowledgeRouterOptions = {}): express.Application {
  const app = express();
  app.use(express.json());
  const stubSession: RequestHandler = (req, _res, next) => {
    (req as unknown as { session: unknown }).session = authenticated ? { apiKey: 'k' } : {};
    next();
  };
  app.use(stubSession);
  app.use('/api/knowledge', createKnowledgeRouter(options));
  app.use(errorHandler);
  return app;
}

describe('knowledgeRoutes', () => {
  test('requires auth', async () => {
    expect((await request(buildApp(false)).get('/api/knowledge/topics')).status).toBe(401);
  });

  test('adds a guideline as the user, filed as a guideline with its keywords', async () => {
    kb.add.mockImplementation(async (input: Record<string, unknown>) => ({
      id: 'g1', ...input, status: 'active', version: 1, createdAt: 'now', updatedAt: 'now',
    }));
    const res = await request(buildApp()).post('/api/knowledge/guidelines').send({
      title: 'One correctness sample while iterating',
      guideline: 'Check one sample, not four, until the final version.',
      appliesTo: 'optimization, profiling',
      area: 'optimization',
      why: 'Exploratory runs spent hours on repeats.',
    });
    expect(res.status).toBe(201);
    expect(kb.add).toHaveBeenCalledWith(expect.objectContaining({
      scope: 'global', type: 'guideline', subtype: 'optimization', topic: 'optimization',
      tags: ['applies:optimization', 'applies:profiling'], origin: 'user', evidence: 'Exploratory runs spent hours on repeats.',
    }));
    expect(res.body.guideline).toMatchObject({ id: 'g1', appliesTo: ['optimization', 'profiling'], scope: 'global' });
  });

  test('a guideline needs its text, its keywords, and a scope id outside global', async () => {
    expect((await request(buildApp()).post('/api/knowledge/guidelines').send({ title: 't', guideline: 'g' })).status).toBe(400);
    expect((await request(buildApp()).post('/api/knowledge/guidelines').send({ title: 't', guideline: 'g', appliesTo: ['x'], scope: 'project' })).status).toBe(400);
    expect(kb.add).not.toHaveBeenCalled();
  });

  describe('when the engine is unreachable', () => {
    beforeEach(() => openKnowledgeBase.mockResolvedValue({ error: 'spawn grizabella-mcp ENOENT' }));

    test('status says so rather than failing', async () => {
      const res = await request(buildApp()).get('/api/knowledge/status');
      expect(res.status).toBe(200);
      expect(res.body).toEqual({ available: false, error: 'spawn grizabella-mcp ENOENT' });
    });

    test('every read answers 503 with the reason, never an empty list', async () => {
      for (const path of ['/scopes', '/topics', '/entries', '/entries/x', '/conflicts']) {
        const res = await request(buildApp()).get(`/api/knowledge${path}`);
        expect(res.status, path).toBe(503);
        expect(res.body.error, path).toMatch(/ENOENT/);
      }
    });
  });

  test('health answers without opening the base; a check is asked for on its own', async () => {
    const down = { state: 'search-down', since: '2026-12-21T03:22:00.000Z', error: 'Invalid range 0..0' };
    health.knowledgeHealth.mockReturnValue(down);
    health.checkKnowledgeHealth.mockResolvedValue({ state: 'ok' });
    const read = await request(buildApp()).get('/api/knowledge/health');
    expect(read.status).toBe(200);
    expect(read.body).toEqual(down);
    expect(health.checkKnowledgeHealth).not.toHaveBeenCalled();
    expect(openKnowledgeBase).not.toHaveBeenCalled();
    expect((await request(buildApp()).post('/api/knowledge/health/check')).body).toEqual({ state: 'ok' });
    expect((await request(buildApp(false)).get('/api/knowledge/health')).status).toBe(401);
  });

  describe('GET /scopes', () => {
    test('names each scope the way the user does, and flags orphans', async () => {
      const project = registry.createProject({ name: 'My RPG Engine' });
      const task = registry.createTask({ projectId: project.id, name: 'Combat' });
      kb.scopeSummary.mockResolvedValue([
        { scope: 'global', entries: 500, conflicts: 2, updatedAt: '2026-09-17T00:00:00Z' },
        { scope: 'project', scopeId: project.id, entries: 7, conflicts: 0, updatedAt: '2026-09-17T00:00:00Z' },
        { scope: 'task', scopeId: task.id, entries: 3, conflicts: 1, updatedAt: '2026-09-17T00:00:00Z' },
        { scope: 'task', scopeId: 'deleted:gone', entries: 4, conflicts: 0, updatedAt: '2026-09-16T00:00:00Z' },
      ]);

      const res = await request(buildApp()).get('/api/knowledge/scopes');
      expect(res.status).toBe(200);
      expect(res.body.scopes.map((s: { name: string; orphaned: boolean }) => [s.name, s.orphaned])).toEqual([
        ['Global', false],
        ['My RPG Engine', false],
        ['My RPG Engine / Combat', false],
        // Its task is gone but its entries are not — the reason to come here.
        ['deleted:gone', true],
      ]);
    });
  });

  describe('GET /topics', () => {
    test('narrows to one particular project or task', async () => {
      // Without the id, a project's topic list was the union of every
      // project's, and picking a foreign topic opened an empty branch.
      kb.topics.mockResolvedValue([]);
      await request(buildApp()).get('/api/knowledge/topics?scope=project&scopeId=my-rpg-engine');
      expect(kb.topics).toHaveBeenCalledWith(
        expect.objectContaining({ scope: 'project', scopeId: 'my-rpg-engine', includeAllScopes: true }),
      );
    });
  });

  describe('GET /entries', () => {
    test('sees every scope, because the base belongs to the user', async () => {
      kb.query.mockResolvedValue([]);
      await request(buildApp()).get('/api/knowledge/entries?scope=task&scopeId=general:pr-42&q=how%20does%20it');
      expect(kb.query).toHaveBeenCalledWith(
        expect.objectContaining({
          scope: 'task',
          scopeId: 'general:pr-42',
          text: 'how does it',
          includeAllScopes: true,
          includeSuperseded: false,
          limit: 200,
        }),
      );
    });

    test('ignores a scope it does not recognise instead of filtering by nonsense', async () => {
      kb.query.mockResolvedValue([]);
      await request(buildApp()).get('/api/knowledge/entries?scope=everything');
      expect(kb.query).toHaveBeenCalledWith(expect.objectContaining({ scope: undefined }));
    });

    test('superseded history is opt-in', async () => {
      kb.query.mockResolvedValue([]);
      await request(buildApp()).get('/api/knowledge/entries?includeSuperseded=1');
      expect(kb.query).toHaveBeenCalledWith(expect.objectContaining({ includeSuperseded: true }));
    });
  });

  describe('GET /entries/:id', () => {
    test('returns the entry with its history links', async () => {
      kb.get.mockResolvedValue({ id: 'e1', title: 'A claim' });
      kb.relationsOf.mockResolvedValue({ supersededBy: [], supersedes: ['old'], conflictsWith: [] });
      const res = await request(buildApp()).get('/api/knowledge/entries/e1');
      expect(res.status).toBe(200);
      expect(res.body).toMatchObject({ entry: { id: 'e1' }, relations: { supersedes: ['old'] } });
    });

    test('404s for an id that is not there', async () => {
      kb.get.mockResolvedValue(null);
      expect((await request(buildApp()).get('/api/knowledge/entries/ghost')).status).toBe(404);
    });
  });

  describe('PATCH /entries/:id', () => {
    test('re-files an entry into another scope, with the reason it keeps', async () => {
      kb.update.mockResolvedValue({ id: 'e1', scope: 'project', version: 2 });
      const res = await request(buildApp())
        .patch('/api/knowledge/entries/e1')
        .send({ scope: 'project', scopeId: 'my-rpg-engine', reason: 'only true in this engine' });
      expect(res.status).toBe(200);
      expect(kb.update).toHaveBeenCalledWith(
        'e1',
        { scope: 'project', scopeId: 'my-rpg-engine' },
        'only true in this engine',
        'user',
      );
    });

    test('demands a reason, because the old version is kept as history', async () => {
      const res = await request(buildApp()).patch('/api/knowledge/entries/e1').send({ title: 'new' });
      expect(res.status).toBe(400);
      expect(res.body.error).toMatch(/reason is required/);
      expect(kb.update).not.toHaveBeenCalled();
    });

    test('refuses a narrow scope with nothing to scope it to', async () => {
      const res = await request(buildApp())
        .patch('/api/knowledge/entries/e1')
        .send({ scope: 'task', reason: 'narrower' });
      expect(res.status).toBe(400);
      expect(res.body.error).toMatch(/scopeId is required/);
    });

    test('a superseded entry answers 409, not 500', async () => {
      kb.update.mockRejectedValue(refusal(409, 'Entry e1 is superseded by e2; update the current version instead.'));
      const res = await request(buildApp()).patch('/api/knowledge/entries/e1').send({ reason: 'fix' });
      expect(res.status).toBe(409);
    });

    test("the base's own refusals are the caller's mistake, its failures are not", async () => {
      vi.spyOn(console, 'error').mockImplementation(() => {});
      kb.update.mockRejectedValueOnce(refusal(400, 'content is required.'));
      const missing = await request(buildApp()).patch('/api/knowledge/entries/e1').send({ reason: 'fix' });
      expect([missing.status, missing.body.error]).toEqual([400, 'content is required.']);
      kb.update.mockRejectedValueOnce(refusal(404, "No knowledge entry 'e9'."));
      expect((await request(buildApp()).patch('/api/knowledge/entries/e9').send({ reason: 'fix' })).status).toBe(404);
      kb.update.mockRejectedValueOnce(new Error('engine connection reset'));
      const broken = await request(buildApp()).patch('/api/knowledge/entries/e1').send({ reason: 'fix' });
      expect([broken.status, broken.body.error]).toEqual([500, 'An internal server error occurred.']);
    });
  });

  describe('DELETE /entries/:id', () => {
    test('retires by default, keeping the entry as history', async () => {
      kb.retire.mockResolvedValue({ id: 'e1', status: 'superseded' });
      const res = await request(buildApp()).delete('/api/knowledge/entries/e1').send({ reason: 'no longer true' });
      expect(res.status).toBe(200);
      expect(kb.retire).toHaveBeenCalledWith('e1', 'no longer true');
      expect(kb.deleteEntry).not.toHaveBeenCalled();
    });

    test('retiring needs a reason', async () => {
      const res = await request(buildApp()).delete('/api/knowledge/entries/e1').send({});
      expect(res.status).toBe(400);
      expect(kb.retire).not.toHaveBeenCalled();
    });

    test('hard delete destroys it, and 404s when there was nothing there', async () => {
      kb.deleteEntry.mockResolvedValue(true);
      expect((await request(buildApp()).delete('/api/knowledge/entries/e1?hard=1')).status).toBe(200);
      expect(kb.retire).not.toHaveBeenCalled();
      kb.deleteEntry.mockResolvedValue(false);
      expect((await request(buildApp()).delete('/api/knowledge/entries/ghost?hard=1')).status).toBe(404);
    });
  });

  describe('near-duplicates and consolidation', () => {
    const cluster = (id: string, scope: DuplicateCluster['scope'], scopeId: string | undefined, reviewed = false): DuplicateCluster => ({
      id, scope, ...(scopeId ? { scopeId } : {}), reviewed, strongest: 0.9, foundAt: '2026-10-20T03:00:00Z',
      members: [], pairs: [],
    });
    let consolidation: {
      store: ConsolidationStateStore;
      busy: { sweeping: boolean; weekly: boolean };
      status: () => Record<string, unknown>;
      sweep: Mock<(trigger?: string) => Promise<SweepOutcome>>;
      runWeekly: Mock<(trigger?: string) => Promise<WeeklyOutcome>>;
    };

    beforeEach(() => {
      const project = registry.createProject({ name: 'My RPG Engine' });
      const store = new ConsolidationStateStore(join(dir, 'consolidation.json'));
      store.update((s) => {
        s.clusters = [cluster('d1', 'global', undefined), cluster('d2', 'project', project.id), cluster('d3', 'global', undefined, true)];
      });
      consolidation = {
        store,
        busy: { sweeping: false, weekly: false },
        status: () => ({ nightly: true, weekly: true }),
        sweep: vi.fn<(trigger?: string) => Promise<SweepOutcome>>(),
        runWeekly: vi.fn<(trigger?: string) => Promise<WeeklyOutcome>>(),
      };
    });

    test('lists the clusters awaiting review from the stored sweep, without asking the engine', async () => {
      const res = await request(buildApp(true, { consolidation })).get('/api/knowledge/duplicates');
      expect(res.status).toBe(200);
      expect(res.body.clusters.map((c: { id: string; name: string }) => [c.id, c.name])).toEqual([['d1', 'Global'], ['d2', 'My RPG Engine']]);
      expect(res.body).toMatchObject({ pending: 2, total: 3, consolidation: { nightly: true } });
      expect(openKnowledgeBase).not.toHaveBeenCalled();

      const all = await request(buildApp(true, { consolidation })).get('/api/knowledge/duplicates?all=1&scope=global');
      expect(all.body.clusters.map((c: { id: string }) => c.id)).toEqual(['d1', 'd3']);
    });

    test('counts them per scope next to the conflicts', async () => {
      kb.scopeSummary.mockResolvedValue([
        { scope: 'global', entries: 5, conflicts: 0, updatedAt: '2026-10-20T00:00:00Z' },
        { scope: 'project', scopeId: 'my-rpg-engine', entries: 2, conflicts: 0, updatedAt: '2026-10-20T00:00:00Z' },
      ]);
      const res = await request(buildApp(true, { consolidation })).get('/api/knowledge/scopes');
      expect(res.body.scopes.map((s: { duplicates: number }) => s.duplicates)).toEqual([1, 1]);
    });

    test('says so when the server has no consolidation', async () => {
      expect((await request(buildApp()).get('/api/knowledge/duplicates')).status).toBe(503);
      expect((await request(buildApp()).post('/api/knowledge/duplicates/sweep')).status).toBe(503);
    });

    test('a hand-triggered sweep: 409 while one runs, the reason when it cannot start, 202 once under way', async () => {
      consolidation.busy.sweeping = true;
      expect((await request(buildApp(true, { consolidation })).post('/api/knowledge/duplicates/sweep')).status).toBe(409);
      expect(consolidation.sweep).not.toHaveBeenCalled();
      consolidation.busy.sweeping = false;

      consolidation.sweep.mockResolvedValue({ status: 'unavailable', error: 'Knowledge base unavailable: ENOENT' });
      const down = await request(buildApp(true, { consolidation })).post('/api/knowledge/duplicates/sweep');
      expect([down.status, down.body.error]).toEqual([503, 'Knowledge base unavailable: ENOENT']);

      consolidation.sweep.mockReturnValue(new Promise(() => {}));
      expect((await request(buildApp(true, { consolidation })).post('/api/knowledge/duplicates/sweep')).status).toBe(202);
      expect(consolidation.sweep).toHaveBeenLastCalledWith('manual');
    });

    test('a hand-started weekly pass says why when there was nothing to start', async () => {
      consolidation.runWeekly.mockResolvedValue({ status: 'done', record: { startedAt: 'x', trigger: 'manual', runs: [], skipped: 'No cluster is awaiting review.' } });
      const res = await request(buildApp(true, { consolidation })).post('/api/knowledge/consolidation/run');
      expect(res.status).toBe(200);
      expect(res.body.record.skipped).toBe('No cluster is awaiting review.');
    });
  });
});
