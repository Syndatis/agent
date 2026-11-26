/**
 * `projects` — the workspace registry from the terminal: the user's own
 * grouping of their work, and the scopes the knowledge base is filed under.
 *
 * A project is a body of work the user named; a task is a subject inside it
 * spanning several sessions. Neither is a directory — `--project-folder` says
 * where work happens, this says what body of work it belongs to.
 *
 * Deleting is the operation with teeth, and it does two different things to
 * the two kinds of thing hanging off a grouping: the knowledge filed under it
 * is destroyed (that is what scoping it meant), while the sessions are only
 * re-filed. The prompts here say so, because from a shell there is no
 * undo — and when the knowledge base is unreachable the server refuses the
 * whole deletion rather than orphaning entries a recreated project of the same
 * name would inherit. That refusal is worth a second, separate answer.
 */

import { resolve } from 'node:path';

import chalk from 'chalk';
import { Command } from 'commander';
import inquirer from 'inquirer';
import ora from 'ora';

import {
  ApiError,
  type ProjectWithTasks,
  type ScopeDeletionResult,
  type ServerClient,
  type Task,
} from '../lib/server-client.js';
import { clientFor, loading, runAction, withServerOptions, type ServerOptions } from '../lib/server-command.js';
import { resolveProject, resolveTask } from '../lib/workspace-scope.js';

export function createProjectsCommand(): Command {
  return new Command('projects')
    .description('Manage projects and tasks — the grouping your sessions and knowledge are filed under')
    .addCommand(createProjectsListCommand())
    .addCommand(createProjectsAddCommand())
    .addCommand(createProjectsTaskCommand())
    .addCommand(createProjectsArchiveCommand('archive'))
    .addCommand(createProjectsArchiveCommand('unarchive'))
    .addCommand(createProjectsDirCommand())
    .addCommand(createProjectsDeleteCommand());
}

// ===============================================================================================
// LIST COMMAND
// ===============================================================================================

function createProjectsListCommand(): Command {
  return withServerOptions(
    new Command('list')
      .alias('ls')
      .description('List projects with their tasks')
      .option('-a, --archived', 'Include archived projects and tasks'),
  ).action(async (options: ServerOptions & { archived?: boolean }) => {
    await runAction(async () => {
      const projects = await loading('Loading projects...', () => clientFor(options).listProjects({ includeArchived: options.archived }));

      if (projects.length === 0) {
        console.log(chalk.yellow('No projects found.'));
        console.log(chalk.cyan('Use "syndatis-cli projects add <name>" to create one.'));
        return;
      }

      console.log(chalk.cyan(`\n🗂  Found ${projects.length} project(s)\n`));
      for (const project of projects) {
        console.log(`${chalk.bold(`  ${project.name}`)}  ${tags(project)}`);
        console.log(`    ID: ${chalk.yellow(project.id)}`);
        if (project.description) {
          console.log(`    Description: ${project.description}`);
        }
        if (project.defaultDirectory) {
          console.log(`    Directory: ${project.defaultDirectory}`);
        }
        console.log(`    Tasks:`);
        if (project.tasks.length === 0) {
          console.log(`      ${chalk.yellow('(none)')}`);
        }
        for (const task of project.tasks) {
          console.log(`      ${task.name} ${chalk.yellow(`(${task.id})`)} ${tags(task)}`);
        }
        console.log('');
      }

      console.log(
        chalk.cyan('Use "syndatis-cli session --project <id|name> --task <id|name>" to file a session.\n'),
      );
    });
  });
}

function tags(row: { archived: boolean; builtin: boolean }): string {
  return [row.builtin ? '[built-in]' : '', row.archived ? chalk.yellow('[archived]') : '']
    .filter(Boolean)
    .join(' ');
}

// ===============================================================================================
// ADD COMMANDS
// ===============================================================================================

