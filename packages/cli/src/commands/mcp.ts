/**
 * `mcp` — the MCP servers the server knows (`~/.synagent/mcp.json`), managed
 * through the server as the desktop's MCP editor does.
 *
 *   mcp list | show <name> | add | edit <name> | duplicate <name> [new] | delete <name> | test <name>
 *
 * `add` and `edit` take the entry from flags, or whole from `--file <json>`.
 */
import { readFile } from 'node:fs/promises';

import chalk from 'chalk';
import { Command } from 'commander';

import type { McpServerConfig } from '../lib/server-client.js';
import { clientFor, confirmed, print, runAction, withServerOptions, type ServerOptions } from '../lib/server-command.js';

export interface McpFlags {
  file?: string;
  name?: string;
  type?: string;
  command?: string;
  arg?: string[];
  url?: string;
  env?: string[];
  header?: string[];
  ability?: string[];
}

const TYPES = ['stdio', 'http', 'sse', 'streamable-http'] as const;

function pairs(items: string[] | undefined, flag: string): Record<string, string> | undefined {
  if (!items?.length) return undefined;
  const out: Record<string, string> = {};
  for (const item of items) {
    const eq = item.indexOf('=');
    if (eq <= 0) throw new Error(`${flag} expects KEY=VALUE, got '${item}'.`);
    out[item.slice(0, eq)] = item.slice(eq + 1);
  }
  return out;
}

/**
 * The entry the flags describe, on top of `base` (the existing entry when
 * editing). `--ability name=tool1,tool2` maps an ability to the server's tools.
 */
export function buildMcpConfig(base: Partial<McpServerConfig>, flags: McpFlags): McpServerConfig {
  const config: Partial<McpServerConfig> = { ...base };
  if (flags.name) config.name = flags.name;
  if (flags.type) {
    if (!TYPES.includes(flags.type as (typeof TYPES)[number])) throw new Error(`--type must be one of ${TYPES.join(', ')}.`);
    config.type = flags.type as McpServerConfig['type'];
  }
  if (flags.command) config.command = flags.command;
  if (flags.arg) config.args = flags.arg;
  if (flags.url) config.url = flags.url;
  const env = pairs(flags.env, '--env');
  if (env) config.env = { ...(config.env ?? {}), ...env };
  const headers = pairs(flags.header, '--header');
  if (headers) config.headers = { ...(config.headers ?? {}), ...headers };
  const abilities = pairs(flags.ability, '--ability');
  if (abilities) {
    config.abilities = { ...(config.abilities ?? {}) };
    for (const [ability, tools] of Object.entries(abilities)) {
      config.abilities[ability] = tools.split(',').map((t) => t.trim()).filter(Boolean);
    }
  }
  if (!config.name) throw new Error('an MCP server needs a name (--name).');
  const remote = config.type === 'http' || config.type === 'sse' || config.type === 'streamable-http';
  if (remote && !config.url) throw new Error(`a ${config.type} server needs --url.`);
  if (!remote && !config.command) throw new Error('a stdio server needs --command.');
  return config as McpServerConfig;
}

async function fromFile(path: string): Promise<McpServerConfig> {
  const parsed = JSON.parse(await readFile(path, 'utf8')) as McpServerConfig;
  if (!parsed || typeof parsed !== 'object' || typeof parsed.name !== 'string') {
    throw new Error(`${path}: expected one MCP server entry, a JSON object with a "name".`);
  }
  return parsed;
}

function withEntryFlags(command: Command): Command {
  return command
    .option('--file <json>', 'the whole entry from a JSON file')
    .option('--type <type>', `transport: ${TYPES.join(', ')}`)
    .option('--command <cmd>', 'what to run (stdio)')
    .option('--arg <arg...>', 'its arguments (stdio)')
    .option('--url <url>', 'where it answers (http, sse); ${VAR} expands on the server')
    .option('--env <KEY=VALUE...>', 'environment for the process (stdio)')
    .option('--header <KEY=VALUE...>', 'headers sent with every request (http, sse)')
    .option('--ability <name=tool1,tool2...>', 'which tools serve an ability (e.g. file:read=read_file)');
}

function describe(server: McpServerConfig): string {
  const remote = server.type === 'http' || server.type === 'sse' || server.type === 'streamable-http';
  const target = remote ? server.url ?? '' : [server.command, ...(server.args ?? [])].filter(Boolean).join(' ');
  return `${chalk.bold(server.name)}  ${chalk.dim(`${server.type ?? 'stdio'} · ${target}`)}`;
}

