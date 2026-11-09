/**
 * Run workflow command
 */

import { WorkflowService } from '@syndatis-agent/core/services';
import { ConnectionService } from '@syndatis-agent/core/services/ConnectionService';
import type { StateGraphConfig, WorkflowParameter } from '@syndatis-agent/core/types/state-machine';
import chalkDefault from 'chalk';
import { Command } from 'commander';
import inquirer from 'inquirer';
import ora from 'ora';

const chalk = chalkDefault;

import { selectConnection } from '../lib/connection-picker.js';
import { WorkflowRunner } from '../lib/workflow-runner.js';
import type { CLIOptions } from '../types/index.js';

/**
 * Collect input-parameter values from the user. Prefers the workflow's
 * declared `inputParameters` array (the explicit external contract);
 * falls back to nothing (i.e. relies on legacy --workflow-parameters
 * JSON or implicit ${...} discovery in the workflow runner) when no
 * declarations are present.
 */
export async function collectDeclaredInputs(
  workflowConfig: StateGraphConfig,
  preset: Record<string, unknown>,
): Promise<Record<string, unknown>> {
  const declared = (workflowConfig.inputParameters ?? []).filter(
    (p) => p && typeof p.name === 'string',
  );
  if (declared.length === 0) return {};
  const collected: Record<string, unknown> = {};
  for (const param of declared) {
    if (preset[param.name] !== undefined) {
      collected[param.name] = preset[param.name];
      continue;
    }
    collected[param.name] = await promptForParam(param);
  }
  return collected;
}

export async function promptForParam(param: WorkflowParameter): Promise<unknown> {
  const message = `${param.label ?? param.name}${param.required ? ' *' : ''}${
    param.description ? ` (${param.description})` : ''
  }`;
  const defaultValue = param.defaultValue;
  switch (param.type) {
    case 'connection': {
      // Render a picker of the available connections instead of a raw
      // text field. Falls back to a plain input if none are configured
      // so the workflow can still be driven (e.g. via a pasted id).
      const connections = await ConnectionService.listConnections();
      if (connections.length === 0) {
        const { value } = await inquirer.prompt({
          type: 'input',
          name: 'value',
          message: `${message} (no connections found — enter an id)`,
          default:
            defaultValue !== undefined && defaultValue !== null ? String(defaultValue) : undefined,
          validate: (input: string) =>
            input === '' && param.required ? 'This parameter is required' : true,
        });
        return value === '' ? undefined : value;
      }
      const { value } = await inquirer.prompt({
        type: 'select',
        name: 'value',
        message,
        default: defaultValue !== undefined && defaultValue !== null ? String(defaultValue) : undefined,
        choices: connections.map((c) => ({ name: `${c.name} (${c.id})`, value: c.id })),
      });
      return value;
    }
    case 'boolean': {
      const { value } = await inquirer.prompt({
        type: 'confirm',
        name: 'value',
        message,
        default: defaultValue === true,
      });
      return value as boolean;
    }
    case 'number': {
      const { value } = await inquirer.prompt({
        type: 'input',
        name: 'value',
        message,
        default: defaultValue !== undefined && defaultValue !== null ? String(defaultValue) : undefined,
        validate: (input: string) => {
          if (input === '' && !param.required) return true;
          return Number.isFinite(Number(input)) || 'Must be a number';
        },
      });
      if (value === '') return undefined;
      return Number(value);
    }
    case 'object':
    case 'array': {
      const { value } = await inquirer.prompt({
        type: 'editor',
        name: 'value',
        message: `${message} (JSON ${param.type})`,
        default:
          defaultValue !== undefined && defaultValue !== null
            ? JSON.stringify(defaultValue, null, 2)
            : '',
        validate: (input: string) => {
          if (input.trim() === '' && !param.required) return true;
          try {
            JSON.parse(input);
            return true;
          } catch (e) {
            return `Invalid JSON: ${e instanceof Error ? e.message : String(e)}`;
          }
        },
      });
      if (value.trim() === '') return undefined;
      return JSON.parse(value);
    }
    default: {
      const { value } = await inquirer.prompt({
        type: param.multiline ? 'editor' : 'input',
        name: 'value',
        message,
        default: defaultValue !== undefined && defaultValue !== null ? String(defaultValue) : undefined,
        validate: (input: string) => {
          if (input === '' && param.required) return 'This parameter is required';
          return true;
        },
      });
      return value === '' ? undefined : value;
    }
  }
}

