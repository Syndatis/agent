/**
 * Connection management commands for Syndatis CLI.
 *
 * Everything goes through the server's `/api/connections` routes, as the
 * desktop's Connection Editor does: the server owns `~/.synagent/connections`
 * and the defaults, and probes what a new connection's model accepts. A
 * command finds (or starts) the server through `server-discovery.ts`.
 */

import { readFile, writeFile } from 'node:fs/promises';

import type { RecordUpdates } from '@syndatis-agent/api-client';
import { isTextConnection, OPENAI_COMPATIBLE_PRESETS, withCurrentProvider, type ConnectionConfig } from '@syndatis-agent/core/types/connection';
import chalk from 'chalk';
import { Command } from 'commander';
import inquirer from 'inquirer';
import ora from 'ora';

import type { ServerClient } from '../lib/server-client.js';
import { clientFor, loading, print, runAction, withServerOptions, type ServerOptions } from '../lib/server-command.js';
import { resolveConnectionRef } from '../lib/session-actions.js';
import { formatAgentStatus, formatNativeDefault } from '../lib/views.js';

export function createConnectionsCommand(): Command {
  const command = new Command('connections')
    .description('Manage LLM connections')
    .addCommand(createConnectionsListCommand())
    .addCommand(createConnectionsAddCommand())
    .addCommand(createConnectionsEditCommand())
    .addCommand(createConnectionsDeleteCommand())
    .addCommand(createConnectionsTestCommand())
    .addCommand(createConnectionsDuplicateCommand())
    .addCommand(createConnectionsShowCommand())
    .addCommand(createConnectionsActiveCommand('activate'))
    .addCommand(createConnectionsActiveCommand('deactivate'))
    .addCommand(createConnectionsDefaultCommand())
    .addCommand(createConnectionsDefaultNativeCommand())
    .addCommand(createConnectionsAgentStatusCommand())
    .addCommand(createConnectionsLoginCommand())
    .addCommand(createConnectionsExportCommand())
    .addCommand(createConnectionsImportCommand());

  return command;
}

// ===============================================================================================
// LIST COMMAND
// ===============================================================================================

function createConnectionsListCommand(): Command {
  return withServerOptions(
    new Command('list')
    .alias('ls')
    .description('List all connections')
    .option('-v, --verbose', 'Show detailed information')
  ).action(async (options) => {
    await runAction(async () => {
      const client = clientFor(options);
      const connections = await loading('Loading connections...', () => client.listConnections());

      if (connections.length === 0) {
        console.log(chalk.yellow('No connections found.'));
        console.log(chalk.cyan('Use "syndatis-cli connections add" to create a connection.'));
        return;
      }

      console.log(chalk.cyan(`\n📡 Found ${connections.length} connection(s)\n`));
      const starred = await client.getDefaultConnectionId().catch(() => undefined);

      for (const conn of connections) {
        const tags = [conn.id === starred ? chalk.yellow('★ default') : '', conn.active === false ? chalk.red('[inactive]') : '']
          .filter(Boolean)
          .join(' ');
        console.log(`${chalk.bold(`  ${conn.name}`)}${tags ? `  ${tags}` : ''}`);
        console.log(`    ID: ${chalk.yellow(conn.id)}`);
        console.log(`    Provider: ${chalk.yellow(conn.provider)}`);
        console.log(`    Model: ${chalk.yellow(conn.model || 'default')}`);
        if (options.verbose) {
          console.log(`    Base URL: ${conn.baseUrl || 'default'}`);
          if (conn.fallbackConnectionId) console.log(`    Fallback: ${conn.fallbackConnectionId}`);
        }
        console.log('');
      }
    });
  });
}

// ===============================================================================================
// ADD COMMAND
// ===============================================================================================

/** The preset the add prompt's "Server" answer names, if any. */
const presetOf = (id: unknown) => OPENAI_COMPATIBLE_PRESETS.find((preset) => preset.id === id);

