/**
 * Workflow runner library
 */

import { readFileSync, existsSync, readdirSync } from 'fs';
import { basename, dirname, resolve } from 'path';

import { StateBasedAgentFactory, HumanInputHandler } from '@syndatis-agent/core/agents';
import { mcpServersForWorkflow, persistentMemoryKeyFor, workflowUsesAbilities } from '@syndatis-agent/core/agents/workflow-launch';
import { LLMExecutor, StreamingChunk } from '@syndatis-agent/core/classes/LLMExecutor';
import { MCPClientWrapper } from '@syndatis-agent/core/classes/MCPClientWrapper';
import { FileInstrumentation } from '@syndatis-agent/core/lib/FileInstrumentation';
import {
  Instrumentation,
  InstrumentationEventType,
  type InstrumentationEvent,
  CompoundInstrumentation
} from '@syndatis-agent/core/lib/instrumentation';
import { runWithMcpTools } from '@syndatis-agent/core/lib/run-mcp-tools';
import { resolveProjectWorkingDirectory } from '@syndatis-agent/core/lib/working-directory';
import { getNativePluginLoader } from '@syndatis-agent/core/plugins';
import { FileService, WorkflowService, normalizeStateGraphConfig } from '@syndatis-agent/core/services';
import type { ConnectionConfig } from '@syndatis-agent/core/types/connection';
import type { StateGraphConfig } from '@syndatis-agent/core/types/state-machine';
import { registerHarnessProvider } from '@syndatis-agent/harness';
import chalk from 'chalk';

import type { WorkflowExecutionResult, ObserverCallbacks, CLIConfig } from '../types/index.js';

import { askHumanInput } from './prompts.js';

/** Human input for an in-process run, asked at the terminal. */
function createCLIHumanInputHandler(): HumanInputHandler {
  return {
    async requestInput(prompt, options, _timeout, defaultOption) {
      console.log(chalk.cyan('\n' + '='.repeat(60)));
      console.log(chalk.cyan('📋 Human Input Required'));
      console.log(chalk.cyan('='.repeat(60)) + '\n');
      const answer = await askHumanInput({ prompt, options, defaultOption });
      const chosen = options.find((option) => option.name === answer.option);
      console.log(chalk.green(`\n✓ Selected: ${chosen?.label || answer.option}\n`));
      console.log(chalk.cyan('='.repeat(60) + '\n'));
      return answer;
    },

    async notify(channel: string, message: string): Promise<void> {
      console.log(chalk.blue(`\n📢 [${channel}] ${message}\n`));
    },
  };
}

/** A name with no path separator and no `.json`: a registry id (`~/.synagent/workflows/<id>.json`). */
export function isRegistryWorkflowId(ref: string): boolean {
  return !ref.includes('/') && !ref.includes('\\') && !ref.endsWith('.json');
}

/** A workflow found by `resolveWorkflow`: its registry id, or the file it was read from. */
export interface ResolvedWorkflow {
  id?: string;
  path?: string;
  config: StateGraphConfig;
}

/**
 * The persistent-memory key of a run, as the server keys it: the registry id,
 * or a file's own `id` (else its file name). Memory kept under the workflow's
 * name by earlier versions is copied to that key once.
 */
export function persistentMemoryKey(workflow: ResolvedWorkflow, projectFolder: string | undefined): Promise<string | undefined> {
  const { config } = workflow;
  if (!config.persistentMemory) return Promise.resolve(undefined);
  return persistentMemoryKeyFor(config, workflow.id ?? workflow.path ?? config.name, projectFolder);
}

export class WorkflowRunner {
  private config: CLIConfig;

  constructor(config?: Partial<CLIConfig>) {
    this.config = {
      workflowsDir: config?.workflowsDir || resolve(process.cwd(), 'workflows'),
    };
    // Idempotent: ensures the 'harness' Provider variant resolves when
    // a workflow references one (e.g. report_architecture in a Decision).
    registerHarnessProvider();
  }