/**
 * Resolve the workflow config (registry id or filesystem path) without
 * forcing the runner to re-read it. Returns null on any error so the
 * legacy unconditional code path still works.
 */
export async function loadWorkflowForPrompts(workflowPath: string): Promise<StateGraphConfig | null> {
  try {
    const looksLikeRegistryId =
      !workflowPath.includes('/') &&
      !workflowPath.includes('\\') &&
      !workflowPath.endsWith('.json');
    if (looksLikeRegistryId) {
      const hit = await WorkflowService.getWorkflow(workflowPath);
      if (hit) return hit;
    }
    const { readFileSync, existsSync } = await import('fs');
    const { resolve } = await import('path');
    const fullPath = resolve(process.cwd(), 'workflows', workflowPath);
    if (existsSync(fullPath)) {
      return JSON.parse(readFileSync(fullPath, 'utf-8')) as StateGraphConfig;
    }
    if (existsSync(workflowPath)) {
      return JSON.parse(readFileSync(workflowPath, 'utf-8')) as StateGraphConfig;
    }
    return null;
  } catch {
    return null;
  }
}

/**
 * Pretty-print declared output parameters from a finished run, mirroring
 * the workflow's external contract instead of dumping the entire
 * stateParams blob.
 */
function printDeclaredOutputs(
  workflowConfig: StateGraphConfig,
  outputParams: Record<string, unknown> | undefined,
): void {
  if (!outputParams) return;
  const declared = (workflowConfig.outputParameters ?? []).filter(
    (p) => p && typeof p.name === 'string',
  );
  if (declared.length === 0) {
    console.log(chalk.yellow('Output:'));
    console.log(outputParams);
    return;
  }
  console.log(chalk.yellow('Output (declared):'));
  for (const p of declared) {
    const value = outputParams[p.name];
    const formatted =
      value === undefined
        ? ('(not populated)')
        : typeof value === 'string'
          ? value
          : JSON.stringify(value, null, 2);
    console.log(`  ${chalk.bold(p.label ?? p.name)} ${(`(${p.type})`)}: ${formatted}`);
  }
}