function createConnectionsAddCommand(): Command {
  return withServerOptions(
    new Command('add')
    .description('Add a new connection')
    .option('--non-interactive', 'Do not prompt for missing fields (fail fast)', false)
    .option('--provider <provider>', 'Provider name (openai, anthropic, gemini, mistral, openai-compatible)')
    .option('--name <name>', 'Connection name')
    .option('--api-key <key>', 'API key')
    .option('--base-url <url>', 'Base URL (for OpenAI-compatible: LM Studio, Ollama, OpenRouter, Chutes, llama.cpp, …)')
    .option('--model <model>', 'Model name')
    .option('--fallback <id>', 'Connection that answers while this one cannot')
  , 'server-api-key').action(async (options) => {
    await runAction(async () => {
      // `--api-key` here is the connection's own key, never the server's.
      const client = clientFor({ server: options.server, serverApiKey: options.serverApiKey, start: options.start });
      // Determine if we need interactive mode
      // Need it if required fields are missing AND non-interactive is not set
      const needsInteractive = (!options.provider || !options.name) && !options.nonInteractive;
      
      if (needsInteractive) {
      // Interactive mode
      const answers = await inquirer.prompt([
        {
          type: 'select',
          name: 'provider',
          message: 'Select provider:',
          choices: [
            { name: 'OpenAI', value: 'openai' },
            { name: 'Anthropic (Claude)', value: 'anthropic' },
            { name: 'Google Gemini', value: 'gemini' },
            { name: 'Mistral AI', value: 'mistral' },
            { name: 'OpenAI-compatible (LM Studio, Ollama, OpenRouter, Chutes, llama.cpp, …)', value: 'openai-compatible' }
          ]
        },
        {
          type: 'select',
          name: 'preset',
          message: 'Server:',
          when: (answers: any) => answers.provider === 'openai-compatible',
          choices: [
            ...OPENAI_COMPATIBLE_PRESETS.map((p) => ({ name: `${p.label} (${p.baseUrl})`, value: p.id })),
            { name: 'Another server (type its base URL)', value: '' }
          ]
        },
        {
          type: 'input',
          name: 'name',
          message: 'Connection name:',
          validate: (input: string) => input.trim().length > 0 || 'Name is required'
        },
        {
          // A password prompt: what is typed is not echoed.
          type: 'password',
          name: 'apiKey',
          message: (answers: any) => answers.provider === 'openai-compatible' ? 'API Key (leave empty if the server takes none):' : 'API Key:',
          when: (answers: any) => presetOf(answers.preset)?.requiresApiKey !== false,
          mask: '*'
        },
        {
          type: 'input',
          name: 'baseUrl',
          message: 'Base URL (ending in /v1):',
          when: (answers: any) => answers.provider === 'openai-compatible',
          default: (answers: any) => presetOf(answers.preset)?.baseUrl ?? ''
        },
        {
          type: 'input',
          name: 'model',
          message: 'Model name:',
          default: (answers: any) => {
            switch (answers.provider) {
              case 'openai': return 'gpt-4';
              case 'anthropic': return 'claude-3-5-sonnet-20241022';
              case 'gemini': return 'gemini-2.0-flash-001';
              case 'mistral': return 'mistral-large-latest';
              default: return '';
            }
          }
        }
      ]);

        options.provider = answers.provider;
        options.name = answers.name;
        options.apiKey = answers.apiKey;
        options.baseUrl = answers.baseUrl;
        options.model = answers.model;
      }

      // Validate required fields
      if (!options.name) {
        throw new Error('Connection name is required');
      }

      if (!options.provider) {
        throw new Error('Provider is required');
      }

      // A retired provider name (`--provider ollama`) is the openai-compatible connection at its address.
      const named = withCurrentProvider({ provider: options.provider.toLowerCase(), baseUrl: options.baseUrl || undefined });
      const provider = named.provider;
      options.baseUrl = named.baseUrl;
      const needsApiKey = provider !== 'openai-compatible';

      if (needsApiKey && !options.apiKey) {
        throw new Error(`API key is required for ${options.provider}`);
      }

      if (provider === 'openai-compatible' && !options.baseUrl) {
        throw new Error('Base URL is required for OpenAI-compatible provider');
      }

      if (!options.model && provider !== 'openai-compatible') {
        throw new Error('Model is required');
      }

      // No id: the server makes one from the name.
      const config: ConnectionConfig = {
        id: '',
        name: options.name,
        provider: provider,
        apiKey: options.apiKey || undefined,
        baseUrl: options.baseUrl || undefined,
        model: options.model || undefined,
        fallbackConnectionId: options.fallback || undefined
      };

      const spinner = ora('Creating connection...').start();
      try {
        const created = await client.createConnection(config);
        spinner.succeed(chalk.green(`Connection created: ${created.name} (${created.id})`));
        console.log(chalk.cyan('\nNext steps:'));
        console.log(`  • Use "syndatis-cli connections test ${created.id}" to verify the connection`);
        console.log(`  • Use "syndatis-cli personas add" to create a persona that uses this connection`);
        console.log(`  • Use "syndatis-cli chat" to start chatting\n`);
      } catch (error: any) {
        spinner.fail('Failed to create connection');
        throw error;
      }
    });
  });
}

