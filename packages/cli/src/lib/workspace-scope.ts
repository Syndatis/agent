/**
 * Turning `--project` / `--task` into the ids a session is filed under.
 *
 * A DIRECTORY IS NOT A PROJECT. `--project-folder` says where the work
 * happens; these say what body of work it belongs to. Nothing here ever looks
 * at the working directory, and nothing derives one from the other — several
 * projects share a checkout and one project spans several.
 *
 * Resolution is pure so the terminal can answer "which project did you mean?"
 * off one listing: the caller fetches the registry once, including archived
 * rows, because filing a session into an archived project is legal (archiving
 * only hides it from the default view).
 */

import type { ProjectWithTasks, Task } from '@syndatis-agent/api-client';

export interface ScopeFlags {
  project?: string;
  task?: string;
}

/**
 * What goes on the creation payload. Both fields stay absent when neither flag
 * was given, so the server keeps filing the session under General / Default
 * exactly as it did before the flags existed.
 */
export interface ResolvedScope {
  projectId?: string;
  taskId?: string;
}

interface Named {
  id: string;
  name: string;
  archived?: boolean;
}

export function resolveScopeFlags(
  projects: ProjectWithTasks[],
  flags: ScopeFlags,
): ResolvedScope {
  const wantsProject = nonEmpty(flags.project);
  const wantsTask = nonEmpty(flags.task);
  if (!wantsProject && !wantsTask) return {};

  const project = wantsProject ? resolveProject(projects, wantsProject) : undefined;
  if (!wantsTask) return { projectId: project!.id };

  // A task id carries its project (`<projectId>:<slug>`), and a task named
  // inside one project is unambiguous there — so `--task` alone is enough to
  // name both, and the project it resolves to is the one that gets sent.
  const task = project
    ? resolveTask(project.tasks, wantsTask, `project '${project.name}'`)
    : resolveTask(
        projects.flatMap((p) => p.tasks),
        wantsTask,
        'any project',
      );
  return { projectId: task.projectId, taskId: task.id };
}

export function resolveProject(projects: ProjectWithTasks[], needle: string): ProjectWithTasks {
  const hits = match(projects, needle);
  if (hits.length === 1) return hits[0];
  if (hits.length > 1) throw new Error(ambiguous('project', needle, hits));
  throw new Error(
    `unknown project '${needle}'. Available projects: ${describe(projects)}`,
  );
}

export function resolveTask(tasks: Task[], needle: string, where: string): Task {
  const hits = match(tasks, needle);
  if (hits.length === 1) return hits[0];
  if (hits.length > 1) throw new Error(ambiguous('task', needle, hits));
  throw new Error(`unknown task '${needle}' in ${where}. Available tasks: ${describe(tasks)}`);
}

/**
 * Ids win over names, and both compare case-insensitively: the ids are slugs
 * the user reads out of a listing and retypes, and a name is whatever they
 * called it — neither is worth failing over capitalisation.
 */
function match<T extends Named>(rows: T[], needle: string): T[] {
  const wanted = needle.trim().toLowerCase();
  const byId = rows.filter((row) => row.id.toLowerCase() === wanted);
  if (byId.length > 0) return byId;
  return rows.filter((row) => row.name.trim().toLowerCase() === wanted);
}

function ambiguous(kind: string, needle: string, hits: Named[]): string {
  return `'${needle}' matches more than one ${kind}: ${describe(hits)}. Name it by id.`;
}

function describe(rows: Named[]): string {
  if (rows.length === 0) return '(none)';
  return rows
    .map((row) => `${row.name} (${row.id})${row.archived ? ' [archived]' : ''}`)
    .join(', ');
}

function nonEmpty(value: string | undefined): string | undefined {
  const trimmed = value?.trim();
  return trimmed ? trimmed : undefined;
}