function createProjectsAddCommand(): Command {
  return withServerOptions(
    new Command('add')
      .description('Create a project')
      .argument('<name>', 'Project name, as you would say it out loud')
      .option('-d, --description <text>', 'What this body of work is')
      .option('--directory <path>', 'The directory a chat filed under it opens in by default'),
  ).action(async (name: string, options: ServerOptions & { description?: string; directory?: string }) => {
    await runAction(async () => {
      const spinner = ora('Creating project...').start();
      try {
        const project = await clientFor(options).createProject({
          name,
          description: options.description,
          ...(options.directory ? { defaultDirectory: resolve(options.directory) } : {}),
        });
        spinner.succeed(chalk.green(`Project created: ${project.name} (${project.id})`));
        const fallback = project.tasks.find((task) => task.builtin);
        if (fallback) {
          console.log(`    Default task: ${chalk.yellow(fallback.id)}`);
        }
      } catch (error) {
        spinner.fail('Failed to create project');
        throw error;
      }
    });
  });
}

function createProjectsTaskCommand(): Command {
  return new Command('task')
    .description('Manage the tasks inside a project')
    .addCommand(createProjectsTaskAddCommand());
}

function createProjectsTaskAddCommand(): Command {
  return withServerOptions(
    new Command('add')
      .description('Create a task inside a project')
      .argument('<project>', 'Project id or name')
      .argument('<name>', 'Task name — the subject the sessions share')
      .option('-d, --description <text>', 'What this task covers'),
  ).action(async (project: string, name: string, options: ServerOptions & { description?: string }) => {
    await runAction(async () => {
      const client = clientFor(options);
      const target = await pickProject(client, project);
      const spinner = ora('Creating task...').start();
      try {
        const task = await client.createTask(target.id, { name, description: options.description });
        spinner.succeed(chalk.green(`Task created: ${task.name} (${task.id})`));
      } catch (error) {
        spinner.fail('Failed to create task');
        throw error;
      }
    });
  });
}

// ===============================================================================================
// ARCHIVE / UNARCHIVE COMMANDS
// ===============================================================================================

/**
 * Archiving hides a row from the default listing and touches nothing else —
 * no knowledge is deleted and no session moves — so it needs no confirmation.
 */
function createProjectsArchiveCommand(verb: 'archive' | 'unarchive'): Command {
  const archived = verb === 'archive';
  return withServerOptions(
    new Command(verb)
      .description(
        archived
          ? 'Hide a project or one of its tasks from the default listing'
          : 'Bring an archived project or task back into the default listing',
      )
      .argument('<project>', 'Project id or name')
      .argument('[task]', 'Task id or name — without it the project itself is the target'),
  ).action(async (project: string, task: string | undefined, options: ServerOptions) => {
    await runAction(async () => {
      const client = clientFor(options);
      const target = await pickProject(client, project);
      const spinner = ora(`${archived ? 'Archiving' : 'Unarchiving'}...`).start();
      try {
        if (task) {
          const updated = await client.updateTask(pickTask(target, task).id, { archived });
          spinner.succeed(chalk.green(`Task ${verb}d: ${updated.name} (${updated.id})`));
        } else {
          const updated = await client.updateProject(target.id, { archived });
          spinner.succeed(chalk.green(`Project ${verb}d: ${updated.name} (${updated.id})`));
        }
      } catch (error) {
        spinner.fail(`Failed to ${verb}`);
        throw error;
      }
    });
  });
}

// ===============================================================================================
// DEFAULT DIRECTORY
// ===============================================================================================

/**
 * The directory a chat filed under the project opens in when it names none.
 * Still not the project: several projects can share a checkout.
 */
