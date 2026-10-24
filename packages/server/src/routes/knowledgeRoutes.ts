import { addGuideline } from '@syndatis-agent/core/plugins/builtin/knowledge-base/guidelines';
import {
  getWorkspaceRegistry,
  openKnowledgeBase,
  type KnowledgeScope,
} from '@syndatis-agent/core/services';
import { Router, type Response } from 'express';

import type { KnowledgeConsolidation } from '../services/KnowledgeConsolidation.js';

import { requireAuth } from './auth.js';

export interface KnowledgeRouterOptions {
  /** The scheduled consolidation behind `/duplicates`; those routes answer 503 without it. */
  consolidation?: Pick<KnowledgeConsolidation, 'store' | 'busy' | 'status' | 'sweep' | 'runWeekly'>;
}

/** How long a hand trigger waits to report a start that failed at once, before answering 202. */
const TRIGGER_SETTLE_MS = 1_500;

/**
 * Reading and curating the knowledge base directly. Mounted at /api/knowledge.
 *
 * Agents reach the base through their tools, under the scope of the session
 * they are running in — one project's knowledge never reaches another's
 * session. This is the other view: the USER's. They own all of it, so nothing
 * here is scope-filtered unless the caller asks for a scope, and the tree of
 * scopes is the natural way in.
 *
 * Every route answers 503 with a readable reason when the engine is not
 * reachable, rather than an empty list — "nothing on file" and "could not ask"
 * look identical in a UI and need different reactions from the user.
 */
