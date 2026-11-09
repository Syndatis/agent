/**
 * Persona management commands for Syndatis CLI
 */

import { ConnectionService } from '@syndatis-agent/core/services/ConnectionService';
import { PersonaService } from '@syndatis-agent/core/services/PersonaService';
import type { PersonaConfig } from '@syndatis-agent/core/services/PersonaService';
import chalk from 'chalk';
import { Command } from 'commander';
import inquirer from 'inquirer';
import ora from 'ora';

export function createPersonasCommand(): Command {
  const command = new Command('personas')
    .description('Manage personas')
    .addCommand(createPersonasListCommand())
    .addCommand(createPersonasAddCommand())
    .addCommand(createPersonasEditCommand())
    .addCommand(createPersonasDeleteCommand())
    .addCommand(createPersonasDuplicateCommand())
    .addCommand(createPersonasShowCommand());

  return command;
}

// ===============================================================================================
// LIST COMMAND
// ===============================================================================================

function createPersonasListCommand(): Command {
  return new Command('list')
    .alias('ls')
    .description('List all personas')
    .option('-v, --verbose', 'Show detailed information including connections')
    .action(async (options) => {
    try {
      const spinner = ora('Loading personas...').start();
      const personas = await PersonaService.listPersonas();
      spinner.stop();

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
          const conn = await ConnectionService.getConnection(persona.connectionId);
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
    } catch (error) {
      console.error(chalk.red(`Error: ${error instanceof Error ? error.message : String(error)}`));
      process.exit(1);
    }
  });
}

// ===============================================================================================
// ADD COMMAND
// ===============================================================================================

