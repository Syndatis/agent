/**
 * `todo <session>` — a session's TODO list, read only: the session's own, or
 * its task's or project's (`--scope`). With `--watch` it follows the list's
 * invalidation stream and prints the list again whenever it moves on.
 *
 * Notes, details and done-when are folded: each element says how many notes
 * it has, and `--notes` prints them.
 */
import type { TodoScopeKind, TodoSnapshot } from '@syndatis-agent/api-client';
import chalk from 'chalk';
import { Command } from 'commander';

import type { ServerClient } from '../lib/server-client.js';
import { clientFor, print, runAction, withServerOptions, type ServerOptions } from '../lib/server-command.js';
import { formatTodo, loadTodoScope, parseTodoScope } from '../lib/todo-view.js';

interface TodoOptions extends ServerOptions {
  scope?: string;
  notes?: boolean;
  all?: boolean;
  watch?: boolean;
  json?: boolean;
}

export function createTodoCommand(): Command {
  return withServerOptions(
    new Command('todo')
      .description("Show a session's TODO list (read only): its own, its task's or its project's")
      .argument('<session>', 'session id (see "session list")')
      .option('-s, --scope <scope>', 'session, task or project', 'session')
      .option('-n, --notes', "print each element's details, done-when and notes (folded otherwise)")
      .option('-a, --all', "unfold closed elements' children too")
      .option('-w, --watch', 'print the list again whenever it changes (Ctrl-C to stop)')
      .option('--json', 'print the snapshot as JSON'),
  ).action(async (sessionId: string, options: TodoOptions) => {
    await runAction(async () => {
      const scope = parseTodoScope(options.scope);
      if (!scope) throw new Error(`--scope must be session, task or project, not '${options.scope}'.`);
      const client = clientFor(options);
      if (options.watch) {
        await watchTodo(client, sessionId, scope, options);
        return;
      }
      const { snapshot, scopes } = await loadTodoScope(client, sessionId, scope);
      if (options.json) {
        print(`${JSON.stringify(snapshot, null, 2)}\n`);
        return;
      }
      print(formatTodo(snapshot, { ...view(options, scope), scopes }));
    });
  });
}

function view(options: TodoOptions, selected: TodoScopeKind) {
  return {
    notes: options.notes,
    all: options.all,
    selected,
    howToShow: (scope: string) => `--scope ${scope}`,
  };
}

/**
 * Follow one list. The stream opens with the list's current revision and
 * sends `{list, rev}` on every change; a revision not newer than the one
 * printed is ignored, a newer one is loaded and printed.
 */
async function watchTodo(client: ServerClient, sessionId: string, scope: TodoScopeKind, options: TodoOptions): Promise<void> {
  const controller = new AbortController();
  const onSigint = () => controller.abort();
  process.once('SIGINT', onSigint);
  try {
    let { snapshot, scopes } = await loadTodoScope(client, sessionId, scope);
    const printSnapshot = (s: TodoSnapshot) => {
      print(`\n${chalk.dim(new Date().toLocaleTimeString('en-GB'))} `);
      print(formatTodo(s, { ...view(options, scope), scopes }));
    };
    printSnapshot(snapshot);
    for await (const change of client.streamTodoInvalidations([snapshot.list], controller.signal)) {
      if (change.list !== snapshot.list || change.rev <= snapshot.rev) continue;
      ({ snapshot, scopes } = await loadTodoScope(client, sessionId, scope));
      printSnapshot(snapshot);
    }
  } finally {
    process.removeListener('SIGINT', onSigint);
  }
}
