/**
 * Workflow runner library
 */

import { readFileSync, existsSync, readdirSync } from 'fs';
import { basename, dirname, resolve } from 'path';

import { StateBasedAgentFactory, HumanInputHandler } from '@syndatis-agent/core/agents';
import { LLMExecutor, StreamingChunk } from '@syndatis-agent/core/classes/LLMExecutor';
import { MCPClientWrapper } from '@syndatis-agent/core/classes/MCPClientWrapper';
import { FileInstrumentation } from '@syndatis-agent/core/lib/FileInstrumentation';
import {
  Instrumentation,
  InstrumentationEventType,
  type InstrumentationEvent,
  CompoundInstrumentation
} from '@syndatis-agent/core/lib/instrumentation';
import { resolveProjectWorkingDirectory } from '@syndatis-agent/core/lib/working-directory';
import { getNativePluginLoader } from '@syndatis-agent/core/plugins';
import { FileService, WorkflowService, WorkflowMemoryStore, normalizeStateGraphConfig } from '@syndatis-agent/core/services';
import type { StateGraphConfig } from '@syndatis-agent/core/types/state-machine';
import { registerHarnessProvider } from '@syndatis-agent/harness';
import chalk from 'chalk';
import inquirer from 'inquirer';

import type { WorkflowExecutionResult, ObserverCallbacks, CLIConfig } from '../types/index.js';

/**
 * Create a CLI-based human input handler using inquirer
 */
function createCLIHumanInputHandler(): HumanInputHandler {
  return {
    async requestInput(
      prompt: string,
      options: Array<{
        name: string;
        label: string;
        description?: string;
        requiredParams?: Array<{ name: string; type: string; label: string; required?: boolean }>;
      }>,
      timeout?: number,
      defaultOption?: string
    ): Promise<{ option: string; params?: Record<string, unknown> }> {
      console.log(chalk.cyan('\n' + '='.repeat(60)));
      console.log(chalk.cyan('📋 Human Input Required'));
      console.log(chalk.cyan('='.repeat(60)));
      console.log('\n' + prompt + '\n');

      // Single-option HITL state (e.g. form-mode collapsed by the
      // factory): skip the redundant pick prompt and go straight to
      // required-param collection. Otherwise present the choice list.
      let selectedOption: string;
      let selectedConfig: typeof options[number] | undefined;
      if (options.length === 1) {
        selectedConfig = options[0];
        selectedOption = selectedConfig.name;
      } else {
        const choices = options.map((opt, index) => ({
          name: `${index + 1}. ${opt.label}${opt.description ? ` - ${opt.description}` : ''}`,
          value: opt.name,
          short: opt.label,
        }));
        const defaultIndex = defaultOption
          ? options.findIndex((o) => o.name === defaultOption)
          : 0;
        const answers = await inquirer.prompt({
          type: 'select',
          name: 'selectedOption',
          message: 'Please select an option:',
          choices,
          default: defaultIndex >= 0 ? defaultIndex : 0,
        });
        selectedOption = answers.selectedOption as string;
        selectedConfig = options.find((o) => o.name === selectedOption);
      }
      const params: Record<string, unknown> = {};

      // If the option has required params, prompt for them. `text` type
      // opens an editor (multi-line); other types use a single-line
      // input. `boolean` collects a yes/no via confirm.
      if (selectedConfig?.requiredParams && selectedConfig.requiredParams.length > 0) {
        console.log(chalk.yellow('\nPlease provide the following information:\n'));

        for (const param of selectedConfig.requiredParams) {
          const promptType =
            param.type === 'text'
              ? 'editor'
              : param.type === 'boolean'
                ? 'confirm'
                : 'input';
          const paramAnswer = await inquirer.prompt({
            type: promptType as 'input' | 'editor' | 'confirm',
            name: 'value',
            message: `${param.label}:`,
            validate:
              promptType === 'confirm'
                ? undefined
                : (input: unknown) => {
                    if (param.required && (!input || String(input).trim() === '')) {
                      return `${param.label} is required`;
                    }
                    return true;
                  },
          });
          if (param.type === 'number') {
            params[param.name] = Number(paramAnswer.value);
          } else if (param.type === 'boolean') {
            params[param.name] = Boolean(paramAnswer.value);
          } else {
            params[param.name] = paramAnswer.value;
          }
        }
      }

      console.log(chalk.green(`\n✓ Selected: ${selectedConfig?.label || selectedOption}\n`));
      console.log(chalk.cyan('='.repeat(60) + '\n'));

      return { option: selectedOption, params: Object.keys(params).length > 0 ? params : undefined };
    },

    async notify(channel: string, message: string): Promise<void> {
      console.log(chalk.blue(`\n📢 [${channel}] ${message}\n`));
    },
  };
}