export function createKnowledgeRouter(options: KnowledgeRouterOptions = {}): Router {
  const router = Router();
  router.use(requireAuth);
  const { consolidation } = options;

  /** Whether the engine is up, so a UI can say so before it renders nothing. */
  router.get('/status', async (_req, res, next) => {
    try {
      const { kb, error } = await openKnowledgeBase();
      res.status(200).json({ available: !!kb, ...(error ? { error } : {}) });
    } catch (err) {
      next(err);
    }
  });

  /**
   * The scopes that hold knowledge, named. The registry supplies the names —
   * a scope id alone ("my-rpg-engine:combat") is not what the user called it —
   * and a scope whose project or task has since been deleted still appears,
   * because its entries are still there and are exactly what someone would
   * come here to clean up.
   */
  router.get('/scopes', async (_req, res, next) => {
    try {
      const { kb, error } = await openKnowledgeBase();
      if (!kb) {
        res.status(503).json({ error: error ?? 'The knowledge base is not available.' });
        return;
      }
      const registry = getWorkspaceRegistry();
      const duplicates = new Map<string, number>();
      for (const c of consolidation?.store.load().clusters ?? []) {
        if (c.reviewed) continue;
        const key = `${c.scope}:${c.scopeId ?? ''}`;
        duplicates.set(key, (duplicates.get(key) ?? 0) + 1);
      }
      const scopes = (await kb.scopeSummary()).map((row) => ({
        ...row,
        duplicates: duplicates.get(`${row.scope}:${row.scopeId ?? ''}`) ?? 0,
        name: nameOf(registry, row.scope, row.scopeId),
        orphaned:
          row.scope === 'project'
            ? !registry.getProject(row.scopeId ?? '')
            : row.scope === 'task'
              ? !registry.getTask(row.scopeId ?? '')
              : false,
      }));
      res.status(200).json({ scopes });
    } catch (err) {
      next(err);
    }
  });

  router.get('/topics', async (req, res, next) => {
    try {
      const { kb, error } = await openKnowledgeBase();
      if (!kb) {
        res.status(503).json({ error: error ?? 'The knowledge base is not available.' });
        return;
      }
      const topics = await kb.topics({
        type: str(req.query.type),
        subtype: str(req.query.subtype),
        scope: scopeOf(req.query.scope),
        // Without this a project's topic list was the union of every
        // project's, and a foreign topic opened to an empty branch.
        scopeId: str(req.query.scopeId),
        includeAllScopes: true,
      });
      res.status(200).json({ topics });
    } catch (err) {
      next(err);
    }
  });

  router.get('/entries', async (req, res, next) => {
    try {
      const { kb, error } = await openKnowledgeBase();
      if (!kb) {
        res.status(503).json({ error: error ?? 'The knowledge base is not available.' });
        return;
      }
      const limit = Number.parseInt(String(req.query.limit ?? ''), 10);
      const entries = await kb.query({
        type: str(req.query.type),
        subtype: str(req.query.subtype),
        topic: str(req.query.topic),
        text: str(req.query.q),
        scope: scopeOf(req.query.scope),
        scopeId: str(req.query.scopeId),
        includeAllScopes: true,
        includeSuperseded: req.query.includeSuperseded === '1',
        limit: Number.isFinite(limit) && limit > 0 ? limit : 200,
      });
      res.status(200).json({ entries });
    } catch (err) {
      next(err);
    }
  });

  router.get('/entries/:id', async (req, res, next) => {
    try {
      const { kb, error } = await openKnowledgeBase();
      if (!kb) {
        res.status(503).json({ error: error ?? 'The knowledge base is not available.' });
        return;
      }
      const entry = await kb.get(req.params.id);
      if (!entry) {
        res.status(404).json({ error: `No knowledge entry '${req.params.id}'.` });
        return;
      }
      res.status(200).json({ entry, relations: await kb.relationsOf(req.params.id) });
    } catch (err) {
      next(err);
    }
  });

  router.get('/conflicts', async (_req, res, next) => {
    try {
      const { kb, error } = await openKnowledgeBase();
      if (!kb) {
        res.status(503).json({ error: error ?? 'The knowledge base is not available.' });
        return;
      }
      res.status(200).json({ entries: await kb.pendingConflicts() });
    } catch (err) {
      next(err);
    }
  });

  /**
   * The near-duplicate clusters the nightly sweep found, read from its state
   * file: no engine call. Clusters a consolidation run has been through are
   * left out unless `all=1`; `scope` / `scopeId` narrow the list.
   */
  router.get('/duplicates', (req, res) => {
    if (!consolidation) {
      res.status(503).json({ error: 'Consolidation is not set up on this server.' });
      return;
    }
    const state = consolidation.store.load();
    const registry = getWorkspaceRegistry();
    const scope = scopeOf(req.query.scope);
    const scopeId = str(req.query.scopeId);
    const clusters = state.clusters
      .filter((c) => req.query.all === '1' || !c.reviewed)
      .filter((c) => !scope || (c.scope === scope && (!scopeId || c.scopeId === scopeId)))
      .map((c) => ({ ...c, name: nameOf(registry, c.scope, c.scopeId) }));
    res.status(200).json({
      clusters,
      pending: state.clusters.filter((c) => !c.reviewed).length,
      total: state.clusters.length,
      consolidation: consolidation.status(),
    });
  });

  /** Sweep now rather than tonight: 202 once it is under way, 409 while one runs. */
  router.post('/duplicates/sweep', async (_req, res, next) => {
    if (!consolidation) {
      res.status(503).json({ error: 'Consolidation is not set up on this server.' });
      return;
    }
    if (consolidation.busy.sweeping) {
      res.status(409).json({ error: 'A sweep is already running.' });
      return;
    }
    let early;
    try {
      early = await settlesWithin(consolidation.sweep('manual'), TRIGGER_SETTLE_MS);
    } catch (err) {
      next(err);
      return;
    }
    if (!early) {
      res.status(202).json({ started: true });
    } else if (early.status === 'done') {
      res.status(200).json(early);
    } else if (early.status === 'busy') {
      res.status(409).json({ error: 'Another server sharing this knowledge base is sweeping it.' });
    } else {
      res.status(503).json({ error: early.error });
    }
  });

  /**
   * Start the weekly consolidation pass now, on the clusters awaiting review:
   * one workflow run per project or task they belong to, filed there. 202
   * once under way; 200 with the reason when there was nothing to start.
   */
  router.post('/consolidation/run', async (_req, res, next) => {
    if (!consolidation) {
      res.status(503).json({ error: 'Consolidation is not set up on this server.' });
      return;
    }
    if (consolidation.busy.weekly) {
      res.status(409).json({ error: 'A consolidation pass is already running.' });
      return;
    }
    let early;
    try {
      early = await settlesWithin(consolidation.runWeekly('manual'), TRIGGER_SETTLE_MS);
    } catch (err) {
      next(err);
      return;
    }
    if (!early) {
      res.status(202).json({ started: true });
    } else if (early.status === 'done') {
      res.status(200).json(early);
    } else if (early.status === 'busy') {
      res.status(409).json({ error: 'Another server sharing this knowledge base is running a pass.' });
    } else {
      res.status(503).json({ error: early.error });
    }
  });

  /**
   * Correct an entry, or re-file it into another scope. Versioned like every
   * other correction: the old text stays on file as history, which is why a
   * reason is required rather than optional.
   */
  /**
   * Add a guideline: a standing instruction appended to the delegations it
   * fits. Body: { title, guideline, appliesTo (array or comma-separated),
   * area?, scope ('global' default | 'project' | 'task'), scopeId (for
   * project/task), why? }. Agents add them with `guideline_add`.
   */
  router.post('/guidelines', async (req, res, next) => {
    try {
      const { kb, error } = await openKnowledgeBase();
      if (!kb) {
        res.status(503).json({ error: error ?? 'The knowledge base is not available.' });
        return;
      }
      const body = (req.body ?? {}) as Record<string, unknown>;
      const scope = scopeOf(body.scope) ?? 'global';
      if (scope !== 'global' && !str(body.scopeId)) {
        res.status(400).json({ error: `scopeId is required for ${scope} scope.` });
        return;
      }
      const appliesTo = Array.isArray(body.appliesTo)
        ? body.appliesTo.map(String)
        : typeof body.appliesTo === 'string' ? body.appliesTo.split(',') : [];
      if (!str(body.title) || !str(body.guideline) || appliesTo.every((k) => !k.trim())) {
        res.status(400).json({ error: 'title, guideline and appliesTo (the kinds of work it applies to) are required.' });
        return;
      }
      const guideline = await addGuideline(kb, {
        title: str(body.title)!,
        guideline: str(body.guideline)!,
        appliesTo,
        area: str(body.area),
        scope,
        scopeId: str(body.scopeId),
        why: str(body.why),
        origin: 'user',
      });
      res.status(201).json({ guideline });
    } catch (err) {
      respond(res, err, next);
    }
  });

  router.patch('/entries/:id', async (req, res, next) => {
    try {
      const { kb, error } = await openKnowledgeBase();
      if (!kb) {
        res.status(503).json({ error: error ?? 'The knowledge base is not available.' });
        return;
      }
      const body = (req.body ?? {}) as Record<string, unknown>;
      const reason = typeof body.reason === 'string' ? body.reason.trim() : '';
      if (!reason) {
        res.status(400).json({ error: 'reason is required — an entry keeps its history, and history needs a why.' });
        return;
      }
      const scope = scopeOf(body.scope);
      if (scope && scope !== 'global' && !str(body.scopeId)) {
        res.status(400).json({ error: `scopeId is required for ${scope} scope.` });
        return;
      }
      const entry = await kb.update(
        req.params.id,
        {
          ...(str(body.title) ? { title: str(body.title) } : {}),
          ...(str(body.content) ? { content: str(body.content) } : {}),
          ...(str(body.evidence) ? { evidence: str(body.evidence) } : {}),
          ...(str(body.type) ? { type: str(body.type) } : {}),
          ...(str(body.subtype) ? { subtype: str(body.subtype) } : {}),
          ...(str(body.topic) ? { topic: str(body.topic) } : {}),
          ...(scope ? { scope, scopeId: str(body.scopeId) } : {}),
        },
        reason,
        'user',
      );
      res.status(200).json({ entry });
    } catch (err) {
      respond(res, err, next);
    }
  });

  /**
   * Retire an entry (default) or destroy it.
   *
   * Retiring keeps it as superseded history, which is right when a claim
   * stopped being true. `?hard=1` removes it entirely, for something that
   * should never have been recorded at all.
   */
  router.delete('/entries/:id', async (req, res, next) => {
    try {
      const { kb, error } = await openKnowledgeBase();
      if (!kb) {
        res.status(503).json({ error: error ?? 'The knowledge base is not available.' });
        return;
      }
      if (req.query.hard === '1' || req.query.hard === 'true') {
        const removed = await kb.deleteEntry(req.params.id);
        if (!removed) {
          res.status(404).json({ error: `No knowledge entry '${req.params.id}'.` });
          return;
        }
        res.status(200).json({ deleted: true });
        return;
      }
      const reason = typeof (req.body ?? {}).reason === 'string' ? (req.body as { reason: string }).reason : '';
      if (!reason.trim()) {
        res.status(400).json({ error: 'reason is required to retire an entry.' });
        return;
      }
      res.status(200).json({ entry: await kb.retire(req.params.id, reason) });
    } catch (err) {
      respond(res, err, next);
    }
  });

  return router;
}

