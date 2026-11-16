/**
 * `dashboard` — every task across the projects, as the desktop's Dashboard
 * shows them: running, needing you, paused. A task is a top-level session
 * and everything it spawned.
 *
 *   dashboard                     list them
 *   dashboard pause <task>        stop it and what runs under it, recording where each stood
 *   dashboard resume <task> [-n]  send it that record, plus an optional note
 *   dashboard status <task>       a status report from the default connection's model
 *   dashboard chat                the dashboard's coordinator chat, in the terminal
 *
 * A task is named by its session id, a unique prefix of it, or part of its title.
 */
import chalk from 'chalk';
import { Command } from 'commander';
import ora from 'ora';

import { clientFor, print, runAction, withServerOptions, type ServerOptions } from '../lib/server-command.js';
import { formatDashboard, formatStatusReport, resolveDashboardTask } from '../lib/views.js';

import { openRepl } from './session.js';

export function createDashboardCommand(): Command {
  const command = withServerOptions(
    new Command('dashboard')
      .alias('tasks')
      .description('Running, paused and waiting tasks across every project; pause, resume, ask for a status report')
      .option('--hours <n>', 'timeline window the server reads activity from', '24')
      .option('--json', 'print the answer as JSON'),
  ).action(async (options: ServerOptions & { hours?: string; json?: boolean }) => {
    await runAction(async () => {
      const data = await clientFor(options).getDashboard(hoursOf(options.hours));
      print(options.json ? `${JSON.stringify(data, null, 2)}\n` : formatDashboard(data));
    });
  });

  command.addCommand(
    withServerOptions(
      new Command('pause')
        .description('Pause a task: interrupt it first, then everything running under it, and record where each stood')
        .argument('<task>', 'session id, id prefix or title'),
    ).action(async (needle: string, options: ServerOptions) => {
      await runAction(async () => {
        const client = clientFor(options);
        const task = resolveDashboardTask(await client.getDashboard(), needle);
        const pause = await client.pauseTask(task.id);
        print(chalk.green(`Paused: ${pause.title || task.id}\n`));
        if (pause.stopped.length) print(`  stopped under it: ${pause.stopped.map((s) => s.title || s.id).join('; ')}\n`);
      });
    }),
  );

  command.addCommand(
    withServerOptions(
      new Command('resume')
        .description('Resume a paused task; it is sent where it stood, plus your note')
        .argument('<task>', 'session id, id prefix or title')
        .option('-n, --note <text>', 'what to tell it as it resumes'),
    ).action(async (needle: string, options: ServerOptions & { note?: string }) => {
      await runAction(async () => {
        const client = clientFor(options);
        const task = resolveDashboardTask(await client.getDashboard(), needle);
        await client.resumeTask(task.id, options.note);
        print(chalk.green(`Resumed: ${task.title || task.id}\n`));
      });
    }),
  );

  command.addCommand(
    withServerOptions(
      new Command('status')
        .description("Ask the default connection's model for a status report on a task (the task is not touched)")
        .argument('<task>', 'session id, id prefix or title'),
    ).action(async (needle: string, options: ServerOptions) => {
      await runAction(async () => {
        const client = clientFor(options);
        const task = resolveDashboardTask(await client.getDashboard(), needle);
        const spinner = process.stdout.isTTY ? ora(`Asking about ${task.title || task.id}...`).start() : undefined;
        try {
          const report = await client.getTaskStatusReport(task.id);
          spinner?.stop();
          print(formatStatusReport(report));
        } finally {
          spinner?.stop();
        }
      });
    }),
  );

  command.addCommand(
    withServerOptions(
      new Command('chat')
        .description("Open the dashboard's coordinator chat (created on first use)")
        .option('-m, --message <text>', 'send this first')
        .option('--reasoning', 'show reasoning')
        .option('-v, --verbose', 'show tool-call arguments and results'),
    ).action(async (options: ServerOptions & { message?: string; reasoning?: boolean; verbose?: boolean }) => {
      await runAction(async () => {
        const client = clientFor(options);
        const sessionId = await client.getDashboardChat();
        await openRepl(client, sessionId, { message: options.message, reasoning: options.reasoning, verbose: options.verbose });
      });
    }),
  );

  return command;
}

function hoursOf(raw: string | undefined): number {
  const n = Number.parseInt(raw ?? '24', 10);
  return Number.isFinite(n) && n > 0 ? n : 24;
}