// ===============================================================================================
// EDIT COMMAND
// ===============================================================================================

function createConnectionsEditCommand(): Command {
  return withServerOptions(
    new Command('edit')
    .description('Edit a connection')
    .argument('<id>', 'Connection ID')
  ).action(async (id, options) => {
    await runAction(async () => {
      const client = clientFor(options);
      const existing = await loading(`Loading connection '${id}'...`, () => client.findConnection(id));

      if (!existing) throw new Error(`Connection not found: ${id}`);

      const others = isTextConnection(existing)
        ? (await client.listConnections()).filter((c) => c.id !== existing.id && isTextConnection(c))
        : [];

      console.log(chalk.cyan(`\nEditing connection: ${existing.name} (${existing.id})\n`));

      const answers = await inquirer.prompt([
        {
          type: 'input',
          name: 'name',
          message: 'Name:',
          default: existing.name
        },
        {
          // Never the stored key as a default: an input prompt prints its
          // default in full. An empty answer keeps the key.
          type: 'password',
          name: 'apiKey',
          message: existing.apiKey ? 'API Key (leave empty to keep the current one):' : 'API Key:',
          mask: '*'
        },
        {
          type: 'input',
          name: 'baseUrl',
          message: 'Base URL:',
          default: existing.baseUrl || ''
        },
        {
          type: 'input',
          name: 'model',
          message: 'Model:',
          default: existing.model || ''
        },
        {
          type: 'select',
          name: 'fallbackConnectionId',
          message: 'Fallback connection (answers while this one cannot):',
          when: () => others.length > 0,
          choices: [{ name: 'None', value: '' }, ...others.map((c) => ({ name: `${c.name} (${c.id})`, value: c.id }))],
          default: existing.fallbackConnectionId || ''
        }
      ]);

      // An emptied field (Backspace on the shown default) goes as null, which
      // the server removes. An empty key keeps the saved one: it is never shown.
      const updates: RecordUpdates<ConnectionConfig> = {
        name: answers.name,
        apiKey: answers.apiKey || undefined,
        baseUrl: answers.baseUrl || null,
        model: answers.model || null,
        ...(others.length > 0 ? { fallbackConnectionId: answers.fallbackConnectionId || null } : {})
      };

      const updateSpinner = ora('Updating connection...').start();
      try {
        const updated = await client.updateConnection(id, updates);
        updateSpinner.succeed(chalk.green(`Connection updated: ${updated?.name || id}`));
      } catch (error: any) {
        updateSpinner.fail('Failed to update connection');
        throw error;
      }
    });
  });
}

// ===============================================================================================
// DELETE COMMAND
// ===============================================================================================