export class WorkflowRunner {
  private config: CLIConfig;

  constructor(config?: Partial<CLIConfig>) {
    this.config = {
      workflowsDir: config?.workflowsDir || resolve(process.cwd(), 'workflows'),
      defaultLlmProvider: config?.defaultLlmProvider,
      defaultModel: config?.defaultModel,
    };
    // Idempotent: ensures the 'harness' Provider variant resolves when
    // a workflow references one (e.g. report_architecture in a Decision).
    registerHarnessProvider();
  }

  /**
   * Load a workflow by registry id or file path.
   *
   * Lookup order:
   *   1. If the input has no path separators and no .json suffix, try
   *      WorkflowService (~/.synagent/workflows/<id>.json).
   *   2. Fall back to <workflowsDir>/<input> as a JSON file.
   *
   * The registry auto-migrates the bundled CLI workflows on first call,
   * so users with no per-host customisation never notice the change;
   * users who customised packages/cli/workflows/ keep working since the
   * filesystem fallback still resolves their paths.
   */
  async loadWorkflow(workflowPath: string): Promise<StateGraphConfig> {
    const looksLikeRegistryId =
      !workflowPath.includes('/') &&
      !workflowPath.includes('\\') &&
      !workflowPath.endsWith('.json');
    if (looksLikeRegistryId) {
      const registryHit = await WorkflowService.getWorkflow(workflowPath);
      if (registryHit) return registryHit;
    }

    const fullPath = resolve(this.config.workflowsDir, workflowPath);
    if (!existsSync(fullPath)) {
      throw new Error(
        `Workflow not found: '${workflowPath}'. Tried registry id and ${fullPath}.`,
      );
    }

    const content = readFileSync(fullPath, 'utf-8');
    return JSON.parse(content) as StateGraphConfig;
  }

