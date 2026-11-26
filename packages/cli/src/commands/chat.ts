/**
 * Chat command — direct interaction with agents.
 *
 * Two modes:
 *   - Interactive REPL (default): stays open, supports /agent switching etc.
 *   - One-shot (--oneshot): runs a single prompt and exits. Requires both
 *     prompt and agent-type. Useful for scripting and piping.
 *
 * Supports three agent backends:
 *   - `claude-code` — uses the Claude Code Agent SDK
 *   - `opencode` — uses the OpenCode SDK
 *   - `core` — uses the internal LLMExecutor (requires a connection)
 *
 * Usage:
 *   syndatis-cli chat                              → interactive REPL
 *   syndatis-cli chat "Fix bugs"                   → first prompt, then REPL
 *   syndatis-cli chat -a opencode                  → REPL starting with OpenCode
 *   syndatis-cli chat "Fix bugs" --oneshot         → run once, print result, exit
 *   syndatis-cli chat "Explain" --oneshot -q       → quiet one-shot (piping)
 */

import type { LLMExecutor } from '@syndatis-agent/core/classes/LLMExecutor';
import { getNativePluginLoader } from '@syndatis-agent/core/plugins';
import chalk from 'chalk';
import { Command } from 'commander';

import { ClaudeCodeRunner, DEFAULT_ALLOWED_TOOLS } from '../lib/claude-code-runner.js';
import { selectExecutor } from '../lib/connection-picker.js';
import { InteractiveSession } from '../lib/interactive-session.js';
import { OpenCodeRunner } from '../lib/opencode-runner.js';
import { StreamingRenderer, shouldShowReasoning } from '../lib/streaming-renderer.js';
import type { ChatOptions, ChatResult, AgentType } from '../types/index.js';


export function createChatCommand(): Command {
  const command = new Command('chat')
    .description('Chat with an AI agent interactively, or one-shot with --oneshot')
    .argument('[prompt]', 'Prompt to send. Required with --oneshot; optional otherwise (enters interactive mode)')
    .option('-a, --agent-type <type>', 'Agent backend: claude-code, opencode, or core', 'claude-code')
    .option('--oneshot', 'Run a single prompt and exit (no interactive REPL). Requires prompt and agent-type.')
    .option('--cwd <path>', 'Working directory for the agent')
    .option('-m, --model <model>', 'Model to use. For OpenCode, use "provider/model" format (e.g. anthropic/claude-3-5-sonnet-20241022). For Claude Code, use model ID (e.g. claude-sonnet-4-20250514)')
    .option('--system-prompt <prompt>', 'Custom system prompt')
    .option('--allowed-tools <tools>', `Comma-separated tools Claude Code may run without asking (default: ${DEFAULT_ALLOWED_TOOLS.join(', ')}; name Bash or Edit to allow a shell or edits)`)
    .option('--permission-mode <mode>', 'Permission mode: default (the default), acceptEdits, bypassPermissions, dontAsk')
    .option('--max-turns <n>', 'Maximum agentic turns', parseInt)
    .option('--max-budget <usd>', 'Maximum budget in USD', parseFloat)
    .option('--resume-session <id>', 'Resume a previous Claude Code session by ID')
    .option('--continue-session', 'Continue the most recent Claude Code session')
    .option('-c, --connection-id <id>', 'Connection ID (for core agent type)')
    .option('--server-url <url>', 'OpenCode server URL (for opencode agent type)')
    .option('--provider-id <id>', 'OpenCode provider ID (e.g. anthropic)')
    .option('--model-id <id>', 'OpenCode model ID (e.g. claude-3-5-sonnet-20241022)')
    .option('--plugin <name...>', 'Native plugin to attach (repeatable; core agent only)')
    .option('--hide-reasoning', 'Suppress reasoning content; the thinking indicator still shows.')
    .option('-v, --verbose', 'Enable verbose output')
    .option('-q, --quiet', 'Suppress non-error output')
    .action(async (prompt: string | undefined, cmdOptions: Record<string, unknown>) => {
      try {
        const agentType = (cmdOptions.agentType as string) ?? 'claude-code';
        const oneshot = cmdOptions.oneshot as boolean | undefined;
        if (cmdOptions.hideReasoning) {
          process.env.SYNDATIS_HIDE_REASONING = '1';
        }

        // ---- One-shot mode ----
        if (oneshot) {
          if (!prompt) {
            console.error(chalk.red('Error: --oneshot requires a prompt argument.'));
            process.exit(1);
          }

          const chatOptions: ChatOptions = {
            agentType: agentType as AgentType,
            prompt,
            cwd: cmdOptions.cwd as string | undefined,
            model: cmdOptions.model as string | undefined,
            systemPrompt: cmdOptions.systemPrompt as string | undefined,
            allowedTools: (cmdOptions.allowedTools as string)?.split(',').map(t => t.trim()),
            permissionMode: cmdOptions.permissionMode as string | undefined,
            maxTurns: cmdOptions.maxTurns as number | undefined,
            maxBudgetUsd: cmdOptions.maxBudget as number | undefined,
            resumeSession: cmdOptions.resumeSession as string | undefined,
            continueSession: cmdOptions.continueSession as boolean | undefined,
            connectionId: cmdOptions.connectionId as string | undefined,
            serverUrl: cmdOptions.serverUrl as string | undefined,
            providerId: cmdOptions.providerId as string | undefined,
            modelId: cmdOptions.modelId as string | undefined,
            nativePlugins: cmdOptions.plugin as string[] | undefined,
            verbose: cmdOptions.verbose as boolean | undefined,
            quiet: cmdOptions.quiet as boolean | undefined,
          };

          if (chatOptions.nativePlugins && chatOptions.nativePlugins.length > 0 && agentType !== 'core') {
            console.error(chalk.yellow(`Warning: --plugin is only honoured by the 'core' agent; ignoring for '${agentType}'.`));
          }

          if (!chatOptions.quiet) {
            console.log(chalk.cyan(`\n🤖 ${agentType} (oneshot)\n`));
          }

          const result = await runOneShot(agentType as AgentType, chatOptions);

          // Quiet mode streams nothing: the answer is the output, for piping.
          if (chatOptions.quiet && result.success && result.resultText) {
            process.stdout.write(result.resultText.endsWith('\n') ? result.resultText : `${result.resultText}\n`);
          }

          if (!result.success) {
            if (result.error) {
              console.error(chalk.red(`\n❌ ${result.error}\n`));
            }
            process.exit(1);
          }

          if (!chatOptions.quiet && chatOptions.verbose) {
            console.log((`\n  Duration: ${result.duration}ms`));
            if (result.totalCostUsd) console.log((`  Cost: $${result.totalCostUsd.toFixed(4)}`));
            if (result.numTurns) console.log((`  Turns: ${result.numTurns}`));
          }

          process.exit(0);
        }

        // ---- Interactive mode (default) ----
        const session = new InteractiveSession({
          agentType: agentType as AgentType,
          cwd: cmdOptions.cwd as string | undefined,
          model: cmdOptions.model as string | undefined,
          verbose: (cmdOptions.verbose as boolean) ?? false,
          serverUrl: cmdOptions.serverUrl as string | undefined,
          providerId: cmdOptions.providerId as string | undefined,
          modelId: cmdOptions.modelId as string | undefined,
          nativePlugins: cmdOptions.plugin as string[] | undefined,
          initialPrompt: prompt,
        });

        await session.start();
        process.exit(0);
      } catch (error) {
        console.error(chalk.red(`\n❌ Error: ${error instanceof Error ? error.message : String(error)}\n`));
        process.exit(1);
      }
    });

  return command;
}