  /**
   * Find a workflow by registry id, by file (under `workflowsDir`, then as
   * given, from the current directory), or by the name `list` shows. Throws
   * naming the workflows there are.
   */
  async resolveWorkflow(ref: string, byName = true): Promise<ResolvedWorkflow> {
    if (isRegistryWorkflowId(ref)) {
      const hit = await WorkflowService.getWorkflow(ref);
      if (hit) return { id: ref, config: hit };
    }
    for (const path of [resolve(this.config.workflowsDir, ref), resolve(ref)]) {
      if (existsSync(path)) return { path, config: JSON.parse(readFileSync(path, 'utf-8')) as StateGraphConfig };
    }
    const workflows = await this.listWorkflows();
    const named = byName ? workflows.find((w) => w.name === ref) : undefined;
    if (named) return this.resolveWorkflow(named.path, false);
    const available = workflows.map((w) => `  - ${w.name} (${w.path})`).join('\n');
    throw new Error(`Workflow not found: '${ref}'.${available ? `\nAvailable workflows:\n${available}` : ''}`);
  }

  /** The workflow's config, found as `resolveWorkflow` finds it. */
  async loadWorkflow(ref: string): Promise<StateGraphConfig> {
    return (await this.resolveWorkflow(ref)).config;
  }

  /**
   * Run a workflow with given parameters
   */
  async runWorkflow(
    workflow: string | ResolvedWorkflow,
    executor: LLMExecutor,
    params: Record<string, unknown>,
    callbacks?: ObserverCallbacks,
    runOptions: {
      /**
       * The connection `executor` runs on. A `parallel: true` Foreach sizes
       * its pool from it and a ParallelSubagents agent naming no connection
       * runs on it; without one every such loop runs one element at a time.
       */
      connection?: ConnectionConfig;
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
      const resolved = typeof workflow === 'string' ? await this.resolveWorkflow(workflow) : workflow;
      const workflowConfig = normalizeStateGraphConfig(resolved.config);

      // Create executor and agent instrumentations from callbacks. The agent
      // instrumentation takes the workflow name so that transitions of child
      // agents spawned by the `delegate` tool, which flow through the same
      // compound instrumentation, are not reported as the parent's.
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

      // Native plugins and the MCP servers the workflow's abilities call
      // for, as the server starts them (both populate the same global
      // AbilityRegistry). Quietly: the wrapper's own console output is gated
      // by SYNDATIS_DEBUG_MCP=1.
      let mcpClient: MCPClientWrapper | undefined;
      if (workflowUsesAbilities(workflowConfig)) {
        await getNativePluginLoader();
        const mcpServers = mcpServersForWorkflow(workflowConfig);
        if (mcpServers.length > 0) {
          mcpClient = new MCPClientWrapper(mcpServers);
          await mcpClient.initializeClients();
        }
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
      const memoryKey = await persistentMemoryKey({ ...resolved, config: workflowConfig }, projectWorkingDir);

      const agent = factory.createAgent(workflowConfig, {
        executor,
        tools: [], // No inherent tools; all tools come from MCP via abilities
        instrumentation: compoundInstrumentation,
        humanInputHandler,
        // Run file/shell tools in the workflow's target directory (e.g.
        // --project-folder), not the CLI process cwd.
        workingDirectory: projectWorkingDir,
        descriptiveMode,
        persistentMemoryKey: memoryKey,
        defaultConnection: runOptions.connection,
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
      const result = await runWithMcpTools(mcpClient ? [mcpClient] : [], () => agent.execute(params));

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
      };
    } catch (error) {
      const duration = Date.now() - startTime;

      callbacks?.onError?.(error as Error);

      return {
        success: false,
        error: error instanceof Error ? error.message : String(error),
        duration,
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
              // The name is what is printed; the arguments ride along
              // for callers that want them.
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
