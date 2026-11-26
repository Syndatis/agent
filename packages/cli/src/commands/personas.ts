/**
 * Persona management commands for Syndatis CLI.
 *
 * Everything goes through the server's `/api/personas` routes, as the
 * desktop's Persona Editor does: the server owns `~/.synagent/personas` and
 * the prompt files a persona's `systemPrompt` is saved to. A command finds
 * (or starts) the server through `server-discovery.ts`.
 */

import { readFile, writeFile } from 'node:fs/promises';

import type { RecordUpdates } from '@syndatis-agent/api-client';
import type { PersonaConfig } from '@syndatis-agent/core/services/PersonaService';
import type { ConnectionConfig } from '@syndatis-agent/core/types/connection';
import chalk from 'chalk';
import { Command } from 'commander';
import inquirer from 'inquirer';
import ora from 'ora';

import { clientFor, loading, print, runAction, withServerOptions, type ServerOptions } from '../lib/server-command.js';

export function createPersonasCommand(): Command {
  const command = new Command('personas')
    .description('Manage personas')
    .addCommand(createPersonasListCommand())
    .addCommand(createPersonasAddCommand())
    .addCommand(createPersonasEditCommand())
    .addCommand(createPersonasDeleteCommand())
    .addCommand(createPersonasDuplicateCommand())
    .addCommand(createPersonasShowCommand())
    .addCommand(createPersonasExportCommand())
    .addCommand(createPersonasImportCommand());

  return command;
}

// ===============================================================================================
// LIST COMMAND
// ===============================================================================================

function createPersonasListCommand(): Command {
  return withServerOptions(
    new Command('list')
    .alias('ls')
    .description('List all personas')
    .option('-v, --verbose', 'Show detailed information including connections')
  ).action(async (options) => {
    await runAction(async () => {
      const client = clientFor(options);
      const [personas, connectionList] = await loading('Loading personas...', () => Promise.all([
        client.listPersonas(),
        client.listConnections().catch((): ConnectionConfig[] => []),
      ]));
      const connectionsById = new Map(connectionList.map((c): [string, ConnectionConfig] => [c.id, c]));

      if (personas.length === 0) {
        console.log(chalk.yellow('No personas found.'));
        console.log(chalk.cyan('Use "syndatis-cli personas add" to create a persona.'));
        return;
      }

      console.log(chalk.cyan(`\n👥 Found ${personas.length} persona(s)\n`));

      for (const persona of personas) {
        console.log(chalk.bold(`  ${persona.name}`));
        console.log(`    ID: ${chalk.yellow(persona.id)}`);
        
        // Show connection info
        if (persona.connectionId) {
          const conn = connectionsById.get(persona.connectionId);
          if (conn) {
            console.log(`    Connection: ${chalk.yellow(conn.name)} (${conn.provider})`);
          } else {
            console.log(`    Connection: ${chalk.red(persona.connectionId)} (not found)`);
          }
        } else if (persona.provider) {
          console.log(`    Provider: ${chalk.yellow(persona.provider)}`);
        }

        if (persona.description) {
          console.log(`    Description: ${persona.description}`);
        }

        if (options.verbose) {
          if (persona.mcpServers && persona.mcpServers.length > 0) {
            console.log(`    MCP Servers: ${persona.mcpServers.join(', ')}`);
          }
          if (persona.fileSizeLimit) {
            console.log(`    File Size Limit: ${persona.fileSizeLimit} bytes`);
          }
          if (persona.allowedFileTypes && persona.allowedFileTypes.length > 0) {
            console.log(`    Allowed File Types: ${persona.allowedFileTypes.join(', ')}`);
          }
        }
        console.log('');
      }
    });
  });
}

// ===============================================================================================
// ADD COMMAND
// ===============================================================================================