function createConnectionsDeleteCommand(): Command {
  return withServerOptions(
    new Command('delete')
    .description('Delete a connection')
    .argument('<id>', 'Connection ID')
    .option('-f, --force', 'Skip confirmation')
  ).action(async (id, options) => {
    await runAction(async () => {
      const client = clientFor(options);
      const existing = await loading(`Checking connection '${id}'...`, () => client.findConnection(id));

      if (!existing) throw new Error(`Connection not found: ${id}`);

      if (!options.force) {
        const { confirm } = await inquirer.prompt([
          {
            type: 'confirm',
            name: 'confirm',
            message: `Are you sure you want to delete connection '${existing.name}' (${id})?`,
            default: false
          }
        ]);

        if (!confirm) {
          console.log(chalk.yellow('Cancelled.'));
          return;
        }
      }

      const deleteSpinner = ora('Deleting connection...').start();
      try {
        const deleted = await client.deleteConnection(id);
        if (deleted) {
          deleteSpinner.succeed(chalk.green(`Connection deleted: ${existing.name}`));
        } else {
          deleteSpinner.fail('Connection not found');
          process.exitCode = 1;
        }
      } catch (error: any) {
        deleteSpinner.fail('Failed to delete connection');
        throw error;
      }
    });
  });
}

// ===============================================================================================
// TEST COMMAND
// ===============================================================================================

function createConnectionsTestCommand(): Command {
  return withServerOptions(
    new Command('test')
    .description('Test a connection')
    .argument('<id>', 'Connection ID')
  ).action(async (id, options) => {
    await runAction(async () => {
      const client = clientFor(options);
      const connection = await loading(`Loading connection '${id}'...`, () => client.findConnection(id));

      if (!connection) throw new Error(`Connection not found: ${id}`);

      console.log(chalk.cyan(`\nTesting connection: ${connection.name} (${connection.provider})\n`));

      const testSpinner = ora('Testing...').start();
      const result = await client.testConnection(connection).catch((error: unknown) => {
        testSpinner.fail(chalk.red('❌ Connection test failed'));
        throw error;
      });

      if (result.auth) {
        // A coding-agent connection: the server asked the agent whether it is ready.
        testSpinner.stop();
        print(formatAgentStatus(id, { auth: result.auth }));
        if (!result.success) process.exitCode = 1;
        return;
      }
      if (result.success) {
        testSpinner.succeed(chalk.green('✅ Connection test passed!'));
        console.log(chalk.green('\nThe connection configuration is valid.\n'));
        const m = result.modalities;
        if (m) console.log(`Input it accepts: images ${m.image === undefined ? 'unknown' : m.image ? 'yes' : 'no'}, audio ${m.audio === undefined ? 'unknown' : m.audio ? 'yes' : 'no'}\n`);
      } else {
        testSpinner.fail(chalk.red('❌ Connection test failed'));
        console.error(chalk.red(`\nError: ${result.error}\n`));
        process.exitCode = 1;
      }
    });
  });
}

// ===============================================================================================
// DUPLICATE COMMAND
// ===============================================================================================

function createConnectionsDuplicateCommand(): Command {
  return withServerOptions(
    new Command('duplicate')
    .description('Duplicate a connection')
    .argument('<id>', 'Connection ID')
    .option('-n, --name <name>', 'Name for the duplicated connection')
  ).action(async (id, options) => {
    await runAction(async () => {
      const client = clientFor(options);
      const source = await loading(`Loading connection '${id}'...`, () => client.findConnection(id));

      if (!source) throw new Error(`Connection not found: ${id}`);

      const name = options.name || `${source.name} (Copy)`;

      const duplicateSpinner = ora('Duplicating connection...').start();
      try {
        const duplicated = await client.duplicateConnection(id, name);
        duplicateSpinner.succeed(chalk.green(`Connection duplicated: ${duplicated?.name} (${duplicated?.id})`));
      } catch (error: any) {
        duplicateSpinner.fail('Failed to duplicate connection');
        throw error;
      }
    });
  });
}

// ===============================================================================================
// SHOW COMMAND
// ===============================================================================================