export function createRunCommand(): Command {
  const command = new Command('run')
    .description('Run a workflow')
    .argument('<workflow>', 'Workflow name or path')
    .option('-p, --project-folder <path>', 'Project folder path')
    .option('-t, --task-description <description>', 'Task description for the workflow')
    .option('-c, --connection-id <id>', 'Connection ID to use (default: prompt)')
    .option('-v, --verbose', 'Enable verbose output with timing information')
    .option('-q, --quiet', 'Suppress non-error output')
    .option('--hide-reasoning', 'When verbose, suppress streamed reasoning content (the thinking indicator stays).')
    .option('--workflow-parameters <json>', 'Workflow-specific parameters as JSON (e.g., \'{"targetFile":"path","benchmarkCommand":"cmd"}\')')
    .option('--log-file [path]', 'Append the full run transcript (prompts, replies, tool calls, transitions) as JSON Lines to a file. Without a path, logs to ~/.synagent/logs/<workflow>-<timestamp>/transcript.jsonl')
    .action(async (workflow: string, options: CLIOptions) => {
      try {
        const runner = new WorkflowRunner();

        if (options.verbose) {
          console.log(chalk.cyan('\n📋 Running workflow: ' + workflow + '\n'));
        }

        const workflows = await runner.listWorkflows();
        const workflowInfo = workflows.find(w => w.name === workflow || w.path === workflow);

        if (!workflowInfo && !workflow.endsWith('.json')) {
          console.error(chalk.red('Workflow not found: ' + workflow));
          console.log(chalk.yellow('Available workflows:'));
          workflows.forEach(w => {
            console.log(chalk.yellow('  - ' + w.name + ' (' + w.path + ')'));
          });
          process.exit(1);
        }

        const workflowPath = workflow.endsWith('.json') ? workflow : (workflowInfo?.path || workflow);

        const spinner = ora(options.connectionId ? 'Loading connection...' : 'Loading connections...').start();
        let connectionConfig;
        try {
          connectionConfig = await selectConnection({
            connectionId: options.connectionId,
            message: 'Select a connection to use:',
            beforePrompt: () => spinner.stop(),
          });
          spinner.succeed('Selected connection: ' + connectionConfig.name);
        } catch (error) {
          spinner.fail('Failed to select a connection');
          throw error;
        }

        if (options.verbose) {
          console.log(chalk.yellow('\nSelected: ' + chalk.bold(connectionConfig.name) + ' (' + connectionConfig.provider + ')\n'));
        }

        if (options.verbose) {
          console.log(chalk.yellow('Creating LLM executor from connection...\n'));
        }

        const executor = await ConnectionService.createExecutor(connectionConfig);

        if (options.verbose) {
          console.log(chalk.green('✅ Executor ready\n'));
        }

        let taskDescription = options.taskDescription;
        if (!taskDescription) {
          // Only prompt for task description if the workflow needs it
          // Syndatis workflows have their own welcome state and don't need upfront task description
          const needsTaskDescription = workflowInfo?.initialState === 'design'; // Python workflow starts with design
          
          if (needsTaskDescription) {
            if (!options.quiet) {
              console.log(chalk.cyan('\n📝 Task Description Required\n'));
            }

            const result = await inquirer.prompt([
              {
                type: 'input',
                name: 'taskDescription',
                message: 'What would you like to accomplish?',
                validate: (input: string) => input.trim().length > 0 || 'Please provide a description',
              },
            ]);

            taskDescription = result.taskDescription;

            if (options.verbose) {
              console.log(chalk.yellow('Task: ' + taskDescription + '\n'));
            }
          }
        }

        const params: Record<string, unknown> = {
          ...(options.params || {}),
          ...(options.projectFolder ? { projectFolder: options.projectFolder } : {}),
          ...(taskDescription ? { taskDescription } : {}),
        };

        // Parse workflow-specific parameters from JSON (legacy escape hatch).
        if (options.workflowParameters) {
          try {
            const workflowParams = JSON.parse(options.workflowParameters);
            Object.assign(params, workflowParams);
          } catch (error) {
            throw new Error(`Invalid JSON in workflow-parameters: ${error instanceof Error ? error.message : String(error)}`);
          }
        }

        // If the workflow declares an external contract via inputParameters,
        // prompt for any not yet supplied. CLI flags / --workflow-parameters
        // remain authoritative when given; this only fills the gaps.
        const loadedConfig = await loadWorkflowForPrompts(workflowPath);
        if (loadedConfig) {
          const declared = await collectDeclaredInputs(loadedConfig, params);
          for (const [key, value] of Object.entries(declared)) {
            if (value !== undefined) params[key] = value;
          }
        }

        if (options.hideReasoning) {
          process.env.SYNDATIS_HIDE_REASONING = '1';
        }
        const showReasoning = !options.hideReasoning;

        // Track timing for verbose mode
        const stateStartTimes: Map<string, number> = new Map();
        const toolStartTimes: Map<string, number> = new Map();
        // Live-stream rendering state (verbose only): track which mode
        // we last printed so reasoning ↔ content transitions get a
        // clean break and a "thinking…" indicator can fire when
        // reasoning is suppressed.
        let streamMode: 'idle' | 'reasoning' | 'content' = 'idle';
        let pendingThinkingNotice = false;

        // The streaming chunk handler renders content + reasoning
        // inline. The remaining callbacks surface only what the user
        // asked for: tool calls (without long argument JSON), state
        // boundaries (one-line headings), and human-input prompts (the
        // workflow runner shows those itself). Everything else
        // (prompt-started/finished narration, MCP init chatter, etc.)
        // is suppressed by default — set SYNDATIS_DEBUG_RUNNER=1 to opt
        // back in.
        const breakStream = () => {
          if (streamMode !== 'idle') {
            process.stdout.write('\n');
            streamMode = 'idle';
            pendingThinkingNotice = false;
          }
        };
        const callbacks = options.verbose ? {
          onStateEnter: (stateName: string) => {
            if (options.quiet) return;
            stateStartTimes.set(stateName, Date.now());
            breakStream();
            console.log(chalk.cyan(`\n── State: ${stateName} ──`));
          },
          onStateExit: (stateName: string) => {
            stateStartTimes.delete(stateName);
          },
          onTransition: () => {
            // Already covered by the state-enter heading.
          },
          onToolCall: (toolName: string) => {
            if (options.quiet) return;
            toolStartTimes.set(toolName, Date.now());
            breakStream();
            console.log(chalk.yellow(`🔧 ${toolName}`));
          },
          onToolComplete: (toolName: string) => {
            if (options.quiet) return;
            const startTime = toolStartTimes.get(toolName);
            const duration = startTime ? Date.now() - startTime : 0;
            console.log(chalk.green(`✓ ${toolName} (${duration}ms)`));
            toolStartTimes.delete(toolName);
          },
          onToken: (delta: string) => {
            if (options.quiet) return;
            if (streamMode !== 'content') {
              if (streamMode === 'reasoning') process.stdout.write('\n');
              streamMode = 'content';
            }
            process.stdout.write(delta);
          },
          onReasoningToken: (delta: string) => {
            if (options.quiet) return;
            if (showReasoning) {
              if (streamMode !== 'reasoning') {
                if (streamMode === 'content') process.stdout.write('\n');
                process.stdout.write(chalk.italic('  💭 '));
                streamMode = 'reasoning';
              }
              process.stdout.write(chalk.italic(delta));
            } else if (!pendingThinkingNotice) {
              process.stdout.write(chalk.italic('  💭 thinking…\n'));
              pendingThinkingNotice = true;
            }
          },
          onError: (error: Error) => {
            breakStream();
            console.error(chalk.red('\n❌ Error: ' + error.message));
          },
          onComplete: (result) => {
            breakStream();
            if (result.success) {
              console.log(chalk.green('\n✅ Workflow completed successfully!\n'));
              if (loadedConfig) {
                printDeclaredOutputs(loadedConfig, result.outputParams);
              } else if (result.outputParams) {
                console.log(chalk.yellow('Output:'));
                console.log(result.outputParams);
              }
            } else {
              console.error(chalk.red('\n❌ Workflow failed\n'));
              if (result.error) {
                console.error(chalk.red(result.error));
              }
            }
            console.log(chalk.yellow(`\nTotal Duration: ${result.duration}ms`));
          },
        } : undefined;

        const result = await runner.runWorkflow(
          workflowPath,
          executor,
          params,
          callbacks,
          { logFile: options.logFile }
        );

        if (!callbacks && result) {
          if (result.success) {
            console.log(chalk.green('\n✅ Workflow completed successfully!\n'));
            if (loadedConfig) {
              printDeclaredOutputs(loadedConfig, result.outputParams);
            } else if (options.verbose && result.outputParams) {
              console.log(chalk.yellow('Output:'));
              console.log(result.outputParams);
            }
          } else {
            console.error(chalk.red('\n❌ Workflow failed\n'));
            if (result.error) {
              console.error(chalk.red(result.error));
            }
          }
          if (options.verbose) {
            console.log(chalk.yellow('\nDuration: ' + result.duration + 'ms'));
          }
        }

        process.exit(result.success ? 0 : 1);

      } catch (error) {
        console.error(chalk.red('\n❌ Error: ' + (error instanceof Error ? error.message : String(error)) + '\n'));
        process.exit(1);
      }
    });

  return command;
}
