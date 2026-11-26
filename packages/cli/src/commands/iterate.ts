/**
 * Iterate command — run an ITERATIVE workflow (e.g. the coding council) as a
 * chat-style REPL. First-run parameters are collected once (and can be saved
 * as defaults); thereafter each request is entered at the workflow's
 * HumanInTheLoop prompt. Descriptive mode is on by default and memory
 * persists across requests.
 */

import { WorkflowService } from '@syndatis-agent/core/services';
import { ConnectionService } from '@syndatis-agent/core/services/ConnectionService';
import type { StateGraphConfig } from '@syndatis-agent/core/types/state-machine';
import chalk from 'chalk';
import { Command } from 'commander';
import inquirer from 'inquirer';

import { defaultConnection } from '../lib/connection-picker.js';
import { collectDeclaredInputs } from '../lib/prompts.js';
import { WorkflowRunner } from '../lib/workflow-runner.js';

export function createIterateCommand(): Command {
  const command = new Command('iterate')
    .description('Run an iterative workflow (e.g. coding-council) as a chat-style REPL')
    .argument('<workflow>', 'Iterative workflow name or path')
    .option('-p, --project-folder <path>', 'Project folder path')
    .option('-v, --verbose', 'Enable verbose output with timing information')
    .action(async (workflow: string, options: { projectFolder?: string; verbose?: boolean }) => {
      try {
        const runner = new WorkflowRunner();
        const resolved = await runner.resolveWorkflow(workflow);
        const config = resolved.config;
        if (!config.iterative) {
          console.log(
            chalk.yellow(
              `\n⚠  '${config.name}' is not marked iterative. Running it here will still work, but it is designed for one-shot runs — consider 'syndatis-cli run' instead.\n`,
            ),
          );
        }

        // First-run parameters: seed from saved defaults + --project-folder,
        // then prompt for anything missing.
        const preset: Record<string, unknown> = {
          ...(config.defaultParams ?? {}),
          ...(options.projectFolder ? { projectFolder: options.projectFolder } : {}),
        };
        const collected = await collectDeclaredInputs(config, preset, () => ConnectionService.listConnections());
        const params: Record<string, unknown> = { ...preset };
        for (const [k, v] of Object.entries(collected)) {
          if (v !== undefined) params[k] = v;
        }

        // Offer to save these as defaults for next time (registry workflows
        // only — a bare .json path has no stable id to save under).
        const workflowId = resolved.id;
        if (workflowId) {
          const declaredNames = (config.inputParameters ?? []).map((p) => p.name);
          const toSave: Record<string, unknown> = {};
          for (const name of declaredNames) {
            if (params[name] !== undefined) toSave[name] = params[name];
          }
          const changed = JSON.stringify(toSave) !== JSON.stringify(config.defaultParams ?? {});
          if (changed) {
            const { save } = await inquirer.prompt({
              type: 'confirm',
              name: 'save',
              message: 'Save these values as defaults for this workflow?',
              default: true,
            });
            if (save) {
              await saveDefaults(workflowId, toSave);
              console.log(chalk.green('✓ Saved defaults.\n'));
            }
          }
        }

        // Base executor: iterative workflows drive their LLM traffic through
        // per-state connections, but the agent still needs a default
        // executor. Use the primary connection if the workflow declares one,
        // else the configured default connection.
        const baseConnId =
          (typeof params.mainConnection === 'string' && params.mainConnection) ||
          (typeof params.connectionId === 'string' && params.connectionId) ||
          undefined;
        const connection = baseConnId ? await ConnectionService.getConnection(baseConnId) : await defaultConnection();
        if (!connection) {
          console.error(chalk.red(`Connection '${baseConnId}' not found.`));
          process.exit(1);
        }
        const executor = await ConnectionService.createExecutor(connection);

        console.log(chalk.cyan(`\n🏛  ${config.name} — iterative session. Answer the prompt below; Ctrl+C to exit.\n`));

        // The workflow's self-looping HumanInTheLoop state turns this into a
        // per-request REPL: the CLI human-input handler prompts for each
        // request, runs a full pass, then loops back for the next. Descriptive
        // mode defaults on for iterative workflows inside runWorkflow.
        const result = await runner.runWorkflow(resolved, executor, params, undefined, {
          descriptiveMode: true,
          connection,
        });

        process.exit(result.success ? 0 : 1);
      } catch (error) {
        console.error(chalk.red('\n❌ Error: ' + (error instanceof Error ? error.message : String(error)) + '\n'));
        process.exit(1);
      }
    });

  return command;
}

/**
 * Persist first-run defaults onto the workflow's stored config so the next
 * `iterate` pre-fills them. Merges into the registry copy via WorkflowService.
 */
async function saveDefaults(workflowId: string, defaults: Record<string, unknown>): Promise<void> {
  const current = await WorkflowService.getWorkflow(workflowId);
  if (!current) return;
  const updated: StateGraphConfig = { ...current, defaultParams: defaults };
  await WorkflowService.saveWorkflow(workflowId, updated);
}
