/**
 * Connection management commands for Syndatis CLI
 */

import { ConnectionService } from '@syndatis-agent/core/services/ConnectionService';
import { isAgentProvider, type ConnectionConfig } from '@syndatis-agent/core/types/connection';
import chalk from 'chalk';
import { Command } from 'commander';
import inquirer from 'inquirer';
import ora from 'ora';

import type { ServerClient } from '../lib/server-client.js';
import { clientFor, print, runAction, withServerOptions, type ServerOptions } from '../lib/server-command.js';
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
    .addCommand(createConnectionsLoginCommand());

  return command;
}

// ===============================================================================================
// LIST COMMAND
// ===============================================================================================

function createConnectionsListCommand(): Command {
  return new Command('list')
    .alias('ls')
    .description('List all connections')
    .option('-v, --verbose', 'Show detailed information')
    .action(async (options) => {
    try {
      const spinner = ora('Loading connections...').start();
      const connections = await ConnectionService.listConnections();
      spinner.stop();

      if (connections.length === 0) {
        console.log(chalk.yellow('No connections found.'));
        console.log(chalk.cyan('Use "syndatis-cli connections add" to create a connection.'));
        return;
      }

      console.log(chalk.cyan(`\n📡 Found ${connections.length} connection(s)\n`));
      // The star lives in ~/.synagent/.env, which the server reads too.
      const starred = ConnectionService.getDefaultConnectionId();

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
        }
        console.log('');
      }
    } catch (error) {
      console.error(chalk.red(`Error: ${error instanceof Error ? error.message : String(error)}`));
      process.exit(1);
    }
  });
}

// ===============================================================================================
// ADD COMMAND
// ===============================================================================================

function createConnectionsAddCommand(): Command {
  return new Command('add')
    .description('Add a new connection')
    .option('--non-interactive', 'Do not prompt for missing fields (fail fast)', false)
    .option('--provider <provider>', 'Provider name (openai, anthropic, etc.)')
    .option('--name <name>', 'Connection name')
    .option('--api-key <key>', 'API key')
    .option('--base-url <url>', 'Base URL (for OpenAI-compatible)')
    .option('--model <model>', 'Model name')
    .action(async (options) => {
    try {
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
            { name: 'Ollama (local)', value: 'ollama' },
            { name: 'LM Studio (local)', value: 'lmstudio' },
            { name: 'OpenAI-compatible', value: 'openai-compatible' },
            { name: 'OpenRouter', value: 'openrouter' },
            { name: 'Chutes', value: 'chutes' }
          ]
        },
        {
          type: 'input',
          name: 'name',
          message: 'Connection name:',
          validate: (input: string) => input.trim().length > 0 || 'Name is required'
        },
        {
          type: 'input',
          name: 'apiKey',
          message: 'API Key (leave empty for local providers):',
          when: (answers: any) => !['ollama', 'lmstudio'].includes(answers.provider),
          mask: '*'
        },
        {
          type: 'input',
          name: 'baseUrl',
          message: 'Base URL (for OpenAI-compatible, Ollama, LM Studio):',
          when: (answers: any) => ['openai-compatible', 'ollama', 'lmstudio'].includes(answers.provider),
          default: (answers: any) => {
            if (answers.provider === 'ollama') return 'http://localhost:11434';
            if (answers.provider === 'lmstudio') return 'http://localhost:1234/v1';
            if (answers.provider === 'openai-compatible') return '';
            return '';
          }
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
              case 'ollama': return 'llama2';
              case 'lmstudio': return 'local-model';
              case 'openai-compatible': return '';
              case 'openrouter': return 'openai/gpt-4';
              case 'chutes': return 'llama3.1-8b';
              default: return '';
            }
          }
        }
      ] as any);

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

      const provider = options.provider.toLowerCase();
      const isLocalProvider = ['ollama', 'lmstudio'].includes(provider);
      const needsApiKey = !isLocalProvider && provider !== 'openai-compatible';

      if (needsApiKey && !options.apiKey) {
        throw new Error(`API key is required for ${options.provider}`);
      }

      if (provider === 'openai-compatible' && !options.baseUrl) {
        throw new Error('Base URL is required for OpenAI-compatible provider');
      }

      if (!options.model && provider !== 'openai-compatible') {
        throw new Error('Model is required');
      }

      // Create connection config
      const connectionId = ConnectionService.generateConnectionId(options.name);
      const config: ConnectionConfig = {
        id: connectionId,
        name: options.name,
        provider: provider,
        apiKey: options.apiKey || undefined,
        baseUrl: options.baseUrl || undefined,
        model: options.model || undefined
      };

      const spinner = ora('Creating connection...').start();
      try {
        const created = await ConnectionService.createConnection(config);
        spinner.succeed(chalk.green(`Connection created: ${created.name} (${created.id})`));
        console.log(chalk.cyan('\nNext steps:'));
        console.log(`  • Use "syndatis-cli connections test ${created.id}" to verify the connection`);
        console.log(`  • Use "syndatis-cli personas add" to create a persona that uses this connection`);
        console.log(`  • Use "syndatis-cli chat" to start chatting\n`);
      } catch (error: any) {
        spinner.fail('Failed to create connection');
        throw error;
      }
    } catch (error) {
      console.error(chalk.red(`\n❌ Error: ${error instanceof Error ? error.message : String(error)}\n`));
      process.exit(1);
    }
  });
}