// ---- helpers ---------------------------------------------------------------

function str(value: unknown): string | undefined {
  return typeof value === 'string' && value.trim() ? value.trim() : undefined;
}

function scopeOf(value: unknown): KnowledgeScope | undefined {
  const v = str(value)?.toLowerCase();
  return v === 'global' || v === 'project' || v === 'task' ? v : undefined;
}

/** The promise's value if it settles within `ms`, else undefined (it carries on). */
async function settlesWithin<T>(promise: Promise<T>, ms: number): Promise<T | undefined> {
  let timer: NodeJS.Timeout | undefined;
  const late = new Promise<undefined>((resolve) => {
    timer = setTimeout(() => resolve(undefined), ms);
  });
  try {
    return await Promise.race([promise, late]);
  } finally {
    clearTimeout(timer);
  }
}

/** What the user calls this scope, rather than the id the entries carry. */
function nameOf(
  registry: ReturnType<typeof getWorkspaceRegistry>,
  scope: KnowledgeScope,
  scopeId: string | undefined,
): string {
  if (scope === 'global') return 'Global';
  if (!scopeId) return scope;
  if (scope === 'project') return registry.getProject(scopeId)?.name ?? scopeId;
  const task = registry.getTask(scopeId);
  if (!task) return scopeId;
  const project = registry.getProject(task.projectId);
  return project ? `${project.name} / ${task.name}` : task.name;
}

/** A caller's mistake (no such entry, a superseded one) is not a server fault. */
function respond(res: Response, err: unknown, next: (e: unknown) => void): void {
  const message = err instanceof Error ? err.message : String(err);
  if (/No knowledge entry/i.test(message)) {
    res.status(404).json({ error: message });
    return;
  }
  if (/is superseded|is required|must be one of/i.test(message)) {
    res.status(409).json({ error: message });
    return;
  }
  next(err);
}
