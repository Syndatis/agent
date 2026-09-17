/**
 * Syndatis CLI - Terminal client for running and observing workflows
 */

import chalk from 'chalk';
import { Command } from 'commander';

import { createChatCommand } from './commands/chat.js';
import { createConnectionsCommand } from './commands/connections.js';
import { createEditWorkflowCommand } from './commands/edit.js';
import { createIterateCommand } from './commands/iterate.js';
import { createListCommand } from './commands/list.js';
import { createPersonasCommand } from './commands/personas.js';
import { createProjectsCommand } from './commands/projects.js';
import { createRunCommand } from './commands/run.js';
import { createSessionCommand } from './commands/session.js';
import { InteractiveSession } from './lib/interactive-session.js';

const program = new Command();

program
  .name('syndatis-cli')
  .description('Terminal client for running and observing workflows, and chatting with AI agents')
  .version('1.0.0');

// Add commands
program.addCommand(createRunCommand());
program.addCommand(createSessionCommand());
program.addCommand(createIterateCommand());
program.addCommand(createListCommand());
program.addCommand(createConnectionsCommand());
program.addCommand(createPersonasCommand());
program.addCommand(createProjectsCommand());
program.addCommand(createChatCommand());
program.addCommand(createEditWorkflowCommand());

// Parse arguments
program.parse(process.argv);

// If no subcommand was provided, launch the interactive REPL
if (!process.argv.slice(2).length) {
  const session = new InteractiveSession({ agentType: 'claude-code', verbose: false });
  session.start().catch((err: any) => {
    console.error(chalk.red(`Error: ${err?.message ?? err}`));
    process.exit(1);
  });
}
