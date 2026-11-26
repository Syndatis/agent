/**
 * Run workflow command
 */

import { ConnectionService } from '@syndatis-agent/core/services/ConnectionService';
import type { StateGraphConfig } from '@syndatis-agent/core/types/state-machine';
import chalk from 'chalk';
import { Command } from 'commander';
import inquirer from 'inquirer';
import ora from 'ora';

import { selectConnection } from '../lib/connection-picker.js';
import { collectDeclaredInputs } from '../lib/prompts.js';
import { WorkflowRunner } from '../lib/workflow-runner.js';
import type { CLIOptions, WorkflowExecutionResult } from '../types/index.js';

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

/** The run's outcome: its declared outputs (or all of them), its error, and with `verbose` its duration. */
function printResult(result: WorkflowExecutionResult, config: StateGraphConfig, verbose: boolean | undefined): void {
  if (result.success) {
    console.log(chalk.green('\n✅ Workflow completed successfully!\n'));
    printDeclaredOutputs(config, result.outputParams);
  } else {
    console.error(chalk.red('\n❌ Workflow failed\n'));
    if (result.error) console.error(chalk.red(result.error));
  }
  if (verbose) console.log(chalk.yellow(`\nDuration: ${result.duration}ms`));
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

        // Found once, by id, file or name; the prompts and the run read the same config.
        const resolved = await runner.resolveWorkflow(workflow);
        const loadedConfig = resolved.config;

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
          // Only a workflow that starts by designing needs the task up front;
          // the others ask for it in a state of their own.
          const needsTaskDescription = loadedConfig.initialState === 'design';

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
        const declared = await collectDeclaredInputs(loadedConfig, params, () => ConnectionService.listConnections());
        for (const [key, value] of Object.entries(declared)) {
          if (value !== undefined) params[key] = value;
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
        } : undefined;

        const result = await runner.runWorkflow(
          resolved,
          executor,
          params,
          callbacks,
          { logFile: options.logFile, connection: connectionConfig }
        );

        breakStream();
        printResult(result, loadedConfig, options.verbose);

        process.exit(result.success ? 0 : 1);

      } catch (error) {
        console.error(chalk.red('\n❌ Error: ' + (error instanceof Error ? error.message : String(error)) + '\n'));
        process.exit(1);
      }
    });

  return command;
}
