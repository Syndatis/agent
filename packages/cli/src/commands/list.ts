/**
 * List workflows command
 */

import chalk from 'chalk';
import { Command } from 'commander';

import { WorkflowRunner } from '../lib/workflow-runner.js';

export function createListCommand(): Command {
  const command = new Command('list')
    .alias('ls')
    .description('List available workflows')
    .action(async () => {
      try {
        const runner = new WorkflowRunner();
        const workflows = await runner.listWorkflows();

        if (workflows.length === 0) {
          console.log(chalk.yellow('No workflows found.'));
          return;
        }

        console.log(chalk.cyan('\n📋 Available Workflows\n'));

        for (const workflow of workflows) {
          const sourceTag = workflow.source === 'registry'
            ? ('[registry]')
            : chalk.yellow('[file]');
          console.log(`${chalk.bold(`  ${workflow.name}`)}  ${sourceTag}`);
          console.log(`    Run with: ${chalk.cyan(workflow.path)}`);
          console.log(`    Version: ${workflow.version}`);
          if (workflow.description) {
            console.log(`    Description: ${workflow.description}`);
          }
          if (workflow.tags && workflow.tags.length > 0) {
            console.log(`    Tags: ${workflow.tags.join(', ')}`);
          }
          console.log('');
        }

        console.log(chalk.cyan('Use "syndatis-cli run <id-or-path>" to execute a workflow.\n'));
      } catch (error) {
        console.error(chalk.red(`Error: ${error instanceof Error ? error.message : String(error)}`));
        process.exit(1);
      }
    });

  return command;
}
