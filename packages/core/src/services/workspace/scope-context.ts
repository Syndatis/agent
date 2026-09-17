/**
 * The project and task the current agent turn belongs to.
 *
 * The knowledge tools have to know it — a query sees global knowledge plus
 * its own project's and task's, and a write files itself somewhere. Threading
 * it through every tool signature would touch every plugin, so a session
 * publishes it once per turn through an AsyncLocalStorage, exactly as
 * `runWithWorkingDirectory` publishes the working directory. Subagents run
 * inside their parent's turn and inherit it.
 *
 * Outside any session (tests, direct tool use) there is no store, and the
 * knowledge base falls back to global scope alone.
 */
import { AsyncLocalStorage } from 'node:async_hooks';

import type { WorkspaceScope } from './types.js';

const store = new AsyncLocalStorage<WorkspaceScope>();

/** Run `fn` with `scope` as the knowledge scope of everything inside it. */
export function runWithWorkspaceScope<T>(scope: WorkspaceScope | undefined | null, fn: () => T): T {
  if (!scope?.projectId || !scope?.taskId) return fn();
  return store.run({ projectId: scope.projectId, taskId: scope.taskId }, fn);
}

/** The current turn's scope, or undefined outside a session. */
export function getWorkspaceScope(): WorkspaceScope | undefined {
  return store.getStore();
}