function createProjectsDirCommand(): Command {
  return withServerOptions(
    new Command('dir')
      .description('Show or set the directory a chat filed under a project opens in by default')
      .argument('<project>', 'Project id or name')
      .argument('[path]', 'The directory (relative to this shell\'s); without it, show the current one')
      .option('--clear', 'Unset it'),
  ).action(async (project: string, path: string | undefined, options: ServerOptions & { clear?: boolean }) => {
    await runAction(async () => {
      const client = clientFor(options);
      const target = await pickProject(client, project);
      if (!path && !options.clear) {
        console.log(target.defaultDirectory ? target.defaultDirectory : chalk.yellow('(no default directory)'));
        return;
      }
      const updated = await client.updateProject(target.id, { defaultDirectory: options.clear ? '' : resolve(path!) });
      console.log(
        chalk.green(`${updated.name}: ${updated.defaultDirectory ? `opens in ${updated.defaultDirectory}` : 'no default directory'}`),
      );
    });
  });
}

// ===============================================================================================
// DELETE COMMAND
// ===============================================================================================

function createProjectsDeleteCommand(): Command {
  return withServerOptions(
    new Command('delete')
      .description('Delete a project or one of its tasks, destroying the knowledge filed under it')
      .argument('<project>', 'Project id or name')
      .argument('[task]', 'Task id or name — without it the whole project goes')
      .option(
        '-y, --yes',
        'Skip the confirmation. The knowledge base is still asked about separately if it is unreachable.',
      ),
  ).action(async (project: string, task: string | undefined, options: ServerOptions & { yes?: boolean }) => {
    await runAction(async () => {
      const client = clientFor(options);
      const kind = task ? 'task' : 'project';
      // A deletion that stopped after the registry step is still finished from
      // the server's record, though the registry no longer names it.
      const doomed = await pickDoomed(client, project, task);
      const movedTo = task ? `the project's Default task` : 'General / Default';

      if (!options.yes) {
        console.log(
          chalk.yellow(
            `\nDeleting the ${kind} '${doomed.name}' (${doomed.id}) DESTROYS the knowledge filed ` +
              `under it. Its sessions are not destroyed — they move to ${movedTo}.\n`,
          ),
        );
        const { confirmed } = await inquirer.prompt<{ confirmed: boolean }>([
          {
            type: 'confirm',
            name: 'confirmed',
            message: `Delete ${kind} '${doomed.name}' and its knowledge?`,
            default: false,
          },
        ]);
        if (!confirmed) {
          console.log(chalk.yellow('Cancelled.'));
          return;
        }
      }

      const remove = (force: boolean): Promise<ScopeDeletionResult> =>
        task ? client.deleteTask(doomed.id, { force }) : client.deleteProject(doomed.id, { force });

      const spinner = ora(`Deleting ${kind}...`).start();
      let result: DeletionAnswer;
      try {
        result = await remove(false);
      } catch (error) {
        spinner.stop();
        // A deletion that stopped part-way (500) names what is gone; the same
        // command finishes it.
        if (error instanceof ApiError && isPartialDeletion(error.body)) {
          throw new Error(`${error.message}\nRun the same command again to finish the deletion.`);
        }
        // An unreachable knowledge base (503) means the purge could not run
        // and nothing was removed. Retrying with force=1 deletes the grouping
        // and leaves its knowledge behind: a different decision from the one
        // already answered above, so it gets its own question. Any other
        // store's refusal is reported as it is.
        if (!(error instanceof ApiError) || error.status !== 503 || refusalReason(error.body) !== 'knowledge_unavailable') throw error;
        console.log(chalk.yellow(`\n${error.message}\n`));
        const { orphan } = await inquirer.prompt<{ orphan: boolean }>([
          {
            type: 'confirm',
            name: 'orphan',
            message: `Delete the ${kind} anyway, leaving its knowledge behind?`,
            default: false,
          },
        ]);
        if (!orphan) {
          console.log(chalk.yellow('Cancelled. Nothing was deleted.'));
          return;
        }
        const retry = ora(`Deleting ${kind} without the purge...`).start();
        try {
          result = await remove(true);
        } finally {
          retry.stop();
        }
        reportDeletion(kind, doomed.name, result);
        return;
      }
      spinner.stop();
      reportDeletion(kind, doomed.name, result);
    });
  });
}

