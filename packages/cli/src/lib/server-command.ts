/**
 * What every server-backed command shares: the `--server` / `--api-key`
 * options, the client they build, and one way of reporting a failure (with
 * the API-key hint on a 401).
 */
import chalk from 'chalk';
import type { Command } from 'commander';
import inquirer from 'inquirer';

import { ApiError, ServerClient, resolveServer } from './server-client.js';

export interface ServerOptions {
  server?: string;
  apiKey?: string;
}

export function withServerOptions(command: Command): Command {
  return command
    .option('--server <url>', 'server base URL (default $SYNDATIS_SERVER_URL or http://127.0.0.1:4040)')
    .option('--api-key <key>', 'API key (default $SYNDATIS_API_KEY)');
}

export function clientFor(options: ServerOptions): ServerClient {
  return new ServerClient(resolveServer({ url: options.server, apiKey: options.apiKey }));
}

/** Print an error the way every server command does, and set a failing exit code. */
export function reportFailure(error: unknown): void {
  const message = error instanceof Error ? error.message : String(error);
  process.stderr.write(`${chalk.red('error:')} ${message}\n`);
  if (error instanceof ApiError && error.status === 401) {
    process.stderr.write(
      chalk.dim('  hint: export SYNDATIS_API_KEY=<an active key> (see ~/.synagent/api_keys.sqlite)\n'),
    );
  }
  process.exitCode = 1;
}

/** Run a command body, reporting any failure; the process exits on its own. */
export async function runAction(body: () => Promise<void>): Promise<void> {
  try {
    await body();
  } catch (error) {
    reportFailure(error);
  }
}

/** A yes/no question, skipped (answered yes) with `--yes`. */
export async function confirmed(message: string, yes: boolean | undefined): Promise<boolean> {
  if (yes) return true;
  if (!process.stdin.isTTY) {
    throw new Error(`${message} — not a terminal, so pass --yes to confirm.`);
  }
  const { ok } = await inquirer.prompt<{ ok: boolean }>([{ type: 'confirm', name: 'ok', message, default: false }]);
  return ok;
}

/** Write text to stdout as is. */
export function print(text: string): void {
  process.stdout.write(text);
}