function createPersonasAddCommand(): Command {
  return withServerOptions(
    new Command('add')
    .description('Add a new persona')
    .option('-i, --interactive', 'Ask for every field, with the flags given as defaults')
    .option('--non-interactive', 'Do not prompt for missing fields (fail fast)')
    .option('--name <name>', 'Persona name')
    .option('--description <desc>', 'Persona description')
    .option('--connection-id <id>', 'Connection ID to use')
    .option('--system-prompt <prompt>', 'System prompt text')
    .option('--prompt-file <file>', 'Path to prompt file')
  ).action(async (options) => {
    await runAction(async () => {
      const client = clientFor(options);
      // Prompts run when asked for, or when a required flag is missing; the
      // flags given are their defaults, never overwritten unasked.
      const missing = !options.name || !options.connectionId;
      if (options.interactive || (missing && !options.nonInteractive)) {
        const connections = await client.listConnections();
        const connectionChoices = connections.map(conn => ({
          name: `${conn.name} (${conn.provider})`,
          value: conn.id
        }));

        if (connectionChoices.length === 0) {
          throw new Error('No connections available. Create a connection first with: syndatis-cli connections add');
        }

        const answers = await inquirer.prompt([
          {
            type: 'input',
            name: 'name',
            message: 'Persona name:',
            default: options.name,
            validate: (input: string) => input.trim().length > 0 || 'Name is required'
          },
          {
            type: 'input',
            name: 'description',
            message: 'Description (optional):',
            default: options.description
          },
          {
            type: 'select',
            name: 'connectionId',
            message: 'Select a connection:',
            choices: connectionChoices,
            default: options.connectionId
          },
          {
            type: 'input',
            name: 'systemPrompt',
            message: 'System prompt (leave empty to use prompt file):',
            default: options.systemPrompt
          },
          {
            type: 'confirm',
            name: 'usePromptFile',
            message: 'Would you like to use a prompt file instead?',
            default: Boolean(options.promptFile),
            when: (answers: any) => !answers.systemPrompt
          },
          {
            type: 'input',
            name: 'promptFile',
            message: 'Prompt file path (relative to ~/.synagent/prompts/):',
            default: options.promptFile,
            when: (answers: any) => answers.usePromptFile
          }
        ]);

        options.name = answers.name;
        options.description = answers.description || undefined;
        options.connectionId = answers.connectionId;
        options.systemPrompt = answers.systemPrompt || undefined;
        options.promptFile = answers.promptFile || undefined;
      }

      if (!options.name) throw new Error('Persona name is required (--name)');
      if (!options.connectionId) throw new Error('A connection is required (--connection-id)');

      // Verify connection exists if provided
      if (options.connectionId) {
        const conn = await client.findConnection(options.connectionId);
        if (!conn) {
          throw new Error(`Connection not found: ${options.connectionId}`);
        }
      }

      // The server saves a systemPrompt to the persona's prompt file, and
      // makes the id from the name.
      const personaConfig: PersonaConfig = await client.createPersona({
        id: '',
        name: options.name,
        description: options.description,
        connectionId: options.connectionId,
        ...(options.systemPrompt ? { systemPrompt: options.systemPrompt } : {}),
        promptFile: options.promptFile,
      });

      console.log(chalk.green(`\n✅ Persona created: ${personaConfig.name} (${personaConfig.id})\n`));
      console.log(chalk.cyan('Next steps:'));
      console.log(`  • Use "syndatis-cli personas show ${personaConfig.id}" to view details`);
      console.log(`  • Use "syndatis-cli session --persona ${personaConfig.id}" to start chatting\n`);
    });
  });
}

// ===============================================================================================
// EDIT COMMAND
// ===============================================================================================

