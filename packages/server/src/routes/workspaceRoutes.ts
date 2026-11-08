import {
  getRulesStore,
  purgeArtifactScopes,
  getWorkspaceRegistry,
  openKnowledgeBase,
  type DeletionResult,
  type ProjectChanges,
} from '@syndatis-agent/core/services';
import { Router, type Response } from 'express';

import type { ChatHistoryStore } from '../services/ChatHistoryStore.js';

import { requireAuth } from './auth.js';

/**
 * Projects and tasks: the user's own grouping of their sessions, and the
 * scopes the knowledge base is filed under. Mounted at /api/projects and
 * /api/tasks.
 *
 * Deleting is the operation with teeth, and it does two different things to
 * the two kinds of thing that hang off a project or task:
 *
 * - **Knowledge** filed under it is destroyed. That is what scoping it meant:
 *   working notes for a finished task have no life after the task. Its rules
 *   and artifacts go with it, for the same reason.
 * - **Sessions** filed under it are re-filed, never destroyed. They are the
 *   user's own conversations; a request to delete a grouping is not a request
 *   to burn the transcripts.
 *
 * The purge runs FIRST, and a failure aborts the deletion. Project and task
 * ids come from their names, so a project deleted while the knowledge engine
 * was down, then recreated under the same name, would inherit the previous
 * one's entries — better to refuse and let the user retry.
 */
export function createWorkspaceRouter(history: ChatHistoryStore): Router {
  const router = Router();
  router.use(requireAuth);

  const registry = () => getWorkspaceRegistry();
  const wantsArchived = (value: unknown): boolean => value === '1' || value === 'true';

  // ---- projects ------------------------------------------------------------

  router.get('/', (req, res) => {
    const includeArchived = wantsArchived(req.query.includeArchived);
    const reg = registry();
    reg.ensureDefaults();
    const projects = reg.listProjects({ includeArchived }).map((project) => ({
      ...project,
      tasks: reg.listTasks(project.id, { includeArchived }),
    }));
    res.status(200).json({ projects });
  });

  router.post('/', (req, res, next) => {
    try {
      const { name, description, defaultDirectory } = req.body ?? {};
      if (typeof name !== 'string' || !name.trim()) {
        res.status(400).json({ error: 'name is required.' });
        return;
      }
      const project = registry().createProject({
        name,
        description: optionalString(description),
        defaultDirectory: optionalString(defaultDirectory),
      });
      res.status(201).json({ project, tasks: registry().listTasks(project.id) });
    } catch (err) {
      next(err);
    }
  });

  router.patch('/:id', (req, res, next) => {
    try {
      const reg = registry();
      if (!reg.getProject(req.params.id)) {
        res.status(404).json({ error: `No project '${req.params.id}'.` });
        return;
      }
      res.status(200).json({ project: reg.updateProject(req.params.id, changes(req.body)) });
    } catch (err) {
      respond(res, err, next);
    }
  });

  router.delete('/:id', async (req, res, next) => {
    try {
      const reg = registry();
      const project = reg.getProject(req.params.id);
      if (!project) {
        res.status(404).json({ error: `No project '${req.params.id}'.` });
        return;
      }
      // Check what cannot be deleted BEFORE destroying anything: the purge
      // runs first, so a refusal discovered afterwards would have already
      // taken the knowledge with it.
      if (project.builtin) {
        res.status(409).json({
          error: `The ${project.name} project cannot be deleted — it is where unfiled sessions go.`,
        });
        return;
      }
      const doomed: DeletionResult = {
        projectIds: [project.id],
        taskIds: reg.listTasks(project.id, { includeArchived: true }).map((t) => t.id),
      };
      const purge = await purgeKnowledge(doomed, wantsArchived(req.query.force));
      if (!purge.ok) {
        res.status(503).json({ error: purge.error });
        return;
      }
      // Its rules go with it, before the registry entry, for the same reason
      // as the knowledge: a project recreated under the name would get them.
      const rulesDeleted = getRulesStore().removeProject(project.id);
      // Its artifacts (and its tasks'), likewise.
      const artifactsDeleted = await purgeArtifactScopes(doomed);
      const deleted = reg.deleteProject(project.id);
      // Its conversations move to where unfiled sessions live.
      const home = reg.resolveScope(undefined);
      const reassigned = await history.reassignScope(deleted, home);
      res.status(200).json({
        deleted,
        knowledgeDeleted: purge.deleted,
        rulesDeleted,
        artifactsDeleted,
        sessionsReassigned: reassigned,
        movedTo: home,
      });
    } catch (err) {
      respond(res, err, next);
    }
  });

  // ---- tasks of a project --------------------------------------------------

  router.get('/:id/tasks', (req, res) => {
    const reg = registry();
    if (!reg.getProject(req.params.id)) {
      res.status(404).json({ error: `No project '${req.params.id}'.` });
      return;
    }
    res.status(200).json({
      tasks: reg.listTasks(req.params.id, { includeArchived: wantsArchived(req.query.includeArchived) }),
    });
  });

  router.post('/:id/tasks', (req, res, next) => {
    try {
      const { name, description } = req.body ?? {};
      if (typeof name !== 'string' || !name.trim()) {
        res.status(400).json({ error: 'name is required.' });
        return;
      }
      const reg = registry();
      if (!reg.getProject(req.params.id)) {
        res.status(404).json({ error: `No project '${req.params.id}'.` });
        return;
      }
      const task = reg.createTask({
        projectId: req.params.id,
        name,
        description: optionalString(description),
      });
      res.status(201).json({ task });
    } catch (err) {
      respond(res, err, next);
    }
  });

  return router;
}

