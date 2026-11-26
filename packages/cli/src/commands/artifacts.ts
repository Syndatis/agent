/**
 * `artifacts` — the folders runs keep up to date for the user (dashboards,
 * status pages, growing result tables), with their links.
 *
 *   artifacts [list] [--scope] [--project] [--task]   newest first
 *   artifacts files <id>                              what one holds
 *   artifacts delete <id> [-y]                        delete it and everything in it
 */
import type { ArtifactScope } from '@syndatis-agent/api-client';
import chalk from 'chalk';
import { Command } from 'commander';

import { clientFor, confirmed, print, runAction, withServerOptions, type ServerOptions } from '../lib/server-command.js';
import { formatArtifactFiles, formatArtifacts } from '../lib/views.js';

interface ListOptions extends ServerOptions {
  scope?: string;
  project?: string;
  task?: string;
  limit?: string;
  json?: boolean;
}

export function createArtifactsCommand(): Command {
  const list = withServerOptions(
    new Command('list')
      .alias('ls')
      .description('List artifacts, most recently updated first')
      .option('-s, --scope <scope>', 'only task, project or global ones')
      .option('-p, --project <id>', "one project's (its own and its tasks')")
      .option('-t, --task <id>', "one task's (id as <project>:<task>)")
      .option('-n, --limit <n>', 'how many', '50')
      .option('--json', 'print the answer as JSON'),
  ).action(async (options: ListOptions) => {
    await runAction(async () => {
      if (options.scope && !['task', 'project', 'global'].includes(options.scope)) {
        throw new Error(`--scope must be task, project or global, not '${options.scope}'.`);
      }
      const limit = Number.parseInt(options.limit ?? '50', 10);
      const answer = await clientFor(options).listArtifacts({
        scope: options.scope as ArtifactScope | undefined,
        projectId: options.project,
        taskId: options.task,
        limit: Number.isFinite(limit) && limit > 0 ? limit : 50,
      });
      print(options.json ? `${JSON.stringify(answer, null, 2)}\n` : formatArtifacts(answer.artifacts, new Date(), answer.total));
    });
  });

  const files = withServerOptions(
    new Command('files').description('What one artifact holds, with each file\'s link').argument('<id>', 'artifact id'),
  ).action(async (id: string, options: ServerOptions) => {
    await runAction(async () => print(formatArtifactFiles(await clientFor(options).getArtifactFiles(id))));
  });

  const remove = withServerOptions(
    new Command('delete')
      .alias('rm')
      .description('Delete an artifact and everything in it; its links stop working')
      .argument('<id>', 'artifact id')
      .option('-y, --yes', 'do not ask'),
  ).action(async (id: string, options: ServerOptions & { yes?: boolean }) => {
    await runAction(async () => {
      if (!(await confirmed(`Delete the artifact ${id} and every file in it?`, options.yes))) {
        print('Cancelled.\n');
        return;
      }
      await clientFor(options).deleteArtifact(id);
      print(chalk.green(`Deleted ${id}.\n`));
    });
  });

  return new Command('artifacts')
    .description('Folders runs keep up to date for you: list, show files, delete')
    .addCommand(list, { isDefault: true })
    .addCommand(files)
    .addCommand(remove);
}