// ---------------------------------------------------------------------------
// One-shot dispatch
// ---------------------------------------------------------------------------

async function runOneShot(agentType: AgentType, options: ChatOptions): Promise<ChatResult> {
  switch (agentType) {
    case 'claude-code': {
      const runner = new ClaudeCodeRunner();
      return runner.run(options);
    }
    case 'opencode': {
      // The OpenCode server this starts is a child of the CLI: stop it before exiting.
      const runner = new OpenCodeRunner();
      try {
        return await runner.run(options);
      } finally {
        await runner.shutdown();
      }
    }
    case 'core': {
      return runCoreAgent(options);
    }
    default:
      return { success: false, resultText: '', error: `Unknown agent type: ${agentType}`, duration: 0 };
  }
}

// ---------------------------------------------------------------------------
// Core agent (uses ConnectionService)
// ---------------------------------------------------------------------------

async function runCoreAgent(options: ChatOptions): Promise<ChatResult> {
  const startTime = Date.now();
  const { prompt } = options;
  if (!prompt) {
    return { success: false, resultText: '', error: 'No prompt provided', duration: 0 };
  }

  let executor: LLMExecutor;
  try {
    executor = await selectExecutor({ connectionId: options.connectionId });
  } catch (error) {
    return {
      success: false,
      resultText: '',
      error: error instanceof Error ? error.message : String(error),
      duration: Date.now() - startTime,
    };
  }

  if (options.systemPrompt) {
    executor.setSystemPrompt(options.systemPrompt);
  }
  if (options.model) {
    executor.setModel(options.model);
  }

  await attachNativePlugins(executor, options.nativePlugins);

  // Stream reasoning + tool calls + content inline so one-shot core
  // mode matches the interactive REPL and the desktop chat surface.
  // Quiet mode skips the spinner and dim reasoning prefix; the final
  // content still falls through to the caller for piping.
  const renderer = new StreamingRenderer(executor, {
    showReasoning: shouldShowReasoning(),
    showToolCalls: !options.quiet,
    write: options.quiet ? () => undefined : (s) => process.stdout.write(s),
  });
  const response = await renderer.run(prompt);

  return {
    success: true,
    resultText: response.content,
    duration: Date.now() - startTime,
  };
}

/**
 * Register tools from the named native plugins onto the executor and
 * flip auto-perform on. Shared with the interactive REPL via re-export.
 */
export async function attachNativePlugins(
  executor: LLMExecutor,
  pluginNames: string[] | undefined,
): Promise<void> {
  if (!pluginNames || pluginNames.length === 0) return;
  const loader = await getNativePluginLoader();
  let registered = 0;
  for (const name of pluginNames) {
    const tools = loader.getToolsForPlugin(name);
    if (!tools) {
      console.error(chalk.yellow(`Warning: native plugin '${name}' not found; skipping.`));
      continue;
    }
    for (const tool of tools) {
      executor.addTool(tool);
      registered++;
    }
  }
  if (registered > 0) {
    executor.setAutoPerformTool(true);
  }
}