  /**
   * Run a workflow with given parameters
   */
  async runWorkflow(
    workflowPath: string,
    executor: LLMExecutor,
    params: Record<string, unknown>,
    callbacks?: ObserverCallbacks,
    runOptions: {
      /**
       * Opt-in transcript logging (--log-file). `true` logs to
       * ~/.synagent/logs/<workflow>-<timestamp>/transcript.jsonl; a string is the
       * exact file path to append to.
       */
      logFile?: string | boolean;
      /**
       * Force descriptive mode on/off. When omitted, iterative workflows
       * (or those declaring descriptiveModeDefault) default it on.
       */
      descriptiveMode?: boolean;
    } = {}
  ): Promise<WorkflowExecutionResult> {
    const startTime = Date.now();

    try {
      // Load workflow configuration. Normalize so legacy / loosely
      // shaped configs (e.g. HumanInTheLoop options that use `target`
      // instead of `transition`, or are missing `name`) don't trip
      // the StateMachineAgent's transition-target validation. The
      // desktop editor already normalizes on load — mirror it here.
      const workflowConfig = normalizeStateGraphConfig(
        await this.loadWorkflow(workflowPath),
      );

      // Create executor and agent instrumentations from callbacks.
      // The agent instrumentation is parameterised on the workflow name
      // so child agents spawned via the `delegate` tool — whose
      // AgentProgress events flow through the same compound
      // instrumentation — do not corrupt the top-level state-tracking
      // callbacks. Without the filter, an observer running `--verbose`
      // would print transitions for the child workflow (`route_format`,
      // `produce_short`, …) interleaved with the parent's, suggesting
      // the parent jumped into states it doesn't even own.
      const executorInstrumentation = this.createExecutorInstrumentation(callbacks);
      const agentInstrumentation = this.createAgentInstrumentation(
        callbacks,
        workflowConfig.name,
      );

      // Combine into a single compound instrumentation
      const instrumentations: Instrumentation[] = [];
      if (executorInstrumentation) instrumentations.push(executorInstrumentation);
      if (agentInstrumentation) instrumentations.push(agentInstrumentation);

      // Opt-in transcript sink (--log-file): every instrumentation event
      // of the run (prompts, replies, tool calls/results, state
      // transitions) appended as JSON Lines. Streaming token deltas
      // bypass instrumentation (chunkHandler) and are not included.
      if (runOptions.logFile) {
        let fileSink: FileInstrumentation;
        if (typeof runOptions.logFile === 'string') {
          const fullPath = resolve(runOptions.logFile);
          fileSink = new FileInstrumentation(dirname(fullPath), basename(fullPath));
        } else {
          // One directory per run, mirroring the server's layout
          // (~/.synagent/logs/<run>/transcript.jsonl).
          const stamp = new Date().toISOString().replace(/[:.]/g, '-');
          fileSink = new FileInstrumentation(
            resolve(FileService.getSynagentDir(), 'logs', `${workflowConfig.name ?? 'workflow'}-${stamp}`),
            'transcript.jsonl',
          );
        }
        instrumentations.push(fileSink);
        console.log(`Transcript log: ${fileSink.getLogFilePath()}`);
      }

      const compoundInstrumentation = instrumentations.length > 0
        ? new CompoundInstrumentation(instrumentations)
        : undefined;

      // Check if workflow states require abilities (i.e., need MCP tools)
      const usesAbilities = workflowConfig.states?.some((state: any) => 
        state.abilities && Array.isArray(state.abilities) && state.abilities.length > 0
      );

      // Initialize MCP clients + native plugins if abilities are used
      // (both populate the same global AbilityRegistry). The
      // "Initializing..." chatter used to land in the user's terminal
      // before the workflow even began streaming — drop it. The
      // wrapper's own console output is gated by SYNDATIS_DEBUG_MCP=1.
      if (usesAbilities) {
        await getNativePluginLoader();
        const mcpWrapper = new MCPClientWrapper(); // Load all servers from mcp.json
        await mcpWrapper.initializeClients();
      }

      // Create state-based agent — the factory passes instrumentation
      // to the StateMachineAgent constructor, which sets it on the executor.
      // We do NOT set instrumentation on the executor directly to avoid
      // it being overwritten by the agent constructor.
      const factory = new StateBasedAgentFactory();
      
      // Create human input handler for HumanInTheLoop states
      const humanInputHandler = createCLIHumanInputHandler();

      const projectWorkingDir = resolveProjectWorkingDirectory(params);
      // Descriptive mode: explicit runOption wins; else default on for
      // iterative workflows (and those declaring descriptiveModeDefault).
      const descriptiveMode =
        typeof runOptions.descriptiveMode === 'boolean'
          ? runOptions.descriptiveMode
          : workflowConfig.descriptiveModeDefault === true || workflowConfig.iterative === true;
      // Cross-run persistent memory key (iterative workflows only).
      const persistentMemoryKey = workflowConfig.persistentMemory
        ? WorkflowMemoryStore.computeKey(workflowConfig.name, workflowConfig.persistentMemory, projectWorkingDir) ?? undefined
        : undefined;

      const agent = factory.createAgent(workflowConfig, {
        executor,
        tools: [], // No inherent tools; all tools come from MCP via abilities
        instrumentation: compoundInstrumentation,
        humanInputHandler,
        // Run file/shell tools in the workflow's target directory (e.g.
        // --project-folder), not the CLI process cwd.
        workingDirectory: projectWorkingDir,
        descriptiveMode,
        persistentMemoryKey,
      });

      // Wire streaming chunks (reasoning + content) through to caller
      // callbacks so the CLI can render tokens live during a workflow
      // run, matching the desktop session view.
      if (
        (callbacks?.onToken || callbacks?.onReasoningToken) &&
        typeof (agent as any).setChunkHandler === 'function'
      ) {
        (agent as any).setChunkHandler((chunk: StreamingChunk) => {
          if (chunk.reasoning_delta) callbacks?.onReasoningToken?.(chunk.reasoning_delta);
          if (chunk.delta) callbacks?.onToken?.(chunk.delta);
        });
      }

      // Execute the workflow
      callbacks?.onMessage?.(`Starting workflow: ${workflowConfig.name}`);
      const result = await agent.execute(params);

      const duration = Date.now() - startTime;

      // Parse result content
      let outputParams: Record<string, unknown> = {};
      try {
        outputParams = JSON.parse(result.content);
      } catch {
        outputParams = { content: result.content };
      }

      return {
        success: true,
        finalState: result.content as string,
        outputParams,
        duration,
        iterations: 0,
      };
    } catch (error) {
      const duration = Date.now() - startTime;

      callbacks?.onError?.(error as Error);

      return {
        success: false,
        error: error instanceof Error ? error.message : String(error),
        duration,
        iterations: 0,
      };
    }
  }