// ===============================================================================================
// EDIT COMMAND
// ===============================================================================================

function createConnectionsEditCommand(): Command {
  return new Command('edit')
    .description('Edit a connection')
    .argument('<id>', 'Connection ID')
    .action(async (id) => {
    try {
      const spinner = ora(`Loading connection '${id}'...`).start();
      const existing = await ConnectionService.getConnection(id);
      spinner.stop();

      if (!existing) {
        console.error(chalk.red(`Connection not found: ${id}`));
        process.exit(1);
      }

      console.log(chalk.cyan(`\nEditing connection: ${existing.name} (${existing.id})\n`));

      const answers = await inquirer.prompt([
        {
          type: 'input',
          name: 'name',
          message: 'Name:',
          default: existing.name
        },
        {
          type: 'input',
          name: 'apiKey',
          message: 'API Key:',
          default: existing.apiKey || '',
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
        }
      ] as any);

      const updates: Partial<ConnectionConfig> = {
        name: answers.name,
        apiKey: answers.apiKey || undefined,
        baseUrl: answers.baseUrl || undefined,
        model: answers.model || undefined
      };

      const updateSpinner = ora('Updating connection...').start();
      try {
        const updated = await ConnectionService.updateConnection(id, updates);
        updateSpinner.succeed(chalk.green(`Connection updated: ${updated?.name || id}`));
      } catch (error: any) {
        updateSpinner.fail('Failed to update connection');
        throw error;
      }
    } catch (error) {
      console.error(chalk.red(`\n❌ Error: ${error instanceof Error ? error.message : String(error)}\n`));
      process.exit(1);
    }
  });
}

// ===============================================================================================
// DELETE COMMAND
// ===============================================================================================

function createConnectionsDeleteCommand(): Command {
  return new Command('delete')
    .description('Delete a connection')
    .argument('<id>', 'Connection ID')
    .option('-f, --force', 'Skip confirmation')
    .action(async (id, options) => {
    try {
      const spinner = ora(`Checking connection '${id}'...`).start();
      const existing = await ConnectionService.getConnection(id);
      spinner.stop();

      if (!existing) {
        console.error(chalk.red(`Connection not found: ${id}`));
        process.exit(1);
      }

      if (!options.force) {
        const { confirm } = await inquirer.prompt([
          {
            type: 'confirm',
            name: 'confirm',
            message: `Are you sure you want to delete connection '${existing.name}' (${id})?`,
            default: false
          }
        ] as any);

        if (!confirm) {
          console.log(chalk.yellow('Cancelled.'));
          return;
        }
      }

      const deleteSpinner = ora('Deleting connection...').start();
      try {
        const deleted = await ConnectionService.deleteConnection(id);
        if (deleted) {
          deleteSpinner.succeed(chalk.green(`Connection deleted: ${existing.name}`));
        } else {
          deleteSpinner.fail('Connection not found');
          process.exit(1);
        }
      } catch (error: any) {
        deleteSpinner.fail('Failed to delete connection');
        throw error;
      }
    } catch (error) {
      console.error(chalk.red(`\n❌ Error: ${error instanceof Error ? error.message : String(error)}\n`));
      process.exit(1);
    }
  });
}

// ===============================================================================================
// TEST COMMAND
// ===============================================================================================