function createPersonasEditCommand(): Command {
  return withServerOptions(
    new Command('edit')
    .description('Edit a persona')
    .argument('<id>', 'Persona ID')
  ).action(async (id, options) => {
    await runAction(async () => {
      const client = clientFor(options);
      const existing = await loading(`Loading persona '${id}'...`, () => client.findPersona(id));

      if (!existing) throw new Error(`Persona not found: ${id}`);

      // Get connections for selection
      const connections = await client.listConnections();
      const connectionChoices = connections.map(conn => ({
        name: `${conn.name} (${conn.provider})`,
        value: conn.id
      }));

      // Add "None" option if persona currently has no connection
      if (!existing.connectionId) {
        connectionChoices.unshift({ name: 'None (use legacy config)', value: '' });
      }

      console.log(chalk.cyan(`\nEditing persona: ${existing.name} (${existing.id})\n`));

      const answers = await inquirer.prompt([
        {
          type: 'input',
          name: 'name',
          message: 'Name:',
          default: existing.name
        },
        {
          type: 'input',
          name: 'description',
          message: 'Description:',
          default: existing.description || ''
        },
        {
          type: 'select',
          name: 'connectionId',
          message: 'Connection:',
          choices: connectionChoices,
          default: existing.connectionId || ''
        },
        {
          type: 'input',
          name: 'systemPrompt',
          message: 'System prompt (leave empty to keep current):',
          default: ''
        },
        {
          type: 'confirm',
          name: 'usePromptFile',
          message: 'Would you like to use a prompt file instead?',
          default: false,
          when: (answers: any) => !answers.systemPrompt
        },
        {
          type: 'input',
          name: 'promptFile',
          message: 'Prompt file path (relative to ~/.synagent/prompts/):',
          when: (answers: any) => answers.usePromptFile
        }
      ]);

      // An emptied field goes as null, which the server removes (no connection:
      // the server default); a field left out of the JSON keeps its old value.
      const updates: RecordUpdates<PersonaConfig> = {
        name: answers.name,
        description: answers.description || null,
        connectionId: answers.connectionId || null
      };

      // Handle prompt updates
      if (answers.systemPrompt) {
        updates.systemPrompt = answers.systemPrompt;
        updates.promptFile = undefined;
      } else if (answers.usePromptFile) {
        updates.promptFile = answers.promptFile;
        updates.systemPrompt = undefined;
      }

      const updateSpinner = ora('Updating persona...').start();
      try {
        const updated = await client.updatePersona(id, updates);
        updateSpinner.succeed(chalk.green(`Persona updated: ${updated?.name || id}`));
      } catch (error: any) {
        updateSpinner.fail('Failed to update persona');
        throw error;
      }
    });
  });
}

// ===============================================================================================
// DELETE COMMAND
// ===============================================================================================

function createPersonasDeleteCommand(): Command {
  return withServerOptions(
    new Command('delete')
    .description('Delete a persona')
    .argument('<id>', 'Persona ID')
    .option('-f, --force', 'Skip confirmation')
  ).action(async (id, options) => {
    await runAction(async () => {
      const client = clientFor(options);
      const existing = await loading(`Checking persona '${id}'...`, () => client.findPersona(id));

      if (!existing) throw new Error(`Persona not found: ${id}`);

      if (!options.force) {
        const { confirm } = await inquirer.prompt([
          {
            type: 'confirm',
            name: 'confirm',
            message: `Are you sure you want to delete persona '${existing.name}' (${id})?`,
            default: false
          }
        ]);

        if (!confirm) {
          console.log(chalk.yellow('Cancelled.'));
          return;
        }
      }

      const deleteSpinner = ora('Deleting persona...').start();
      try {
        const deleted = await client.deletePersona(id);
        if (deleted) {
          deleteSpinner.succeed(chalk.green(`Persona deleted: ${existing.name}`));
        } else {
          deleteSpinner.fail('Persona not found');
          process.exitCode = 1;
        }
      } catch (error: any) {
        deleteSpinner.fail('Failed to delete persona');
        throw error;
      }
    });
  });
}

// ===============================================================================================
// DUPLICATE COMMAND
// ===============================================================================================

function createPersonasDuplicateCommand(): Command {
  return withServerOptions(
    new Command('duplicate')
    .description('Duplicate a persona')
    .argument('<id>', 'Persona ID')
    .option('-n, --name <name>', 'Name for the duplicated persona')
  ).action(async (id, options) => {
    await runAction(async () => {
      const client = clientFor(options);
      const source = await loading(`Loading persona '${id}'...`, () => client.findPersona(id));

      if (!source) throw new Error(`Persona not found: ${id}`);

      const name = options.name || `${source.name} (Copy)`;

      const duplicateSpinner = ora('Duplicating persona...').start();
      try {
        const duplicated = await client.duplicatePersona(id, name);
        duplicateSpinner.succeed(chalk.green(`Persona duplicated: ${duplicated?.name} (${duplicated?.id})`));
      } catch (error: any) {
        duplicateSpinner.fail('Failed to duplicate persona');
        throw error;
      }
    });
  });
}