/** Task-level endpoints, addressed by task id. Mounted at /api/tasks. */
export function createTasksRouter(history: ChatHistoryStore): Router {
  const router = Router();
  router.use(requireAuth);
  const registry = () => getWorkspaceRegistry();

  router.patch('/:id', (req, res, next) => {
    try {
      const reg = registry();
      if (!reg.getTask(req.params.id)) {
        res.status(404).json({ error: `No task '${req.params.id}'.` });
        return;
      }
      res.status(200).json({ task: reg.updateTask(req.params.id, changes(req.body)) });
    } catch (err) {
      respond(res, err, next);
    }
  });

  router.delete('/:id', async (req, res, next) => {
    try {
      const reg = registry();
      const task = reg.getTask(req.params.id);
      if (!task) {
        res.status(404).json({ error: `No task '${req.params.id}'.` });
        return;
      }
      // As above: refuse before the purge, not after it.
      if (task.builtin) {
        res.status(409).json({
          error: `The ${task.name} task cannot be deleted — it is where a project's unfiled sessions go.`,
        });
        return;
      }
      const force = req.query.force === '1' || req.query.force === 'true';
      const purge = await purgeKnowledge({ projectIds: [], taskIds: [task.id] }, force);
      if (!purge.ok) {
        res.status(503).json({ error: purge.error });
        return;
      }
      const artifactsDeleted = await purgeArtifactScopes({ projectIds: [], taskIds: [task.id] });
      const deleted = reg.deleteTask(task.id);
      // The project keeps its conversations; they fall back to its Default task.
      const home = reg.resolveScope({ projectId: task.projectId });
      const reassigned = await history.reassignScope(deleted, home);
      res.status(200).json({
        deleted,
        knowledgeDeleted: purge.deleted,
        artifactsDeleted,
        sessionsReassigned: reassigned,
        movedTo: home,
      });
    } catch (err) {
      respond(res, err, next);
    }
  });

  return router;
}

// ---- helpers ---------------------------------------------------------------

type PurgeOutcome = { ok: true; deleted: number } | { ok: false; error: string };

/**
 * Destroy the knowledge filed under these scopes. A knowledge base that is
 * switched off has nothing to purge and does not block the deletion; one that
 * is configured but unreachable does, because its entries would outlive the
 * scope and resurface under a project of the same name.
 */
async function purgeKnowledge(target: DeletionResult, force: boolean): Promise<PurgeOutcome> {
  const access = await openKnowledgeBase();
  if (!access.kb) {
    if (force || !access.error) return { ok: true, deleted: 0 };
    return {
      ok: false,
      error:
        `The knowledge base is unavailable, so the knowledge filed under this could not be deleted ` +
        `(${access.error}). Nothing was removed — retry when it is reachable, or pass force=1 to ` +
        `delete the grouping and leave its knowledge behind.`,
    };
  }
  try {
    const { deleted } = await access.kb.purgeScopes({
      projectIds: target.projectIds,
      taskIds: target.taskIds,
    });
    return { ok: true, deleted };
  } catch (err) {
    if (force) return { ok: true, deleted: 0 };
    return {
      ok: false,
      error: `Could not delete the knowledge filed under this: ${err instanceof Error ? err.message : String(err)}`,
    };
  }
}

function optionalString(value: unknown): string | undefined {
  return typeof value === 'string' ? value : undefined;
}

export function changes(body: unknown): ProjectChanges {
  const raw = (body ?? {}) as Record<string, unknown>;
  if (raw.status !== undefined && !['planned', 'active', 'blocked', 'done'].includes(String(raw.status))) {
    throw new Error('status must be planned, active, blocked, or done.');
  }
  return {
    ...(typeof raw.name === 'string' ? { name: raw.name } : {}),
    ...(typeof raw.description === 'string' ? { description: raw.description } : {}),
    // Empty string is meaningful here: it clears the project's default directory.
    ...(typeof raw.defaultDirectory === 'string' ? { defaultDirectory: raw.defaultDirectory } : {}),
    ...(typeof raw.archived === 'boolean' ? { archived: raw.archived } : {}),
    ...(raw.status !== undefined ? { status: raw.status as ProjectChanges['status'] } : {}),
    ...(typeof raw.statusNote === 'string' ? { statusNote: raw.statusNote } : {}),
    ...(typeof raw.nextStep === 'string' ? { nextStep: raw.nextStep } : {}),
  };
}

/**
 * The registry's invariants (the General project cannot be deleted, a name is
 * required) are the caller's fault, not the server's: answer 409 rather than
 * letting them surface as a 500.
 */
function respond(res: Response, err: unknown, next: (e: unknown) => void): void {
  const message = err instanceof Error ? err.message : String(err);
  if (/cannot be (deleted|archived)|is required|must contain|status must/i.test(message)) {
    res.status(409).json({ error: message });
    return;
  }
  next(err);
}
