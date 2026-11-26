/**
 * Syndatis CLI - Terminal client for running and observing workflows
 */

import { Command } from 'commander';

import { createArtifactsCommand } from './commands/artifacts.js';
import { createChatCommand } from './commands/chat.js';
import { createConnectionsCommand } from './commands/connections.js';
import { createDashboardCommand } from './commands/dashboard.js';
import { createDeliverablesCommand } from './commands/deliverables.js';
import { createDiskCommand } from './commands/disk.js';
import { createEditWorkflowCommand } from './commands/edit.js';
import { createIterateCommand } from './commands/iterate.js';
import { createListCommand } from './commands/list.js';
import { createMcpCommand } from './commands/mcp.js';
import { createPersonasCommand } from './commands/personas.js';
import { createProjectsCommand } from './commands/projects.js';
import { createRunCommand } from './commands/run.js';
import { createServerCommand } from './commands/server.js';
import { createSessionCommand } from './commands/session.js';
import { createTodoCommand } from './commands/todo.js';

const program = new Command();

program
  .name('syndatis-cli')
  .description('Terminal client for running and observing workflows, and chatting with AI agents')
  .version('1.0.0')
  // A command's options are its own: `session list -w` must reach `list`, not
  // be read as `session -w <workflow>`. Each parent with subcommands sharing
  // flag names (session) turns this on as well.
  .enablePositionalOptions();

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
program.addCommand(createDashboardCommand());
program.addCommand(createTodoCommand());
program.addCommand(createDeliverablesCommand());
program.addCommand(createArtifactsCommand());
program.addCommand(createDiskCommand());
program.addCommand(createMcpCommand());
program.addCommand(createServerCommand());

// With no arguments Commander prints the help and exits.
program.parse(process.argv);