// ===============================================================================================
// SHOW COMMAND
// ===============================================================================================

function createPersonasShowCommand(): Command {
  return withServerOptions(
    new Command('show')
    .description('Show persona details')
    .argument('<id>', 'Persona ID')
  ).action(async (id, options) => {
    await runAction(async () => {
      const client = clientFor(options);
      const persona = await loading(`Loading persona '${id}'...`, () => client.findPersona(id));

      if (!persona) throw new Error(`Persona not found: ${id}`);

      console.log(chalk.cyan(`\n👤 Persona Details\n`));
      console.log(chalk.bold(`ID:          ${persona.id}`));
      console.log(chalk.bold(`Name:        ${persona.name}`));
      
      if (persona.description) {
        console.log(chalk.bold(`Description: ${persona.description}`));
      }

      // Show connection info
      if (persona.connectionId) {
        const conn = await client.findConnection(persona.connectionId);
        if (conn) {
          console.log(chalk.bold(`Connection:  ${conn.name} (${conn.provider})`));
          console.log(`             ID: ${conn.id}`);
          console.log(`             Model: ${conn.model || 'default'}`);
          if (conn.baseUrl) {
            console.log(`             Base URL: ${conn.baseUrl}`);
          }
        } else {
          console.log(chalk.bold(`Connection:  ${chalk.red(persona.connectionId)} (not found)`));
        }
      } else if (persona.provider) {
        console.log(chalk.bold(`Provider:    ${persona.provider}`));
        if (persona.baseUrl) {
          console.log(`Base URL:    ${persona.baseUrl}`);
        }
        if (persona.model) {
          console.log(`Model:       ${persona.model}`);
        }
      }

      // Show system prompt or prompt file
      const systemPrompt = await client.getPersonaPrompt(id);
      if (systemPrompt) {
        console.log(chalk.bold(`\nSystem Prompt:`));
        console.log(`  ${systemPrompt.split('\n').join('\n  ')}`);
      } else if (persona.promptFile) {
        console.log(chalk.bold(`\nPrompt File: ${persona.promptFile}`));
        console.log(chalk.yellow('  (Prompt file not found or empty)'));
      }

      // Show MCP servers
      if (persona.mcpServers && persona.mcpServers.length > 0) {
        console.log(chalk.bold(`\nMCP Servers:`));
        persona.mcpServers.forEach(server => {
          console.log(`  • ${server}`);
        });
      }

      // Show file settings
      if (persona.fileSizeLimit || (persona.allowedFileTypes && persona.allowedFileTypes.length > 0)) {
        console.log(chalk.bold(`\nFile Settings:`));
        if (persona.fileSizeLimit) {
          console.log(`  Size Limit: ${persona.fileSizeLimit} bytes`);
        }
        if (persona.allowedFileTypes && persona.allowedFileTypes.length > 0) {
          console.log(`  Allowed Types: ${persona.allowedFileTypes.join(', ')}`);
        }
      }

      console.log('');
    });
  });
}

// ===============================================================================================
// EXPORT / IMPORT
// ===============================================================================================

function createPersonasExportCommand(): Command {
  return withServerOptions(
    new Command('export')
      .description('Print a persona as JSON (as the desktop exports it), or write it to a file')
      .argument('<id>', 'Persona ID')
      .option('-o, --output <file>', 'write it here instead'),
  ).action(async (id: string, options: ServerOptions & { output?: string }) => {
    await runAction(async () => {
      const json = await clientFor(options).exportPersona(id);
      const text = json.endsWith('\n') ? json : `${json}\n`;
      if (options.output) {
        await writeFile(options.output, text);
        print(chalk.green(`Wrote ${id} to ${options.output}.\n`));
      } else {
        print(text);
      }
    });
  });
}

function createPersonasImportCommand(): Command {
  return withServerOptions(
    new Command('import').description('Add a persona from a JSON file made by export').argument('<file>', 'the JSON file'),
  ).action(async (file: string, options: ServerOptions) => {
    await runAction(async () => {
      const created = await clientFor(options).importPersona(await readFile(file, 'utf8'));
      print(chalk.green(`Persona imported: ${created.name} (${created.id})\n`));
    });
  });
}