function createConnectionsShowCommand(): Command {
  return withServerOptions(
    new Command('show')
    .description('Show connection details')
    .argument('<id>', 'Connection ID')
  ).action(async (id, options) => {
    await runAction(async () => {
      const client = clientFor(options);
      const connection = await loading(`Loading connection '${id}'...`, () => client.findConnection(id));

      if (!connection) throw new Error(`Connection not found: ${id}`);

      console.log(chalk.cyan(`\n📡 Connection Details\n`));
      console.log(chalk.bold(`ID:        ${connection.id}`));
      console.log(chalk.bold(`Name:      ${connection.name}`));
      console.log(chalk.bold(`Provider:  ${connection.provider}`));
      console.log(chalk.bold(`Model:     ${connection.model || 'default'}`));
      if (connection.baseUrl) {
        console.log(chalk.bold(`Base URL:  ${connection.baseUrl}`));
      }
      if (connection.timeout) {
        console.log(chalk.bold(`Timeout:   ${connection.timeout}ms`));
      }
      if (connection.fallbackConnectionId) {
        console.log(chalk.bold(`Fallback:  ${connection.fallbackConnectionId}`));
      }
      if (connection.active === false) {
        console.log(chalk.bold(`Status:    ${chalk.red('deactivated')}`));
      }
      console.log('');
    });
  });
}

// ===============================================================================================
// ACTIVATE / DEACTIVATE
// ===============================================================================================

/**
 * A connection out of credit is deactivated rather than deleted: nothing new
 * runs on it, and pickers leave it out, until it is activated again.
 */
function createConnectionsActiveCommand(verb: 'activate' | 'deactivate'): Command {
  const active = verb === 'activate';
  return withServerOptions(
    new Command(verb)
      .description(active ? 'Let new work run on a deactivated connection again' : 'Keep a connection but run nothing new on it (out of credit, say)')
      .argument('<id>', 'Connection ID'),
  ).action(async (id: string, options: ServerOptions) => {
      await runAction(async () => {
        const updated = await clientFor(options).setConnectionActive(id, active);
        if (!updated) throw new Error(`Connection not found: ${id}`);
        print(chalk.green(`${updated.name} (${updated.id}) is ${active ? 'active' : 'deactivated'}.\n`));
      });
    });
}

// ===============================================================================================
// DEFAULTS (held by the server)
// ===============================================================================================

async function resolveOnServer(client: ServerClient, ref: string): Promise<string> {
  return resolveConnectionRef(await client.listConnections(), ref).id;
}

function createConnectionsDefaultCommand(): Command {
  return withServerOptions(
    new Command('default')
      .description('Show or set the starred default: where new chats start (may be a coding-agent connection)')
      .argument('[id]', 'connection id or name to star')
      .option('--clear', 'remove the star'),
  ).action(async (ref: string | undefined, options: ServerOptions & { clear?: boolean }) => {
    await runAction(async () => {
      const client = clientFor(options);
      if (options.clear) {
        await client.setDefaultConnectionId(null);
        print('No connection is starred now.\n');
        return;
      }
      if (!ref) {
        const id = await client.getDefaultConnectionId();
        print(id ? `Default connection: ${chalk.yellow(id)}\n` : 'No connection is starred.\n');
        return;
      }
      const id = await client.setDefaultConnectionId(await resolveOnServer(client, ref));
      print(chalk.green(`Default connection: ${id}\n`));
    });
  });
}

function createConnectionsDefaultNativeCommand(): Command {
  return withServerOptions(
    new Command('default-native')
      .description('Show or set the default native connection: what workflows, personas and titles run on (text only)')
      .argument('[id]', 'connection id or name')
      .option('--clear', 'choose none (the server then falls back, and says to what)'),
  ).action(async (ref: string | undefined, options: ServerOptions & { clear?: boolean }) => {
    await runAction(async () => {
      const client = clientFor(options);
      try {
        const native = options.clear
          ? await client.setDefaultNativeConnectionId(null)
          : ref
            ? await client.setDefaultNativeConnectionId(await resolveOnServer(client, ref))
            : await client.getDefaultNativeConnection();
        print(formatNativeDefault(native));
      } catch (error) {
        // A server older than the route reads "default-native" as a connection id.
        if (error instanceof Error && /not found/i.test(error.message) && /default-native/.test(error.message)) {
          throw new Error('this server has no default native connection yet (it predates the route); restart it on a newer build.');
        }
        throw error;
      }
    });
  });
}

