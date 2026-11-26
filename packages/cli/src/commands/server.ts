/**
 * `server` — the server itself.
 *
 *   server status     is it up, since when, which boot
 *   server restart    restart it, and wait for the new boot to answer
 *   server queue      the hardware queue: who holds the GPU (or NPU), who waits
 */
import { waitForNewBoot as waitForServerBoot, type ServerHealth } from '@syndatis-agent/api-client';
import chalk from 'chalk';
import { Command } from 'commander';

import type { ServerClient } from '../lib/server-client.js';
import { clientFor, confirmed, print, runAction, withServerOptions, type ServerOptions } from '../lib/server-command.js';
import { followRestart } from '../lib/server-discovery.js';
import { formatDuration, formatHardwareQueue } from '../lib/views.js';

export function createServerCommand(): Command {
  const status = withServerOptions(new Command('status').description('Whether the server answers, its pid, uptime and boot')).action(
    async (options: ServerOptions) => {
      await runAction(async () => {
        const client = clientFor(options);
        const health = await client.getHealth();
        const restart = await client.getRestartStatus().catch(() => undefined);
        const lines = [
          `${chalk.green(health.status)} at ${health.host ?? '?'}:${health.port ?? '?'} · pid ${health.pid ?? '?'}` +
            `${health.uptimeSeconds !== undefined ? ` · up ${formatDuration(health.uptimeSeconds * 1000)}` : ''}` +
            `${health.version && health.version !== 'unknown' ? ` · ${health.version}` : ''}`,
          chalk.dim(`  boot ${health.bootId ?? '?'}${health.managed ? ' · managed (started with a launch token)' : ''}`),
        ];
        if (restart?.pending) lines.push(chalk.yellow('  a restart is pending'));
        print(`${lines.join('\n')}\n`);
      });
    },
  );

  const restart = withServerOptions(
    new Command('restart')
      .description('Restart the server; running tasks wait under Paused with a Resume button')
      .option('-y, --yes', 'do not ask')
      .option('--no-wait', 'do not wait for the new boot to answer'),
  ).action(async (options: ServerOptions & { yes?: boolean; wait?: boolean }) => {
    await runAction(async () => {
      if (!(await confirmed('Restart the server? Every running turn is stopped and recorded for resuming.', options.yes))) {
        print('Cancelled.\n');
        return;
      }
      const client = clientFor(options);
      const ticket = await client.restartServer();
      print(`Restart scheduled (${ticket.method}).\n`);
      if (options.wait === false) return;
      const fresh = await waitForNewBoot(client, ticket.bootId);
      // A server this CLI started keeps its token across the restart; point the claim at the new boot.
      await followRestart(await client.url(), ticket.bootId, fresh).catch(() => false);
      print(chalk.green(`Back up: boot ${fresh.bootId}.\n`));
    });
  });

  const queue = withServerOptions(
    new Command('queue')
      .alias('hardware')
      .description('The hardware queue: who holds each resource, for how long, and who waits')
      .option('--json', 'print the answer as JSON'),
  ).action(async (options: ServerOptions & { json?: boolean }) => {
    await runAction(async () => {
      const queues = await clientFor(options).getHardwareQueue();
      print(options.json ? `${JSON.stringify(queues, null, 2)}\n` : formatHardwareQueue(queues));
    });
  });

  return new Command('server').description('The server: status, restart, hardware queue').addCommand(status).addCommand(restart).addCommand(queue);
}

/** Poll `/api/health` until a boot other than `oldBoot` answers, and return its health. */
export async function waitForNewBoot(
  client: Pick<ServerClient, 'getHealth'>,
  oldBoot: string,
  timeoutMs = 90_000,
  intervalMs = 1_000,
): Promise<ServerHealth & { bootId: string }> {
  return waitForServerBoot((signal) => client.getHealth(signal), oldBoot, { timeoutMs, intervalMs });
}