  /**
   * Create instrumentation for observing executor-level events. Only
   * tool-call lifecycle bubbles up — prompt/response narration is
   * deliberately dropped because the streaming chunk handler already
   * renders the LLM's reasoning + content inline. Set
   * `SYNDATIS_DEBUG_RUNNER=1` to opt back into the verbose narration.
   */
  private createExecutorInstrumentation(callbacks?: ObserverCallbacks): Instrumentation | undefined {
    if (!callbacks) return undefined;
    const debug = process.env.SYNDATIS_DEBUG_RUNNER === '1';

    return {
      emit: (event: InstrumentationEvent) => {
        const data = event.data as any;

        switch (event.type) {
          case InstrumentationEventType.ToolCallRequested:
            if (data && data.name) {
              // Tool name only — long argument JSON used to swamp the
              // terminal. Callers that want the args can hook
              // onToolCall(name, data) themselves.
              callbacks?.onToolCall?.(data.name, data);
            }
            break;

          case InstrumentationEventType.ToolCallFinished:
            if (data && data.toolCall) {
              callbacks?.onToolComplete?.(data.toolCall.name);
            }
            break;

          case InstrumentationEventType.PromptExecutionError:
            if (data instanceof Error) {
              callbacks?.onError?.(data);
            }
            break;

          case InstrumentationEventType.PromptExecutionStarted:
          case InstrumentationEventType.PromptExecutionFinished:
            if (debug) {
              callbacks?.onMessage?.(
                event.type === InstrumentationEventType.PromptExecutionStarted
                  ? '🤖 Prompt started'
                  : '✅ Prompt finished',
              );
            }
            break;
        }
      },
    };
  }

  /**
   * Create instrumentation for observing agent-level events. Mirrors
   * the executor-level slimming: state transitions surface as
   * onStateEnter/Exit/onTransition callbacks, but the narration string
   * (`🔄 Transition: a → b`) is gone — let the consumer format that
   * however they like. The generic "Progress" / "Agent started" /
   * "Agent response received" events are dropped entirely as noise.
   */
  private createAgentInstrumentation(
    callbacks?: ObserverCallbacks,
    parentAgentName?: string,
  ): Instrumentation | undefined {
    if (!callbacks) return undefined;

    return {
      emit: (event: InstrumentationEvent) => {
        const data = event.data as any;

        if (
          event.type === InstrumentationEventType.AgentProgress &&
          data?.fromState &&
          data?.toState
        ) {
          // Ignore transitions emitted by child agents spawned via the
          // `delegate` tool. Their state names belong to a completely
          // different state graph; surfacing them as if they were
          // parent transitions would mislead the observer.
          if (
            event.emitter &&
            parentAgentName &&
            event.emitter !== parentAgentName
          ) {
            return;
          }
          callbacks?.onStateExit?.(data.fromState);
          callbacks?.onStateEnter?.(data.toState);
          callbacks?.onTransition?.(data.fromState, data.toState);
        }
      },
    };
  }

  /**
   * List all available workflows from the registry and any extras the
   * user has dropped into `workflowsDir`. Registry hits identify
   * themselves with `source: 'registry'` so the run command can show
   * users which id to pass.
   */
  async listWorkflows(): Promise<WorkflowInfo[]> {
    const out: WorkflowInfo[] = [];
    const seenNames = new Set<string>();

    try {
      const entries = await WorkflowService.listWorkflows();
      for (const { id, config } of entries) {
        out.push({
          name: config.name,
          description: config.description,
          version: config.version,
          path: id,
          initialState: config.initialState,
          tags: config.tags,
          source: 'registry',
        });
        seenNames.add(config.name);
      }
    } catch (err) {
      console.warn('[WorkflowRunner] Registry listing failed:', err);
    }

    // Surface any leftover JSONs in workflowsDir that haven't made it
    // into the registry (custom local files, e.g. an in-progress one
    // outside ~/.synagent/workflows). Skip duplicates by name.
    try {
      if (existsSync(this.config.workflowsDir)) {
        for (const file of readdirSync(this.config.workflowsDir)) {
          if (!file.endsWith('.json')) continue;
          try {
            const raw = readFileSync(resolve(this.config.workflowsDir, file), 'utf-8');
            const cfg = JSON.parse(raw) as StateGraphConfig;
            if (!cfg?.name || seenNames.has(cfg.name)) continue;
            out.push({
              name: cfg.name,
              description: cfg.description,
              version: cfg.version,
              path: file,
              initialState: cfg.initialState,
              tags: cfg.tags,
              source: 'file',
            });
            seenNames.add(cfg.name);
          } catch (err) {
            console.warn(`[WorkflowRunner] Skipping ${file}:`, err);
          }
        }
      }
    } catch (err) {
      console.warn('[WorkflowRunner] Filesystem listing failed:', err);
    }

    return out;
  }
}

interface WorkflowInfo {
  name: string;
  description?: string;
  version: string;
  path: string;
  initialState: string;
  tags?: string[];
  /** "registry" = ~/.synagent/workflows/<id>.json; "file" = workflowsDir entry */
  source?: 'registry' | 'file';
}