// ===============================================================================================
// CODING-AGENT STATUS AND SIGN-IN (held by the server)
// ===============================================================================================

async function printAgentStatus(client: ServerClient, id: string, usage: boolean): Promise<void> {
  print(formatAgentStatus(id, await client.getAgentStatus(id, { usage })));
}

function createConnectionsAgentStatusCommand(): Command {
  return withServerOptions(
    new Command('status')
      .description('Whether a coding-agent connection (Claude Code, Codex, Antigravity, Mistral Agents) is ready, and the plan usage of Claude Code / Codex with --usage')
      .argument('<id>', 'Connection ID')
      .option('-u, --usage', 'also read the plan usage'),
  ).action(async (id: string, options: ServerOptions & { usage?: boolean }) => {
    await runAction(async () => printAgentStatus(clientFor(options), id, options.usage === true));
  });
}

function createConnectionsLoginCommand(): Command {
  return withServerOptions(
    new Command('login')
      .description('Sign a Claude Code, Codex or Mistral Agents connection in: prints the link (and code) to open, then waits (Antigravity signs in with agy in a terminal)')
      .argument('<id>', 'Connection ID')
      .option('--timeout <seconds>', 'give up after this long', '600'),
  ).action(async (id: string, options: ServerOptions & { timeout?: string }) => {
    await runAction(async () => {
      const client = clientFor(options);
      let login = await client.startAgentLogin(id);
      let shown = '';
      const deadline = Date.now() + Number(options.timeout ?? 600) * 1000;
      const cancel = () => {
        void client.cancelAgentLogin(id, login.id).catch(() => {});
        process.exitCode = 130;
      };
      process.once('SIGINT', cancel);
      try {
        while (login.state === 'waiting') {
          const say = [login.url ? `Open ${chalk.underline(login.url)}` : '', login.code ? `code ${chalk.bold(login.code)}` : '', login.message ?? '']
            .filter(Boolean)
            .join(' · ');
          if (say && say !== shown) {
            shown = say;
            print(`${say}\n`);
          }
          if (Date.now() > deadline) {
            await client.cancelAgentLogin(id, login.id).catch(() => undefined);
            throw new Error('the sign-in did not finish in time; cancelled.');
          }
          await new Promise((r) => setTimeout(r, 2_000));
          if (process.exitCode === 130) return;
          login = await client.getAgentLogin(id, login.id);
        }
      } finally {
        process.removeListener('SIGINT', cancel);
      }
      if (login.state === 'succeeded') print(chalk.green('Signed in.\n'));
      else throw new Error(`sign-in ${login.state}${login.error ? `: ${login.error}` : ''}`);
    });
  });
}

// ===============================================================================================
// EXPORT / IMPORT
// ===============================================================================================

function createConnectionsExportCommand(): Command {
  return withServerOptions(
    new Command('export')
      .description('Print a connection as JSON (as the desktop exports it), or write it to a file')
      .argument('<id>', 'Connection ID')
      .option('-o, --output <file>', 'write it here instead'),
  ).action(async (id: string, options: ServerOptions & { output?: string }) => {
    await runAction(async () => {
      const json = await clientFor(options).exportConnection(id);
      if (options.output) {
        await writeFile(options.output, json.endsWith('\n') ? json : `${json}\n`, { mode: 0o600 });
        print(chalk.green(`Wrote ${id} to ${options.output} (it may hold the API key; mode 0600).\n`));
      } else {
        print(json.endsWith('\n') ? json : `${json}\n`);
      }
    });
  });
}

function createConnectionsImportCommand(): Command {
  return withServerOptions(
    new Command('import').description('Add a connection from a JSON file made by export').argument('<file>', 'the JSON file'),
  ).action(async (file: string, options: ServerOptions) => {
    await runAction(async () => {
      const created = await clientFor(options).importConnection(await readFile(file, 'utf8'));
      print(chalk.green(`Connection imported: ${created.name} (${created.id})\n`));
    });
  });
}
