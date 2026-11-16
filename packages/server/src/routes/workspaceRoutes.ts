import {
  getRulesStore,
  purgeArtifactScopes,
  getWorkspaceRegistry,
  openKnowledgeBase,
  type DeletionResult,
  type ProjectChanges,
  type WorkspaceScope,
} from '@syndatis-agent/core/services';
import { Router, type Response } from 'express';

import type { ChatHistoryStore } from '../services/ChatHistoryStore.js';
import {
  deleteScope, DeletionRefused, partialDeletionBody, completedSteps, ScopeDeletionJournal,
  type PendingDeletion, type ScopeDeletionStores,
} from '../services/scope-deletion.js';
import { projectTodoList, taskTodoList, type TodoService } from '../services/TodoService.js';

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
 *   working notes for a finished task have no life after the task. Its rules,
 *   its artifacts and its TODO list (`todos`, when the server runs the TODO
 *   store) go with it, for the same reason.
 * - **Sessions** filed under it are re-filed, never destroyed. They are the
 *   user's own conversations; a request to delete a grouping is not a request
 *   to burn the transcripts.
 *
 * The purge runs FIRST. Project and task ids come from their names, so a
 * project deleted while the knowledge engine was down, then recreated under
 * the same name, would inherit the previous one's entries — better to refuse
 * and let the user retry.
 *
 * No transaction spans the stores, so the deletion is a sequence that can be
 * finished (services/scope-deletion.ts): every store is asked first whether
 * it can do its part, and a refusal there removes nothing; the deletion is
 * put on file before its first step; a step that fails later answers with
 * what is already gone, what failed and what was not attempted, the deletion
 * stays listed as pending (`deletionPending` on the project,
 * `GET /api/projects/deletions`), and the same DELETE again carries on,
 * including after the registry entry itself is gone. A record that could not
 * be updated with that outcome is named in the answer (`recordError`); the
 * outcome is in the answer all the same.
 */
export interface ScopeDeletionOptions {
  /** Re-file the loaded sessions of a deleted scope; the stored ones are re-filed through the history store. */
  refile?: (deleted: DeletionResult, home: WorkspaceScope) => number;
  /** Where pending deletions are kept (default: `~/.synagent/workspace-deletions.json`). */
  journal?: ScopeDeletionJournal;
  /** Wrap the steps of a deletion. Tests make a step fail here. */
  stores?: (stores: ScopeDeletionStores) => ScopeDeletionStores;
}

