/**
 * What every server-backed command shares: the `--server` / `--api-key`
 * options, the client they build, and one way of reporting a failure (with
 * the API-key hint on a 401).
 */
import chalk from 'chalk';
import type { Command } from 'commander';
import inquirer from 'inquirer';
import ora from 'ora';

import { ApiError, ServerClient } from './server-client.js';
import { discoverServer, type DiscoveredServer } from './server-discovery.js';
import { terminalSafeStyled } from './terminal-safe.js';

export interface ServerOptions {
  server?: string;
  apiKey?: string;
  /** The server key where `--api-key` means something else (a connection's own key). */
  serverApiKey?: string;
  /** `false` (`--no-start`): never start a server. */
  start?: boolean;
}

/**
 * `--server`, `--api-key` and `--no-start`. Pass `keyFlag` for a command
 * whose own `--api-key` is not the server's (connections add).
 *
 * Also makes the command's options positional. A parent that takes these
 * flags (`dashboard`, `disk`) would otherwise read them off its subcommand's
 * line, and the subcommand would run against the default server.
 */
export function withServerOptions(command: Command, keyFlag: 'api-key' | 'server-api-key' = 'api-key'): Command {
  return command
    .enablePositionalOptions()
    .option('--server <url>', 'server base URL (default: $SYNDATIS_SERVER_URL, the running server manager\'s, or http://127.0.0.1:4040)')
    .option(`--${keyFlag} <key>`, 'server API key (default: $SYNDATIS_API_KEY, the server manager\'s token, or ~/.synagent/.env)')
    .option('--no-start', 'do not start a server when none answers');
}

/** One discovery per process and set of flags: several clients share it, and a server is started at most once. */
const discoveries = new Map<string, Promise<DiscoveredServer>>();

export function clientFor(options: ServerOptions): ServerClient {
  const flags = {
    url: options.server,
    apiKey: options.serverApiKey ?? options.apiKey,
    start: options.start === false || process.env.SYNDATIS_CLI_NO_START === '1' ? false : undefined,
  };
  const key = JSON.stringify(flags);
  return new ServerClient(() => {
    let found = discoveries.get(key);
    if (!found) {
      found = discoverServer(flags);
      discoveries.set(key, found);
      found.catch(() => discoveries.delete(key));
    }
    return found;
  });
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

/**
 * `work` under a spinner, stopped however `work` ends: a spinner left
 * running keeps the process alive after the error is reported.
 */
export async function loading<T>(text: string, work: () => Promise<T>): Promise<T> {
  const spinner = ora(text).start();
  try {
    return await work();
  } finally {
    spinner.stop();
  }
}

/**
 * Write a view to stdout. Its styling is kept; any other control character
 * is removed, since a view carries text agents wrote (titles, notes, reports).
 */
export function print(text: string): void {
  process.stdout.write(terminalSafeStyled(text));
}