export function createMcpCommand(): Command {
  const list = withServerOptions(new Command('list').alias('ls').description('List the MCP servers')).action(
    async (options: ServerOptions) => {
      await runAction(async () => {
        const servers = await clientFor(options).listMcpServers();
        if (servers.length === 0) {
          print('No MCP servers configured.\n');
          return;
        }
        for (const server of servers) {
          const abilities = Object.keys(server.abilities ?? {});
          print(`  ${describe(server)}\n${abilities.length ? `    ${chalk.dim(`abilities: ${abilities.join(', ')}`)}\n` : ''}`);
        }
      });
    },
  );

  const show = withServerOptions(new Command('show').description('Print one MCP server entry as JSON').argument('<name>')).action(
    async (name: string, options: ServerOptions) => {
      await runAction(async () => print(`${JSON.stringify(await clientFor(options).getMcpServer(name), null, 2)}\n`));
    },
  );

  const add = withServerOptions(
    withEntryFlags(new Command('add').description('Add an MCP server').option('--name <name>', 'its name')).option(
      '--test',
      'connect to it first and refuse to add it when that fails',
    ),
  ).action(async (options: ServerOptions & McpFlags & { test?: boolean }) => {
    await runAction(async () => {
      const client = clientFor(options);
      const config = options.file ? await fromFile(options.file) : buildMcpConfig({}, options);
      if (options.test) {
        const result = await client.testMcpServer(config);
        if (!result.ok) throw new Error(`test failed, nothing added: ${result.error}`);
      }
      const saved = await client.saveMcpServer(config);
      print(chalk.green(`Added ${saved.name}.\n`));
    });
  });

  const edit = withServerOptions(
    withEntryFlags(new Command('edit').description('Change an MCP server (flags are merged into its entry)').argument('<name>')),
  ).action(async (name: string, options: ServerOptions & McpFlags) => {
    await runAction(async () => {
      const client = clientFor(options);
      const config = options.file ? await fromFile(options.file) : buildMcpConfig(await client.getMcpServer(name), options);
      const saved = await client.updateMcpServer(name, config);
      print(chalk.green(`Updated ${saved.name}.\n`));
    });
  });

  const duplicate = withServerOptions(
    new Command('duplicate').description('Copy an MCP server entry').argument('<name>').argument('[new-name]'),
  ).action(async (name: string, newName: string | undefined, options: ServerOptions) => {
    await runAction(async () => {
      const copy = await clientFor(options).duplicateMcpServer(name, newName);
      print(chalk.green(`Duplicated as ${copy.name}.\n`));
    });
  });

  const remove = withServerOptions(
    new Command('delete').alias('rm').description('Delete an MCP server entry').argument('<name>').option('-y, --yes', 'do not ask'),
  ).action(async (name: string, options: ServerOptions & { yes?: boolean }) => {
    await runAction(async () => {
      if (!(await confirmed(`Delete the MCP server ${name}?`, options.yes))) {
        print('Cancelled.\n');
        return;
      }
      await clientFor(options).deleteMcpServer(name);
      print(chalk.green(`Deleted ${name}.\n`));
    });
  });

  const test = withServerOptions(
    new Command('test')
      .description('Connect to an MCP server as configured and count its tools')
      .argument('[name]', 'a configured server')
      .option('--file <json>', 'test this entry instead'),
  ).action(async (name: string | undefined, options: ServerOptions & { file?: string }) => {
    await runAction(async () => {
      const client = clientFor(options);
      if (!name && !options.file) throw new Error('name a server, or pass --file.');
      const config = options.file ? await fromFile(options.file) : await client.getMcpServer(name!);
      const result = await client.testMcpServer(config);
      if (result.ok) print(chalk.green(`${config.name}: connected over ${result.transport ?? config.type ?? 'stdio'}, ${result.toolCount ?? 0} tools.\n`));
      else {
        print(chalk.red(`${config.name}: ${result.error}\n`));
        process.exitCode = 1;
      }
    });
  });

  return new Command('mcp')
    .description('MCP servers: list, show, add, edit, duplicate, delete, test (through the server)')
    .addCommand(list, { isDefault: true })
    .addCommand(show)
    .addCommand(add)
    .addCommand(edit)
    .addCommand(duplicate)
    .addCommand(remove)
    .addCommand(test);
}