export function createWorkspaceRouter(history: ChatHistoryStore, todos?: TodoService, options: ScopeDeletionOptions = {}): Router {
  const router = Router();
  router.use(requireAuth);

  const registry = () => getWorkspaceRegistry();
  const wantsArchived = (value: unknown): boolean => value === '1' || value === 'true';
  const journal = options.journal ?? new ScopeDeletionJournal();

  // ---- projects ------------------------------------------------------------

  router.get('/', (req, res) => {
    const includeArchived = wantsArchived(req.query.includeArchived);
    const reg = registry();
    reg.ensureDefaults();
    const pending = journal.list();
    const stopped = (kind: PendingDeletion['kind'], id: string) => {
      const entry = pending.find((p) => p.kind === kind && p.id === id);
      return entry ? { deletionPending: pendingSummary(entry) } : {};
    };
    const projects = reg.listProjects({ includeArchived }).map((project) => ({
      ...project,
      ...stopped('project', project.id),
      tasks: reg.listTasks(project.id, { includeArchived }).map((task) => ({ ...task, ...stopped('task', task.id) })),
    }));
    res.status(200).json({ projects });
  });

  // Deletions that stopped part-way, including those whose registry entry is
  // already gone. The same DELETE again finishes one.
  router.get('/deletions', (_req, res) => {
    res.status(200).json({ pending: journal.list().map(pendingSummary) });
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
      // A deletion that stopped after the registry entry went is still finished from what is on file.
      const stopped = journal.get('project', req.params.id);
      if (!project && !stopped) {
        res.status(404).json({ error: `No project '${req.params.id}'.` });
        return;
      }
      // Check what cannot be deleted BEFORE destroying anything: the purge
      // runs first, so a refusal discovered afterwards would have already
      // taken the knowledge with it.
      if (project?.builtin) {
        res.status(409).json({
          error: `The ${project.name} project cannot be deleted — it is where unfiled sessions go.`,
        });
        return;
      }
      const id = project?.id ?? stopped!.id;
      const doomed: DeletionResult = project
        ? { projectIds: [project.id], taskIds: reg.listTasks(project.id, { includeArchived: true }).map((t) => t.id) }
        : stopped!.doomed;
      const force = wantsArchived(req.query.force);
      const stores = scopeStores({
        doomed, force, todos, history, options, resuming: !!stopped,
        // Its rules go with it, before the registry entry, for the same reason
        // as the knowledge: a project recreated under the name would get them.
        rules: () => getRulesStore().removeProject(id),
        registry: () => { if (reg.getProject(id)) reg.deleteProject(id); },
        // Its conversations move to where unfiled sessions live.
        home: () => reg.resolveScope(undefined),
      });
      await answerDeletion(res, { kind: 'project', id, name: project?.name ?? stopped!.name, doomed }, stores, journal);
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
export function createTasksRouter(history: ChatHistoryStore, todos?: TodoService, options: ScopeDeletionOptions = {}): Router {
  const router = Router();
  router.use(requireAuth);
  const registry = () => getWorkspaceRegistry();
  const journal = options.journal ?? new ScopeDeletionJournal();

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
      const stopped = journal.get('task', req.params.id);
      if (!task && !stopped) {
        res.status(404).json({ error: `No task '${req.params.id}'.` });
        return;
      }
      // As above: refuse before the purge, not after it.
      if (task?.builtin) {
        res.status(409).json({
          error: `The ${task.name} task cannot be deleted — it is where a project's unfiled sessions go.`,
        });
        return;
      }
      const id = task?.id ?? stopped!.id;
      const projectId = task?.projectId ?? id.slice(0, id.indexOf(':'));
      const doomed: DeletionResult = { projectIds: [], taskIds: [id] };
      const force = req.query.force === '1' || req.query.force === 'true';
      const stores = scopeStores({
        doomed, force, todos, history, options, resuming: !!stopped,
        registry: () => { if (reg.getTask(id)) reg.deleteTask(id); },
        // The project keeps its conversations; they fall back to its Default task.
        home: () => reg.resolveScope({ projectId }),
      });
      await answerDeletion(res, { kind: 'task', id, name: task?.name ?? stopped!.name, doomed }, stores, journal);
    } catch (err) {
      respond(res, err, next);
    }
  });

  return router;
}

// ---- helpers ---------------------------------------------------------------

/**
 * A pending deletion as a listing shows it. One with no `failed` is under
 * way, or its attempt ended without saying how (the server stopped during
 * `underWay`, or the outcome could not be recorded).
 */
function pendingSummary(entry: PendingDeletion) {
  return {
    kind: entry.kind, id: entry.id, name: entry.name, attempts: entry.attempts, startedAt: entry.startedAt,
    completed: completedSteps(entry),
    ...(entry.failed ? { failed: entry.failed } : { underWay: entry.underWay ?? null }),
    notAttempted: entry.notAttempted, todosKept: entry.todosKept,
  };
}

/**
 * The steps of one deletion, on the real stores.
 *
 * `preflight` asks each store whether it can do its part, before anything is
 * destroyed. The knowledge base: one that is switched off has nothing to
 * purge and does not block the deletion; one that is configured but
 * unreachable does, because its entries would outlive the scope and resurface
 * under a project of the same name (`force` leaves them behind). The rules
 * file: one that does not parse refuses every write. The TODO store: it must
 * open and read. Artifacts are plain directories and have no check of their
 * own. The deletion's own record is checked by being written, before the
 * first step (`deleteScope`).
 */