function createPersonasAddCommand(): Command {
  return new Command('add')
    .description('Add a new persona')
    .option('-i, --interactive', 'Use interactive prompts (default)', true)
    .option('--name <name>', 'Persona name')
    .option('--description <desc>', 'Persona description')
    .option('--connection-id <id>', 'Connection ID to use')
    .option('--system-prompt <prompt>', 'System prompt text')
    .option('--prompt-file <file>', 'Path to prompt file')
    .action(async (options) => {
    try {
      // Get available connections for selection
      const connections = await ConnectionService.listConnections();

      if (options.interactive || !options.name || !options.connectionId) {
        // Interactive mode
        const connectionChoices = connections.map(conn => ({
          name: `${conn.name} (${conn.provider})`,
          value: conn.id
        }));

        if (connectionChoices.length === 0) {
          console.error(chalk.red('No connections available. Create a connection first with:'));
          console.log(chalk.cyan('  syndatis-cli connections add\n'));
          process.exit(1);
        }

        const answers = await inquirer.prompt([
          {
            type: 'input',
            name: 'name',
            message: 'Persona name:',
            validate: (input: string) => input.trim().length > 0 || 'Name is required'
          },
          {
            type: 'input',
            name: 'description',
            message: 'Description (optional):'
          },
          {
            type: 'select',
            name: 'connectionId',
            message: 'Select a connection:',
            choices: connectionChoices
          },
          {
            type: 'input',
            name: 'systemPrompt',
            message: 'System prompt (leave empty to use prompt file):'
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
        ] as any);

        options.name = answers.name;
        options.description = answers.description || undefined;
        options.connectionId = answers.connectionId;
        options.systemPrompt = answers.systemPrompt || undefined;
        options.promptFile = answers.promptFile || undefined;
      }

      // Validate required fields
      if (!options.name) {
        throw new Error('Persona name is required');
      }

      if (!options.connectionId && !options.provider) {
        throw new Error('Either connection ID or provider is required');
      }

      // Verify connection exists if provided
      if (options.connectionId) {
        const conn = await ConnectionService.getConnection(options.connectionId);
        if (!conn) {
          throw new Error(`Connection not found: ${options.connectionId}`);
        }
      }

      // If systemPrompt is provided directly, we'll save it to a file
      let personaConfig: PersonaConfig;
      if (options.systemPrompt) {
        personaConfig = await PersonaService.createPersonaWithPromptFile({
          id: PersonaService.generatePersonaId(options.name),
          name: options.name,
          description: options.description,
          connectionId: options.connectionId,
          systemPrompt: options.systemPrompt,
          promptFile: options.promptFile
        });
      } else {
        personaConfig = await PersonaService.createPersona({
          id: PersonaService.generatePersonaId(options.name),
          name: options.name,
          description: options.description,
          connectionId: options.connectionId,
          promptFile: options.promptFile
        });
      }

      console.log(chalk.green(`\n✅ Persona created: ${personaConfig.name} (${personaConfig.id})\n`));
      console.log(chalk.cyan('Next steps:'));
      console.log(`  • Use "syndatis-cli personas show ${personaConfig.id}" to view details`);
      console.log(`  • Use "syndatis-cli session --persona ${personaConfig.id}" to start chatting\n`);
    } catch (error) {
      console.error(chalk.red(`\n❌ Error: ${error instanceof Error ? error.message : String(error)}\n`));
      process.exit(1);
    }
  });
}

// ===============================================================================================
// EDIT COMMAND
// ===============================================================================================

function createPersonasEditCommand(): Command {
  return new Command('edit')
    .description('Edit a persona')
    .argument('<id>', 'Persona ID')
    .action(async (id) => {
    try {
      const spinner = ora(`Loading persona '${id}'...`).start();
      const existing = await PersonaService.getPersona(id);
      spinner.stop();

      if (!existing) {
        console.error(chalk.red(`Persona not found: ${id}`));
        process.exit(1);
      }

      // Get connections for selection
      const connections = await ConnectionService.listConnections();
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
      ] as any);

      const updates: Partial<PersonaConfig> = {
        name: answers.name,
        description: answers.description || undefined,
        connectionId: answers.connectionId || undefined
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
        const updated = await PersonaService.updatePersonaWithPromptFile(id, updates);
        updateSpinner.succeed(chalk.green(`Persona updated: ${updated?.name || id}`));
      } catch (error: any) {
        updateSpinner.fail('Failed to update persona');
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

function createPersonasDeleteCommand(): Command {
  return new Command('delete')
    .description('Delete a persona')
    .argument('<id>', 'Persona ID')
    .option('-f, --force', 'Skip confirmation')
    .action(async (id, options) => {
    try {
      const spinner = ora(`Checking persona '${id}'...`).start();
      const existing = await PersonaService.getPersona(id);
      spinner.stop();

      if (!existing) {
        console.error(chalk.red(`Persona not found: ${id}`));
        process.exit(1);
      }

      if (!options.force) {
        const { confirm } = await inquirer.prompt([
          {
            type: 'confirm',
            name: 'confirm',
            message: `Are you sure you want to delete persona '${existing.name}' (${id})?`,
            default: false
          }
        ] as any);

        if (!confirm) {
          console.log(chalk.yellow('Cancelled.'));
          return;
        }
      }

      const deleteSpinner = ora('Deleting persona...').start();
      try {
        const deleted = await PersonaService.deletePersona(id);
        if (deleted) {
          deleteSpinner.succeed(chalk.green(`Persona deleted: ${existing.name}`));
        } else {
          deleteSpinner.fail('Persona not found');
          process.exit(1);
        }
      } catch (error: any) {
        deleteSpinner.fail('Failed to delete persona');
        throw error;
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

function createPersonasDuplicateCommand(): Command {
  return new Command('duplicate')
    .description('Duplicate a persona')
    .argument('<id>', 'Persona ID')
    .option('-n, --name <name>', 'Name for the duplicated persona')
    .action(async (id, options) => {
    try {
      const spinner = ora(`Loading persona '${id}'...`).start();
      const source = await PersonaService.getPersona(id);
      spinner.stop();

      if (!source) {
        console.error(chalk.red(`Persona not found: ${id}`));
        process.exit(1);
      }

      const name = options.name || `${source.name} (Copy)`;

      const duplicateSpinner = ora('Duplicating persona...').start();
      try {
        const duplicated = await PersonaService.duplicatePersona(id, name);
        duplicateSpinner.succeed(chalk.green(`Persona duplicated: ${duplicated?.name} (${duplicated?.id})`));
      } catch (error: any) {
        duplicateSpinner.fail('Failed to duplicate persona');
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

function createPersonasShowCommand(): Command {
  return new Command('show')
    .description('Show persona details')
    .argument('<id>', 'Persona ID')
    .action(async (id) => {
    try {
      const spinner = ora(`Loading persona '${id}'...`).start();
      const persona = await PersonaService.getPersona(id);
      spinner.stop();

      if (!persona) {
        console.error(chalk.red(`Persona not found: ${id}`));
        process.exit(1);
      }

      console.log(chalk.cyan(`\n👤 Persona Details\n`));
      console.log(chalk.bold(`ID:          ${persona.id}`));
      console.log(chalk.bold(`Name:        ${persona.name}`));
      
      if (persona.description) {
        console.log(chalk.bold(`Description: ${persona.description}`));
      }

      // Show connection info
      if (persona.connectionId) {
        const conn = await ConnectionService.getConnection(persona.connectionId);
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
      const systemPrompt = await PersonaService.getPersonaSystemPrompt(id);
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
    } catch (error) {
      console.error(chalk.red(`\n❌ Error: ${error instanceof Error ? error.message : String(error)}\n`));
      process.exit(1);
    }
  });
}
