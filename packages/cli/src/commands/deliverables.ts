/**
 * `deliverables` — files runs published for the user, with their links.
 *
 *   deliverables <session>        what one session's deliverables folder holds
 *   deliverables recent [-p id]   the newest across the folders of every directory chats ran in
 *
 * A link carries its own credential: anyone who has it can read that folder
 * without signing in.
 */
import { Command } from 'commander';

import { clientFor, print, runAction, withServerOptions, type ServerOptions } from '../lib/server-command.js';
import { formatDeliverables, formatRecentDeliverables } from '../lib/views.js';

export function createDeliverablesCommand(): Command {
  const command = withServerOptions(
    new Command('deliverables')
      .description('Files a session published for you, with their links')
      .argument('[session]', 'session id (see "session list"); "recent" lists across sessions')
      .option('-p, --project <id>', 'with "recent": only this project\'s')
      .option('-n, --limit <n>', 'with "recent": how many', '30')
      .option('--json', 'print the answer as JSON'),
  ).action(async (session: string | undefined, options: ServerOptions & { project?: string; limit?: string; json?: boolean }) => {
    await runAction(async () => {
      const client = clientFor(options);
      if (!session || session === 'recent') {
        const limit = Number.parseInt(options.limit ?? '30', 10);
        const recent = await client.listRecentDeliverables({
          projectId: options.project,
          limit: Number.isFinite(limit) && limit > 0 ? limit : 30,
        });
        print(options.json ? `${JSON.stringify(recent, null, 2)}\n` : formatRecentDeliverables(recent));
        return;
      }
      const list = await client.listDeliverables(session);
      print(options.json ? `${JSON.stringify(list, null, 2)}\n` : formatDeliverables(list));
    });
  });
  return command;
}