function createConnectionsTestCommand(): Command {
  return new Command('test')
    .description('Test a connection')
    .argument('<id>', 'Connection ID')
    .action(async (id) => {
    try {
      const spinner = ora(`Loading connection '${id}'...`).start();
      const connection = await ConnectionService.getConnection(id);
      spinner.stop();

      if (!connection) {
        console.error(chalk.red(`Connection not found: ${id}`));
        process.exit(1);
      }

      if (isAgentProvider(connection.provider)) {
        // A CLI connection is tested by asking whether its CLI is signed in.
        console.log(chalk.cyan(`${connection.name} drives the ${connection.provider} CLI; its sign-in, from the server:\n`));
        await printAgentStatus(clientFor({}), id, false);
        return;
      }

      console.log(chalk.cyan(`\nTesting connection: ${connection.name} (${connection.provider})\n`));

      const testSpinner = ora('Testing...').start();
      const result = await ConnectionService.testConnection(connection);

      if (result.success) {
        testSpinner.succeed(chalk.green('✅ Connection test passed!'));
        console.log(chalk.green('\nThe connection configuration is valid.\n'));
      } else {
        testSpinner.fail(chalk.red('❌ Connection test failed'));
        console.error(chalk.red(`\nError: ${result.error}\n`));
        process.exit(1);
      }
    } catch (error) {
      console.error(chalk.red(`\n❌ Error: ${error instanceof Error ? error.message : String(error)}\n`));
      process.exit(1);
    }
  });
}

// ===============================================================================================
// DUPLICATE COMMAND
// ===============================================================================================

function createConnectionsDuplicateCommand(): Command {
  return new Command('duplicate')
    .description('Duplicate a connection')
    .argument('<id>', 'Connection ID')
    .option('-n, --name <name>', 'Name for the duplicated connection')
    .action(async (id, options) => {
    try {
      const spinner = ora(`Loading connection '${id}'...`).start();
      const source = await ConnectionService.getConnection(id);
      spinner.stop();

      if (!source) {
        console.error(chalk.red(`Connection not found: ${id}`));
        process.exit(1);
      }

      const name = options.name || `${source.name} (Copy)`;

      const duplicateSpinner = ora('Duplicating connection...').start();
      try {
        const duplicated = await ConnectionService.duplicateConnection(id, name);
        duplicateSpinner.succeed(chalk.green(`Connection duplicated: ${duplicated?.name} (${duplicated?.id})`));
      } catch (error: any) {
        duplicateSpinner.fail('Failed to duplicate connection');
        throw error;
      }
    } catch (error) {
      console.error(chalk.red(`\n❌ Error: ${error instanceof Error ? error.message : String(error)}\n`));
      process.exit(1);
    }
  });
}

// ===============================================================================================
// SHOW COMMAND
// ===============================================================================================

function createConnectionsShowCommand(): Command {
  return new Command('show')
    .description('Show connection details')
    .argument('<id>', 'Connection ID')
    .action(async (id) => {
    try {
      const spinner = ora(`Loading connection '${id}'...`).start();
      const connection = await ConnectionService.getConnection(id);
      spinner.stop();

      if (!connection) {
        console.error(chalk.red(`Connection not found: ${id}`));
        process.exit(1);
      }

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
      console.log('');
    } catch (error) {
      console.error(chalk.red(`\n❌ Error: ${error instanceof Error ? error.message : String(error)}\n`));
      process.exit(1);
    }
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
  return new Command(verb)
    .description(active ? 'Let new work run on a deactivated connection again' : 'Keep a connection but run nothing new on it (out of credit, say)')
    .argument('<id>', 'Connection ID')
    .action(async (id: string) => {
      await runAction(async () => {
        const updated = await ConnectionService.setConnectionActive(id, active);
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
      .description('Show or set the starred default: where new chats start (may be a Claude Code / Codex connection)')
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
// CLAUDE CODE / CODEX SIGN-IN (held by the server)
// ===============================================================================================

async function printAgentStatus(client: ServerClient, id: string, usage: boolean): Promise<void> {
  print(formatAgentStatus(id, await client.getAgentStatus(id, { usage })));
}

function createConnectionsAgentStatusCommand(): Command {
  return withServerOptions(
    new Command('status')
      .description('Whether a Claude Code / Codex connection is signed in, and its plan usage with --usage')
      .argument('<id>', 'Connection ID')
      .option('-u, --usage', 'also read the plan usage'),
  ).action(async (id: string, options: ServerOptions & { usage?: boolean }) => {
    await runAction(async () => printAgentStatus(clientFor(options), id, options.usage === true));
  });
}

function createConnectionsLoginCommand(): Command {
  return withServerOptions(
    new Command('login')
      .description('Sign a Claude Code / Codex connection in: prints the link (and code) to open, then waits')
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