function scopeStores(input: {
  doomed: DeletionResult;
  force: boolean;
  todos?: TodoService;
  history: ChatHistoryStore;
  options: ScopeDeletionOptions;
  /** A deletion that stopped is being finished: something of it is already gone. */
  resuming: boolean;
  rules?: () => number;
  registry: () => void;
  home: () => WorkspaceScope;
}): ScopeDeletionStores {
  const { doomed, force, todos, history, options } = input;
  const untouched = input.resuming ? 'This attempt removed nothing' : 'Nothing was removed';
  const said = (err: unknown): string => err instanceof Error ? err.message : String(err);
  const stores: ScopeDeletionStores = {
    preflight: async () => {
      const access = await openKnowledgeBase();
      if (!access.kb && access.error && !force) {
        throw new DeletionRefused(
          `The knowledge base is unavailable, so the knowledge filed under this could not be deleted ` +
          `(${access.error}). ${untouched} — retry when it is reachable, or pass force=1 to ` +
          `delete the grouping and leave its knowledge behind.`);
      }
      if (input.rules) {
        // A project that cannot exist: the store reads its file for writing and changes nothing.
        try { getRulesStore().removeProject('\u0000preflight'); } catch (err) {
          throw new DeletionRefused(`The rules file cannot be written, so this project's rules could not be deleted (${said(err)}). ${untouched} — repair the file and retry.`);
        }
      }
      if (todos) {
        const lists = [...doomed.projectIds.map(projectTodoList), ...doomed.taskIds.map((id) => taskTodoList(id))].map((base) => todos.addressFor(base));
        try { await todos.preflight(lists); } catch (err) {
          throw new DeletionRefused(`The TODO store is unavailable, so the TODO lists filed under this could not be removed (${said(err)}). ${untouched} — retry when it can be opened.`);
        }
      }
    },
    knowledge: async () => {
      const access = await openKnowledgeBase();
      if (!access.kb) return 0;
      try {
        return (await access.kb.purgeScopes({ projectIds: doomed.projectIds, taskIds: doomed.taskIds })).deleted;
      } catch (err) {
        if (force) return 0;
        throw new Error(`Could not delete the knowledge filed under this: ${said(err)}`);
      }
    },
    ...(input.rules ? { rules: input.rules } : {}),
    // Its artifacts (and, for a project, its tasks').
    artifacts: () => purgeArtifactScopes(doomed),
    // Its TODO lists. Session lists stay with their sessions, which are
    // re-filed below. A list a surviving run is bound into is kept whole and
    // reported (`todosKept`); the name gets a new address.
    todos: async () => {
      const purge = todos ? await todos.purgeScopes(doomed) : { deleted: 0, kept: [] };
      return { deleted: purge.deleted, kept: purge.kept };
    },
    registry: () => {
      input.registry();
      // No session resolves to these names any more: nothing is left to keep their lists from.
      todos?.scopesDeleted(doomed);
    },
    sessions: async () => {
      const home = input.home();
      const reassigned = await history.reassignScope(doomed, home);
      // The loaded sessions follow the stored ones, so their next turn is
      // not still filed under a name a new project may take.
      options.refile?.(doomed, home);
      return { reassigned, movedTo: home };
    },
  };
  return options.stores ? options.stores(stores) : stores;
}

/** Run a deletion and answer: 200 with the totals, a refusal with nothing removed, or what a stopped deletion left. */
async function answerDeletion(
  res: Response,
  target: { kind: PendingDeletion['kind']; id: string; name: string; doomed: DeletionResult },
  stores: ScopeDeletionStores,
  journal: ScopeDeletionJournal,
): Promise<void> {
  let outcome;
  try {
    outcome = await deleteScope(target, stores, journal);
  } catch (err) {
    if (!(err instanceof DeletionRefused)) throw err;
    res.status(err.status).json({ error: err.message });
    return;
  }
  if (!outcome.ok) {
    // Nothing finished before the failure: the store is what is unavailable.
    res.status(completedSteps(outcome.pending).length ? 500 : 503).json(partialDeletionBody(outcome.pending, outcome.journalError));
    return;
  }
  res.status(200).json({
    deleted: target.doomed,
    knowledgeDeleted: outcome.counts.knowledge,
    ...(target.kind === 'project' ? { rulesDeleted: outcome.counts.rules } : {}),
    artifactsDeleted: outcome.counts.artifacts,
    todosDeleted: outcome.counts.todos,
    ...(outcome.todosKept.length ? { todosKept: outcome.todosKept } : {}),
    sessionsReassigned: outcome.counts.sessions,
    movedTo: outcome.movedTo,
    ...(outcome.attempts > 1 ? { attempts: outcome.attempts } : {}),
    // An earlier attempt ended without its outcome on file: what it removed past its last record is not in these counts.
    ...(outcome.countsIncomplete ? { countsIncomplete: true } : {}),
    // Finished, but still listed as pending until the same DELETE is sent once more.
    ...(outcome.journalError ? { recordError: outcome.journalError } : {}),
  });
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