/** A finished deletion, as the server answers it (the counts past api-client's type are optional). */
type DeletionAnswer = ScopeDeletionResult & {
  rulesDeleted?: number;
  artifactsDeleted?: number;
  todosDeleted?: number;
  todosKept?: Array<{ list: string }>;
  attempts?: number;
  countsIncomplete?: boolean;
  recordError?: string;
};

function isPartialDeletion(body: unknown): boolean {
  return Boolean(body && typeof body === 'object' && (body as { partial?: unknown }).partial === true);
}

function refusalReason(body: unknown): string | undefined {
  const reason = body && typeof body === 'object' ? (body as { reason?: unknown }).reason : undefined;
  return typeof reason === 'string' ? reason : undefined;
}

export function deletionReport(kind: string, name: string, result: DeletionAnswer): string {
  const count = (n: number | undefined) => chalk.yellow(String(n ?? 0));
  const lines = [chalk.green(`\n✓ Deleted ${kind}: ${name}${result.attempts && result.attempts > 1 ? ` (finished on attempt ${result.attempts})` : ''}`)];
  lines.push(`    Knowledge entries destroyed: ${count(result.knowledgeDeleted)}`);
  if (result.rulesDeleted !== undefined) lines.push(`    Project rules deleted: ${count(result.rulesDeleted)}`);
  if (result.artifactsDeleted !== undefined) lines.push(`    Artifacts deleted: ${count(result.artifactsDeleted)}`);
  if (result.todosDeleted !== undefined) lines.push(`    TODO lists removed: ${count(result.todosDeleted)}`);
  if (result.todosKept?.length) {
    lines.push(`    TODO lists kept (a run that can still come back is bound into them): ${result.todosKept.map((k) => k.list).join(', ')}`);
  }
  lines.push(`    Sessions moved: ${count(result.sessionsReassigned)} → ${result.movedTo.projectId} / ${result.movedTo.taskId}`);
  if (result.countsIncomplete) lines.push(chalk.dim('    An earlier attempt removed more than these counts show.'));
  if (result.recordError) {
    lines.push(chalk.yellow(`    The server could not update its record of the deletion (${result.recordError}); run the command once more to clear it.`));
  }
  return `${lines.join('\n')}\n`;
}

function reportDeletion(kind: string, name: string, result: DeletionAnswer): void {
  console.log(deletionReport(kind, name, result));
}

// ===============================================================================================
// SHARED RESOLUTION
// ===============================================================================================

/**
 * Resolve a human-typed project against the registry, archived rows included:
 * an archived grouping is still a legitimate target for unarchiving and
 * deleting, and reporting it as unknown would be a lie. The matching rule is
 * the same one `--project`/`--task` use, so a name that works on one works on
 * the other.
 */
async function pickProject(client: ServerClient, needle: string): Promise<ProjectWithTasks> {
  return resolveProject(await client.listProjects({ includeArchived: true }), needle);
}

function pickTask(project: ProjectWithTasks, needle: string): Task {
  return resolveTask(project.tasks, needle, `project '${project.name}'`);
}

/**
 * What `projects delete` deletes: a project or task the registry names, or
 * else a deletion the server holds as pending (it stopped after the registry
 * step), matched by id or name.
 */
export async function pickDoomed(client: ServerClient, project: string, task: string | undefined): Promise<{ id: string; name: string }> {
  const projects = await client.listProjects({ includeArchived: true });
  try {
    const target = resolveProject(projects, project);
    return task ? pickTask(target, task) : target;
  } catch (error) {
    const pending = await client.listPendingDeletions().catch(() => []);
    const kind = task ? 'task' : 'project';
    const needle = (task ?? project).trim().toLowerCase();
    const hits = pending.filter((d) => d.kind === kind && (d.id.toLowerCase() === needle || d.name.trim().toLowerCase() === needle));
    if (hits.length === 1) return hits[0];
    throw error;
  }
}
