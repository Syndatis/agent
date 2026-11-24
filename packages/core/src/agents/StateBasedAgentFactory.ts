/**
 * State-Based Agent Factory
 *
 * Creates StateMachineAgent instances from StateGraphConfig configurations.
 * Supports 6 state types: SimpleTask, Foreach, Decision, HumanInTheLoop, Operation, End.
 */

import type { Tool, LLMExecutor, Response } from '../classes/LLMExecutor.js';
import { HistoryManager } from '../history/HistoryManager.js';
import { Instrumentation, InstrumentationEventType } from '../lib/instrumentation.js';
import { ProviderExecutorFactory } from '../providers/ProviderExecutor.js';
import { HitlResponseCache } from '../services/HitlResponseCache.js';
import type { WorkspaceScope } from '../services/workspace/index.js';
import type { ConnectionConfig } from '../types/connection.js';
import { substituteParams } from '../types/provider.js';
import type { Provider, ProviderContext } from '../types/provider.js';
import type {
  StateGraphConfig,
  StateConfig,
  SimpleTaskStateConfig,
  ForeachStateConfig,
  DecisionStateConfig,
  HumanInTheLoopStateConfig,
  OperationStateConfig,
  SubagentStateConfig,
  ParallelSubagentsStateConfig,
  ParallelAgentSpec,
  EndStateConfig,
  TransitionConfig,
  HistoryMode,
} from '../types/state-machine.js';


import StateMachineAgent, { evaluateParameterMapping } from './StateMachineAgent.js';
import type {
  AgentState,
  StateTransition,
  ConditionFunction,
  EntryActionFunction,
} from './StateMachineAgent.js';
import type {
  DelegateCatalogueEntry,
  DelegateContext,
  DelegateSpawnResult,
} from './workflow-delegate.js';
import { substituteMemoryRefs, type WorkflowMemory } from './workflow-memory.js';
import { captureExecutorState, restoreExecutorState, spawnWorkflowOnExecutor } from './workflow-spawn.js';

/**
 * Options for creating a state machine agent.
 */
export interface CreateAgentOptions {
  /** LLM executor to use */
  executor: LLMExecutor;
  /** Additional tools available to all states */
  tools?: Tool[];
  /** Instrumentation for monitoring */
  instrumentation?: Instrumentation;
  /** Initial parameter values */
  initialParams?: Record<string, unknown>;
  /** Abort on first error */
  abortOnError?: boolean;
  /** Working directory for executable providers */
  workingDirectory?: string;
  /**
   * The project and task this run is filed under — the knowledge scope every
   * state's tools read and write. Omitted, the agent falls back to whatever
   * the surrounding async context carries, which is what a workflow launched
   * from inside a chat inherits.
   */
  workspaceScope?: WorkspaceScope;
  /** Human input handler for HumanInTheLoop states */
  humanInputHandler?: HumanInputHandler;
  /**
   * When true, every tool registered with the executor is wrapped to
   * require an extra `wfDescription` string parameter. The LLM must
   * supply a one-sentence description of what it is doing with each
   * call; the description is forwarded to instrumentation (and thence
   * the UI) but stripped before the real handler runs. Useful for
   * audit-style traces where a "run shell" line should read "Build the
   * project" instead of `shell_exec`. Defaults to false so the option
   * has zero impact on existing flows.
   */
  descriptiveMode?: boolean;
  /**
   * Stable key enabling cross-run persistent memory for iterative
   * workflows (see WorkflowMemoryStore.computeKey). When set, the agent
   * seeds workflowMemory from the durable store at run start and flushes
   * it on every mutation instead of clearing it each run.
   */
  persistentMemoryKey?: string;
  /**
   * The connection the workflow's DEFAULT executor was created from.
   * Parallel-enabled Foreach states without an explicit `connectionId`
   * read their `maxParallel` batch width from this connection and clone
   * per-element child executors off it. Optional: when absent, a
   * parallel Foreach with no `connectionId` degrades to sequential.
   */
  defaultConnection?: ConnectionConfig;
  /**
   * Automatic tool-call ceiling for each LLM turn. `null` disables the
   * ceiling; used by autonomous subagents whose workflows may be long.
   * Undefined keeps the normal workflow-derived safety limit.
   */
  autoToolRoundLimit?: number | null;
}

/**
 * Handler for human input in HumanInTheLoop states.
 */
/**
 * Recently submitted answer to a HumanInTheLoop prompt, surfaced to the
 * UI as a "recent responses" picker. The same shape as
 * `HitlCachedEntry` from `HitlResponseCache` — duplicated here to keep
 * StateBasedAgentFactory dependency-free.
 */
export interface HitlCachedResponse {
  timestamp: string;
  option: string;
  params: Record<string, unknown>;
  preview: string;
}

export interface HumanInputHandler {
  /**
   * Request input from human.
   * Returns the selected option name and any parameter values.
   *
   * `cachedResponses` is optional metadata: previously recorded answers
   * for this exact HITL state + workflow + initialParams tuple. The
   * runtime hands them through so a UI can offer a quick "pick a recent
   * answer" picker; the handler doesn't have to act on them.
   */
  requestInput(
    prompt: string,
    options: Array<{
      name: string;
      label: string;
      description?: string;
      requiredParams?: Array<{ name: string; type: string; label: string; required?: boolean }>;
    }>,
    timeout?: number,
    defaultOption?: string,
    cachedResponses?: HitlCachedResponse[],
  ): Promise<{ option: string; params?: Record<string, unknown> }>;

  /**
   * Send a notification to the human.
   */
  notify?(channel: string, message: string): Promise<void>;
}

/**
 * Factory for creating StateMachineAgent instances from configurations.
 */
export class StateBasedAgentFactory {
  private config!: StateGraphConfig;
  private historyManager: HistoryManager | null = null;
  private humanInputHandler: HumanInputHandler | null = null;
  private workingDirectory: string = process.cwd();
  private workingDirectoryGiven = false;
  private workspaceScope: WorkspaceScope | undefined;
  /** Captured parent options so Subagent states can hand them to the child factory. */
  private parentOptions: CreateAgentOptions | null = null;
  /**
   * Snapshot of the initial parameters passed to `createAgent`. Used as
   * part of the HITL response-cache key so two runs of the same
   * workflow with different inputs (e.g. different `projectFolder`)
   * keep independent histories.
   */
  private initialParamsSnapshot: Record<string, unknown> = {};
  private readonly hitlCache = new HitlResponseCache();

  /**
   * Create a StateMachineAgent from a configuration.
   */
  public createAgent(
    config: StateGraphConfig,
    options: CreateAgentOptions
  ): StateMachineAgent {
    this.config = config;
    this.workingDirectory = options.workingDirectory ?? process.cwd();
    this.workingDirectoryGiven = options.workingDirectory !== undefined;
    this.workspaceScope = options.workspaceScope;
    this.humanInputHandler = options.humanInputHandler ?? null;
    this.parentOptions = options;
    this.initialParamsSnapshot = { ...(options.initialParams ?? {}) };

    const states: AgentState[] = config.states.map((stateConfig) =>
      this.createState(stateConfig)
    );

    const globalPromptGenerator = this.createGlobalPromptGenerator();

    const agent = new StateMachineAgent(
      states,
      config.initialState,
      config.maxIterations ?? 100,
      options.tools ?? [],
      options.executor,
      config.name,
      globalPromptGenerator,
      options.instrumentation,
      options.abortOnError,
      options.autoToolRoundLimit,
    );

    if (options.descriptiveMode) {
      agent.setDescriptiveMode(true);
    }

    if (options.persistentMemoryKey) {
      agent.setPersistentMemoryKey(options.persistentMemoryKey);
    }

    // Path-resolution cwd for built-in tools (file:structured et al.).
    agent.setWorkingDirectory(this.workingDirectory, this.workingDirectoryGiven);
    agent.setWorkspaceScope(this.workspaceScope);

    // Initialize history manager. Pass a provider (not the base executor)
    // so a `clear`/`spawn` history action targets whichever executor the
    // current state actually runs on. States with a per-state `connectionId`
    // get a dedicated per-connection executor that `ensureActiveExecutor`
    // activates BEFORE entry actions fire (see the main loop), so
    // `agent.getExecutor()` resolves to the right one at clear time. Without
    // this, `history: "clear"` would wipe only the base executor and leave
    // the per-connection executors' histories intact.
    this.historyManager = new HistoryManager(
      () => agent.getExecutor(),
      config.defaultHistoryMode ?? 'retain'
    );

    // Set initial parameters
    if (options.initialParams) {
      const params = agent.getStateParameters();
      for (const [key, value] of Object.entries(options.initialParams)) {
        params.set(key, value);
      }
    }

    // Validate configuration
    agent.validateStateConfiguration();

    // Wire delegate bootstrap. The agent calls this lazily on its
    // first registerStateTools tick — we don't load workflows here
    // because createAgent is sync and the catalogue load is async
    // (and most agents never use `delegate` so eager loading would
    // be wasted I/O on every spawn). The closure captures the
    // current options so child agents inherit the parent's executor,
    // working directory, etc.
    if (config.delegates && config.delegates.length > 0) {
      agent.setDelegateBootstrap(() => this.buildDelegateContext(config, options));
    }

    return agent;
  }

  /**
   * Build the {@link DelegateContext} for an agent whose workflow
   * declared a non-empty `delegates: [...]` list.
   *
   * The catalogue lookup is best-effort: ids that don't resolve to a
   * workflow are dropped from the catalogue (so the LLM never sees a
   * broken entry) and surfaced via instrumentation so a desktop /
   * server log makes the misconfiguration visible. The `spawn`
   * closure resolves the child workflow on every call so a registry
   * update between turns is picked up without restarting the
   * parent run.
   */
  private async buildDelegateContext(
    config: StateGraphConfig,
    options: CreateAgentOptions,
  ): Promise<DelegateContext | null> {
    const ids = config.delegates ?? [];
    if (ids.length === 0) return null;

    const { WorkflowService } = await import('../services/WorkflowService.js');

    const catalogue: DelegateCatalogueEntry[] = [];
    for (const id of ids) {
      try {
        const wf = await WorkflowService.getWorkflow(id);
        if (!wf) continue;
        catalogue.push({
          id,
          name: wf.name,
          description: wf.description,
          inputParameters: wf.inputParameters,
          outputParameters: wf.outputParameters,
        });
      } catch {
        /* dropped from catalogue — surfaced as missing on the LLM side */
      }
    }
    if (catalogue.length === 0) return null;

    const spawn = async (
      id: string,
      inputs: Record<string, unknown>,
    ): Promise<DelegateSpawnResult> => {
      const childConfig = await WorkflowService.getWorkflow(id);
      if (!childConfig) {
        return { ok: false, error: `delegate workflow '${id}' not found in registry` };
      }

      // The shared helper snapshots/restores the executor's tools,
      // system prompt, and message history around the child run — all
      // three get clobbered because the executor is shared and a
      // StateMachineAgent mutates them per state. The Subagent *state*
      // (type 'auto') avoids that by transitioning immediately after the
      // child; the delegate *tool* keeps the parent in the same state,
      // so the bookkeeping has to happen around the spawn itself.
      return spawnWorkflowOnExecutor(options.executor, childConfig, inputs, {
        tools: options.tools ?? [],
        instrumentation: options.instrumentation,
        humanInputHandler: this.humanInputHandler ?? undefined,
        abortOnError: options.abortOnError ?? false,
        workingDirectory: options.workingDirectory,
        workspaceScope: options.workspaceScope,
        // A delegated sub-workflow's parallel loops need a width too.
        defaultConnection: options.defaultConnection,
      });
    };

    return { catalogue, spawn };
  }

  /**
   * Create a global prompt generator that handles parameter substitution.
   */
  private createGlobalPromptGenerator(): (
    state: AgentState,
    params: Map<string, unknown>
  ) => Promise<string> | string {
    return (state: AgentState, params: Map<string, unknown>) => {
      // Check if state has a custom prompt
      if (state.prompt) {
        return substituteParams(state.prompt, params as Map<string, unknown>);
      }

      // Generate a default prompt based on state type
      const availableTools = state.tools.map((t) => t.name).join(', ');
      return `You are in the "${state.name}" state. ${state.description}. Available tools: ${availableTools}. What do you want to do?`;
    };
  }

  /**
   * Create an AgentState from a StateConfig.
   */
  private createState(stateConfig: StateConfig): AgentState {
    switch (stateConfig.type) {
      case 'SimpleTask':
        return this.createSimpleTaskState(stateConfig);
      case 'Foreach':
        return this.createForeachState(stateConfig);
      case 'Decision':
        return this.createDecisionState(stateConfig);
      case 'HumanInTheLoop':
        return this.createHumanInTheLoopState(stateConfig);
      case 'Operation':
        return this.createOperationState(stateConfig);
      case 'Subagent':
        return this.createSubagentState(stateConfig);
      case 'ParallelSubagents':
        return this.createParallelSubagentsState(stateConfig);
      case 'End':
        return this.createEndState(stateConfig);
      default:
        throw new Error(`Unknown state type: ${(stateConfig as StateConfig).type}`);
    }
  }

  /**
   * Create a SimpleTask state.
   * LLM performs a task with specific abilities and transitions.
   */
 private createSimpleTaskState(config: SimpleTaskStateConfig): AgentState {
     const transitions = this.createTransitions(config.transitions);

     return {
       name: config.name,
       description: config.description,
       type: 'llm',
       tools: [], // Tools are filtered dynamically via ability system
       transitions,
       prompt: config.prompt,
       entryActions: [this.createHistoryAction(config.historyMode)],
       errorRecoveryTransition: config.errorTransition,
       abilities: config.abilities,
       connectionId: config.connectionId,
     };
   }

  /**
   * Create a Foreach state.
   * Iterates over a collection from a provider.
   */
  /**
   * Resolve the connection a parallel Foreach reads its `maxParallel`
   * batch width from (and clones per-element child executors off).
   * Explicit `connectionId` (id or `${param}` reference) wins; otherwise
   * the workflow's default connection. Null → degrade to sequential.
   */
  private async resolveForeachConnection(
    config: ForeachStateConfig,
    params: Map<string, unknown>,
  ): Promise<ConnectionConfig | null> {
    if (config.connectionId) {
      const { ConnectionService } = await import('../services/ConnectionService.js');
      const id = substituteParams(config.connectionId, params).trim();
      if (!id || id.includes('${')) return null;
      return ((await ConnectionService.getConnection(id)) as ConnectionConfig | null) ?? null;
    }
    return this.parentOptions?.defaultConnection ?? null;
  }

  /**
   * Clone the worker subgraph a Foreach dispatches to — every state
   * reachable from `repeatTransition` WITHOUT crossing the gateway —
   * into a standalone child StateGraphConfig. The loop-back edges
   * (transitions targeting the Foreach state) are rewired to a synthetic
   * End state, so one child run == one per-element pass. Handles both
   * single-state workers and multi-state worker subgraphs.
   */
  private extractWorkerSubgraph(config: ForeachStateConfig): StateGraphConfig {
    const graph = this.config;
    const byName = new Map(graph.states.map((s) => [s.name, s]));
    const endName = `__foreach_${config.name}_done`;
    const visited = new Set<string>();
    const queue: string[] = [config.repeatTransition];
    const states: StateConfig[] = [];

    while (queue.length > 0) {
      const name = queue.shift()!;
      if (visited.has(name) || name === endName) continue;
      visited.add(name);
      const original = byName.get(name);
      if (!original) {
        throw new Error(
          `Foreach state '${config.name}': worker subgraph references unknown state '${name}'.`,
        );
      }
      const copy: any = JSON.parse(JSON.stringify(original));

      // Rewire any edge pointing back at the gateway to the synthetic
      // End; enqueue everything else for the BFS.
      const retarget = (holder: any, key: string) => {
        const target = holder[key];
        if (typeof target !== 'string') return;
        if (target === config.name) holder[key] = endName;
        else queue.push(target);
      };
      if (Array.isArray(copy.transitions)) {
        for (const tr of copy.transitions) {
          if (tr) retarget(tr, 'target');
        }
      }
      retarget(copy, 'targetState'); // Operation / Subagent states
      retarget(copy, 'repeatTransition'); // a nested Foreach inside the worker
      retarget(copy, 'finishTransition');
      retarget(copy, 'errorTransition');

      states.push(copy as StateConfig);
    }

    states.push({
      type: 'End',
      name: endName,
      description: `Per-element pass of Foreach '${config.name}' complete.`,
    } as EndStateConfig);

    return {
      name: `${graph.name}__foreach_${config.name}`,
      version: graph.version ?? '1.0.0',
      initialState: config.repeatTransition,
      maxIterations: graph.maxIterations ?? 100,
      defaultHistoryMode: graph.defaultHistoryMode,
      allowTrustedExpressions: graph.allowTrustedExpressions,
      states,
    };
  }

  private createForeachState(config: ForeachStateConfig): AgentState {
    // Fail fast on the two transitions a Foreach state cannot run
    // without. A JSON file can omit them (TypeScript doesn't enforce
    // shape at load time), and the silent failure mode is brutal —
    // `transitions: [{ target: undefined }, { target: undefined }]`
    // ends up in the AgentState and the runtime throws the generic
    // "Transition target 'undefined' from state '<X>' does not exist"
    // somewhere deep in the loop. Catch it here with a precise error
    // that names the missing field and the state.
    if (typeof config.repeatTransition !== 'string' || config.repeatTransition.trim().length === 0) {
      throw new Error(
        `Foreach state '${config.name}' is missing required 'repeatTransition' (the state to enter for each item in the collection).`,
      );
    }
    if (typeof config.finishTransition !== 'string' || config.finishTransition.trim().length === 0) {
      throw new Error(
        `Foreach state '${config.name}' is missing required 'finishTransition' (the state to enter once the collection is exhausted).`,
      );
    }
    // Architectural invariant: a Foreach state is a GATEWAY. Each
    // entry advances the iterator and dispatches OUT — either to a
    // worker (via `repeatTransition`) or to the done branch (via
    // `finishTransition`). The worker subgraph does the per-item
    // work and then returns to the Foreach via a `next`-style edge,
    // which is what triggers the NEXT iterator advance. Pointing
    // `repeatTransition` at the Foreach itself short-circuits this:
    // the per-item body (whatever the user wrote in the state's
    // prompt) never runs because Foreach is `type: 'auto'` and
    // never invokes the LLM. Catch this at construction time with
    // a precise message + the canonical migration path.
    if (config.repeatTransition === config.name) {
      throw new Error(
        `Foreach state '${config.name}' has 'repeatTransition' pointing at itself, which would spin without running any per-item work. ` +
          `Foreach is a GATEWAY: it advances the iterator and dispatches OUT. The canonical pattern is ` +
          `[${config.name}] --(per item)--> [worker] --(next)--> [${config.name}] --(done)--> [${config.finishTransition}]. ` +
          `Add a separate worker state (typically a SimpleTask containing the per-item prompt) and point ` +
          `'repeatTransition' at that worker; the worker's outgoing transition should target '${config.name}' to advance the iterator.`,
      );
    }
    if (config.finishTransition === config.name) {
      throw new Error(
        `Foreach state '${config.name}' has 'finishTransition' pointing at itself, which is an unreachable terminal. ` +
          `'finishTransition' is the destination once the collection is exhausted — point it at the next state in your workflow.`,
      );
    }
    const iteratorKey = `__foreach_${config.name}_index`;
    const collectionKey = `__foreach_${config.name}_collection`;

    /**
     * Concurrent processing (opt-in via `parallel: true`). Runs the WHOLE
     * loop inside one gateway entry, keeping up to the effective width
     * (min of connection.maxParallel and state maxParallel) elements in
     * flight; each element runs the worker subgraph on its own child agent
     * + executor, from a snapshot of the parent's params, sharing the
     * parent's workflow memory. Failures are isolated — a failing element
     * is recorded and skipped.
     * Returns false when parallelism can't be established (no
     * connection, width <= 1) so the caller degrades to sequential.
     */
    const runParallelSweep = async (
      collection: unknown[],
      params: Map<string, unknown>,
      parentAgent: StateMachineAgent,
    ): Promise<boolean> => {
      const emitInfo = (message: string) => {
        this.parentOptions?.instrumentation?.emit({
          type: InstrumentationEventType.AgentProgress,
          data: { message },
          emitter: `foreach:${config.name}`,
        });
      };

      const conn = await this.resolveForeachConnection(config, params);
      const connWidth =
        typeof conn?.maxParallel === 'number' && Number.isFinite(conn.maxParallel)
          ? conn.maxParallel
          : 1;
      const stateCap =
        typeof config.maxParallel === 'number' && config.maxParallel > 0
          ? config.maxParallel
          : Number.POSITIVE_INFINITY;
      const width = Math.floor(Math.min(connWidth, stateCap));
      if (!conn || width <= 1) {
        emitInfo(
          `Foreach '${config.name}': parallel requested but effective width is ${Math.max(width, 1)} ` +
            `(connection ${conn ? `'${conn.id}' maxParallel=${conn.maxParallel ?? 'unset'}` : 'unresolved'}) — running sequentially.`,
        );
        return false;
      }

      const { ConnectionService } = await import('../services/ConnectionService.js');
      const workerGraph = this.extractWorkerSubgraph(config);
      const sharedMemory = parentAgent.getWorkflowMemory();

      // Snapshot parent params once so every child sees identical inputs
      // (plus its own iterator/index) without racing on the live map.
      const snapshotBase = Object.fromEntries(params);
      delete snapshotBase['nextState'];

      const failures: Array<{ index: number; error: string }> = [];
      emitInfo(
        `Foreach '${config.name}': processing ${collection.length} element(s), up to ${width} at a time, on connection '${conn.id}'.`,
      );

      // Structured progress for UIs (mirrored into chats as
      // `subworkflow_foreach` — drives the tabbed box's X-of-Y meter).
      let completedCount = 0;
      const emitProgress = () => {
        this.parentOptions?.instrumentation?.emit({
          type: InstrumentationEventType.AgentProgress,
          data: {
            event: 'foreach_progress',
            state: config.repeatTransition,
            gateway: config.name,
            completed: completedCount,
            total: collection.length,
          },
          emitter: `foreach:${config.name}`,
        });
      };
      emitProgress();

      // A pool, not batches: up to `width` elements in flight, and the next
      // one starts the moment any finishes. Batches with a barrier made
      // every batch wait for its slowest element — adversarial-review angles
      // take anywhere from 10 to 45 minutes, so a batch of three idled two
      // slots for most of its length.
      let nextIndex = 0;
      const runElement = async (idx: number): Promise<void> => {
        const snapshot: Record<string, unknown> = {
          ...snapshotBase,
          [config.iteratorParam]: collection[idx],
          ...(config.indexParam ? { [config.indexParam]: idx } : {}),
        };
        const executor = await ConnectionService.createExecutor(conn);
        // Per-element agent name: the `#<index>` suffix rides the
        // instrumentation `emitter` so UIs can attribute concurrent
        // children's events to the right element.
        await this.runChildGraph(
          { ...workerGraph, name: `${workerGraph.name}#${idx}` },
          {
            executor,
            snapshot,
            parentAgent,
            sharedMemory,
          },
        );
      };
      const worker = async (): Promise<void> => {
        while (nextIndex < collection.length) {
          // A parent interrupt stops dispatching further elements; children
          // already in flight are interrupted via the interrupt-child
          // registration inside runChildGraph.
          if (parentAgent.isInterrupted()) return;
          const idx = nextIndex++;
          try {
            await runElement(idx);
          } catch (err) {
            const error = err instanceof Error ? err.message : String(err);
            failures.push({ index: idx, error });
            emitInfo(
              `Foreach '${config.name}': element #${idx} failed (${error}) — continuing with the rest.`,
            );
          }
          completedCount += 1;
          emitProgress();
        }
      };
      await Promise.all(Array.from({ length: Math.min(width, collection.length) }, () => worker()));
      failures.sort((a, b) => a.index - b.index);

      if (failures.length > 0) {
        // Leave an audit trail; downstream states see the missing
        // per-element memory keys and handle the gaps themselves.
        params.set(`__foreach_${config.name}_failures`, JSON.stringify(failures));
        emitInfo(
          `Foreach '${config.name}': ${failures.length}/${collection.length} element(s) failed; results for the rest are in workflow memory.`,
        );
      }
      return true;
    };

    // Entry action to initialize or advance the iterator
    const entryAction: EntryActionFunction = async (params, agent) => {
      let collection = params.get(collectionKey) as unknown[] | undefined;
      let index = (params.get(iteratorKey) as number) ?? -1;

      // First time entering: fetch collection from provider
      if (collection === undefined) {
        const context = this.createProviderContext(params, undefined, agent);
        const result = await ProviderExecutorFactory.execute(config.collectionProvider, context);
        if (!result.success) {
          throw new Error(`Foreach collection provider failed: ${result.error}`);
        }
        collection = result.data as unknown[];
        if (!Array.isArray(collection)) {
          throw new Error('Foreach collection provider must return an array');
        }

        // Parallel opt-in: attempt the grouped sweep BEFORE seeding the
        // sequential iterator keys (children must not inherit them). On
        // success the whole collection is done — route to the finish.
        if (config.parallel === true) {
          const done = await runParallelSweep(collection, params, agent);
          if (done) {
            params.set('nextState', config.finishTransition);
            return;
          }
        }

        params.set(collectionKey, collection);
        index = -1;
      }

      // Advance to next item
      index++;
      params.set(iteratorKey, index);

      // Structured progress for UIs: `completed` counts finished
      // elements (== the 0-based index now being dispatched). The
      // session mirror forwards this as `subworkflow_foreach` so the
      // chat's tabbed foreach box shows an authoritative X of Y.
      this.parentOptions?.instrumentation?.emit({
        type: InstrumentationEventType.AgentProgress,
        data: {
          event: 'foreach_progress',
          state: config.repeatTransition,
          gateway: config.name,
          completed: Math.min(index, collection.length),
          total: collection.length,
        },
        emitter: `foreach:${config.name}`,
      });

      if (index < collection.length) {
        // Set iterator param to current item
        params.set(config.iteratorParam, collection[index]);
        if (config.indexParam) {
          params.set(config.indexParam, index);
        }
        // Set next state to repeat transition
        params.set('nextState', config.repeatTransition);
      } else {
        // Done iterating - clean up and go to finish
        params.delete(collectionKey);
        params.delete(iteratorKey);
        params.delete(config.iteratorParam);
        if (config.indexParam) {
          params.delete(config.indexParam);
        }
        params.set('nextState', config.finishTransition);
      }
    };

    return {
      name: config.name,
      description: config.description,
      type: 'auto', // Foreach is automatic
      tools: [],
      transitions: [
        { target: config.repeatTransition, visibleToLLM: false },
        { target: config.finishTransition, visibleToLLM: false },
      ],
      entryActions: [this.createHistoryAction(config.historyMode), entryAction],
      errorRecoveryTransition: config.errorTransition,
    };
  }

  /**
   * Create a Decision state.
   * Branches based on conditions (auto) or LLM choice (manual).
   */
  private createDecisionState(config: DecisionStateConfig): AgentState {
    if (config.mode === 'auto') {
      return this.createAutoDecisionState(config);
    } else {
      return this.createManualDecisionState(config);
    }
  }

  /**
   * Create an auto-decision state that evaluates conditions.
   */
  private createAutoDecisionState(config: DecisionStateConfig): AgentState {
    // Entry action to evaluate decision provider and set next state
    const entryAction: EntryActionFunction = async (params, agent) => {
      if (config.decisionProvider) {
        // Drop the PREVIOUS decision's value before running the provider.
        // executeActions swallows entry-action throws into agent._error and
        // processTransitions still evaluates conditions — without this
        // delete, a failed provider would route on a STALE __decisionValue
        // from an earlier auto-decision state (e.g. a corrupt store file
        // silently "skipping" every remaining month of a scrape).
        params.delete('__decisionValue');
        const context = this.createProviderContext(params, undefined, agent);
        const result = await ProviderExecutorFactory.execute(config.decisionProvider, context);
        if (!result.success) {
          throw new Error(`Decision provider failed: ${result.error}`);
        }
        params.set('__decisionValue', result.data);
      }
    };

    // Create condition functions for each transition
    const transitions = config.transitions.map((t) => {
      const transition: StateTransition = {
        name: t.name,
        description: t.description,
        target: t.target,
        visibleToLLM: false,
        parameterMapping: t.parameterMappings,
      };

      if (t.condition) {
        transition.condition = this.createConditionFunction(t.condition);
      }

      if (t.record) {
        transition.record = t.record;
      }

      return transition;
    });

    return {
      name: config.name,
      description: config.description,
      type: 'auto',
      tools: [],
      transitions,
      entryActions: [this.createHistoryAction(config.historyMode), entryAction],
      errorRecoveryTransition: config.errorTransition,
    };
  }

  /**
   * Create a manual decision state where LLM chooses.
   */
private createManualDecisionState(config: DecisionStateConfig): AgentState {
     const transitions = this.createTransitions(config.transitions);

     return {
       name: config.name,
       description: config.description,
       type: 'llm',
       tools: [],
       transitions,
       prompt: config.decisionPrompt ?? config.description,
       entryActions: [this.createHistoryAction(config.historyMode)],
       errorRecoveryTransition: config.errorTransition,
       abilities: config.abilities,
       connectionId: config.connectionId,
     };
   }

  /**
   * Create a HumanInTheLoop state.
   * Pauses execution until human provides input.
   */
  private createHumanInTheLoopState(config: HumanInTheLoopStateConfig): AgentState {
    // Entry action to request human input
    const entryAction: EntryActionFunction = async (params, agent) => {
      // If the human interaction already ran inline (the transition tool that
      // entered this human-gated state resolved it before returning, so the
      // model received a coherent tool result rather than a stray follow-up
      // completion), the main loop's re-entry must NOT prompt again —
      // `nextState` and params were already recorded during the inline pass.
      if (agent.consumeInlineHumanGate(agent.getCurrentState())) {
        return;
      }
      if (!this.humanInputHandler) {
        throw new Error(
          'HumanInTheLoop state requires a humanInputHandler to be configured'
        );
      }

      // Resolve `${param}` and `$memory("key")` references in the
      // prompt before showing it to the user. Without the memory pass
      // every form prompt that referenced workflow memory rendered
      // raw `$memory(...)` text, which is meaningless to the user.
      const memory = agent.getWorkflowMemory();
      const resolvePrompt = (text: string) =>
        substituteMemoryRefs(substituteParams(text, params as Map<string, unknown>), memory);

      // Send notifications if configured
      if (config.notifications && this.humanInputHandler.notify) {
        for (const channel of config.notifications) {
          await this.humanInputHandler.notify(channel, resolvePrompt(config.prompt));
        }
      }

      // Request input from human. Coerce loose option shapes so
      // `name` is always present even if the source workflow only
      // had `label`/`target`.
      let normalizedOptions = config.options.map((opt) => {
        const loose = opt as unknown as Record<string, unknown>;
        const target =
          typeof opt.transition === 'string' && opt.transition.length > 0
            ? opt.transition
            : typeof loose.target === 'string'
              ? (loose.target as string)
              : '';
        const name =
          typeof opt.name === 'string' && opt.name.length > 0
            ? opt.name
            : typeof opt.label === 'string'
              ? opt.label
              : target || 'option';
        return { ...opt, name, transition: target };
      });

      // Free-text shortcut: when every option lands at the same target
      // and none demand parameters, there is no real "pick" to make.
      // Collapse the redundant choice into a single synthesized option
      // that asks for a `userInput` text field. The prompt then reads
      // as instructions and the user's typed answer lands in
      // `params.userInput` (and as a user message for the next state's
      // LLM to consume).
      //
      // We intentionally do NOT collapse when `mode: 'form'` alone is
      // declared but the options funnel to distinct targets: in that
      // case the workflow author still wants the user to pick a branch.
      // The `mode` field on HumanInTheLoopStateConfig is informational
      // for now (see types/state-machine.ts) and behavior is driven by
      // option shape.
      const optionsLackParams = normalizedOptions.every(
        (opt) => !opt.requiredParams || opt.requiredParams.length === 0,
      );
      const uniqueTargets = new Set(normalizedOptions.map((o) => o.transition).filter(Boolean));
      const collapseToFreeText = optionsLackParams && uniqueTargets.size === 1;
      if (collapseToFreeText) {
        const target = normalizedOptions[0]?.transition ?? '';
        normalizedOptions = [
          {
            ...normalizedOptions[0],
            name: 'submit',
            label: 'Submit response',
            description: undefined,
            transition: target,
            requiredParams: [
              {
                name: 'userInput',
                type: 'text',
                label: 'Your response (multi-line; opens an editor)',
                required: true,
              },
            ],
          } as typeof normalizedOptions[number],
        ];
      }

      // Response cache: lookup recent answers for this exact workflow +
      // state + initialParams tuple so the UI can surface a "recent
      // responses" picker. Disabled unless the state explicitly opts in
      // with `cacheResponses`.
      const cacheCfg = (config as unknown as Record<string, unknown>).cacheResponses;
      const cacheLimit = typeof cacheCfg === 'number' ? Math.max(1, Math.floor(cacheCfg)) : 5;
      const cacheEnabled = cacheCfg === true || (typeof cacheCfg === 'number' && cacheCfg > 0);
      let cachedResponses: HitlCachedResponse[] | undefined;
      if (cacheEnabled) {
        try {
          cachedResponses = await this.hitlCache.get(
            this.config.name,
            config.name,
            this.initialParamsSnapshot,
            cacheLimit,
          );
        } catch (err) {
          console.warn(`[StateBasedAgentFactory] HITL cache lookup failed for ${config.name}:`, err);
        }
      }

      const response = await this.humanInputHandler.requestInput(
        resolvePrompt(config.prompt),
        normalizedOptions.map((opt) => ({
          name: opt.name,
          label: opt.label,
          description: opt.description,
          requiredParams: opt.requiredParams,
        })),
        config.timeout,
        config.defaultOption,
        cachedResponses,
      );

      // Find the selected option
      const selectedOption = normalizedOptions.find((opt) => opt.name === response.option);
      if (!selectedOption) {
        throw new Error(`Invalid option selected: ${response.option}`);
      }

      // Record into the response cache so future visits can offer it
      // back. Done before the param-mutation block so a thrown
      // parameterMapping evaluation doesn't lose the user's typed text.
      if (cacheEnabled) {
        try {
          await this.hitlCache.record(
            this.config.name,
            config.name,
            this.initialParamsSnapshot,
            { option: response.option, params: response.params ?? {} },
            cacheLimit,
          );
        } catch (err) {
          console.warn(`[StateBasedAgentFactory] HITL cache record failed for ${config.name}:`, err);
        }
      }

      // Record the user's HITL input as a message in the executor so it
      // gets captured in the interaction history for context preservation
      // across state transitions with history: "clear".
      //
      // Multi-line `text` params (the typical form-mode `userInput`) are
      // delivered verbatim — collapsing them to 300 chars made the next
      // state's LLM lose every detail the user typed past the first
      // sentence. Short scalar params still inline next to the option
      // label so the message stays a single readable block.
      const hasMultiLineText = (selectedOption.requiredParams ?? []).some(
        (rp) =>
          rp.type === 'text' &&
          typeof response.params?.[rp.name] === 'string' &&
          (response.params[rp.name] as string).length > 0,
      );
      const inlineEntries: string[] = [];
      const blockEntries: string[] = [];
      for (const [k, v] of Object.entries(response.params ?? {})) {
        if (v === undefined || v === null || v === '') continue;
        const isText =
          (selectedOption.requiredParams ?? []).find((rp) => rp.name === k)?.type === 'text';
        const valStr = typeof v === 'string' ? v : JSON.stringify(v);
        if (isText && valStr.length > 200) {
          blockEntries.push(`### ${k}\n${valStr}`);
        } else {
          inlineEntries.push(`${k}=${valStr.slice(0, 1000)}`);
        }
      }
      const inlinePart = inlineEntries.length > 0 ? ` (${inlineEntries.join('; ')})` : '';
      const userInputText = blockEntries.length > 0
        ? `Selected: ${selectedOption.label}${inlinePart}\n\n${blockEntries.join('\n\n')}`
        : `Selected: ${selectedOption.label}${inlinePart}`;
      void hasMultiLineText;
      // During inline resolution we are mid-tool-loop: the executor's last
      // message is the assistant `tool_call` whose result has not been
      // recorded yet. Injecting a `user` message here would land between the
      // tool_call and its tool result (invalid for OpenAI; a double-user turn
      // for Anthropic). Skip it — the human's selection is carried in the
      // transition tool's result and in `nextState`/params, and this state's
      // history is cleared before any downstream LLM turn anyway.
      if (!agent.isResolvingHumanGatedInline()) {
        agent.getExecutor().addMessage({ role: 'user', content: userInputText });
      }

      // Set any provided parameters
      if (response.params) {
        for (const [key, value] of Object.entries(response.params)) {
          params.set(key, value);
        }
      }

      // Apply defaultValue for each requiredParam that is still missing/empty
      if (selectedOption.requiredParams) {
        for (const rp of selectedOption.requiredParams) {
          const current = params.get(rp.name);
          if (current === undefined || current === null || current === '') {
            if (rp.defaultValue !== undefined) {
              params.set(rp.name, rp.defaultValue);
            }
          }
        }
      }

      // Apply parameter mappings from the selected option (if defined)
      if (selectedOption.parameterMappings) {
        const decisionValue = params.get('__decisionValue');
        const lastValue = params.get('result');
        for (const [target, expression] of Object.entries(selectedOption.parameterMappings)) {
          params.set(target, evaluateParameterMapping(expression, params, decisionValue, lastValue));
        }
      }

      // Set next state based on selection
      params.set('nextState', selectedOption.transition);
    };

    // Create transitions for each option. Defensive against loose
    // option shapes (`target` instead of `transition`, missing `name`):
    // normalizeStateGraphConfig should already have rewritten these,
    // but workflows loaded directly without normalization (e.g. older
    // CLI paths) would otherwise wire transitions with target=undefined
    // and fail validation with a misleading message.
    const transitions: StateTransition[] = config.options.map((opt) => {
      const loose = opt as unknown as Record<string, unknown>;
      const target =
        typeof opt.transition === 'string' && opt.transition.length > 0
          ? opt.transition
          : typeof loose.target === 'string'
            ? (loose.target as string)
            : '';
      const name =
        typeof opt.name === 'string' && opt.name.length > 0
          ? opt.name
          : typeof opt.label === 'string'
            ? opt.label
            : target || 'option';
      const transition: StateTransition = {
        name,
        description: opt.description ?? opt.label,
        target,
        visibleToLLM: false, // Transitions are controlled by human input, not LLM
        parameterMapping: opt.parameterMappings,
      };
      // If this HITL state declares a conversationId, record the user's
      // selection so it survives history: "clear" in the target state.
      if (config.conversationId) {
        transition.record = { conversationId: config.conversationId, role: 'user' };
      }
      return transition;
    });

    return {
      name: config.name,
      description: config.description,
      type: 'auto', // Auto because transitions are handled by entry action
      tools: [],
      transitions,
      entryActions: [this.createHistoryAction(config.historyMode), entryAction],
      errorRecoveryTransition: config.errorTransition,
      // A HumanInTheLoop state advances ONLY on an explicit human
      // selection. This flag makes processTransitions refuse to
      // auto-advance it (which would otherwise fire the first option and
      // hand control to the next state's LLM if the input request failed).
      humanGated: true,
    };
  }

  /**
   * Create an Operation state.
   * LLM must call a specific transition with required parameters.
   */
  private createOperationState(config: OperationStateConfig): AgentState {
    // Captured by the entry action below so the operation tool can
    // mutate stateParams (and request the transition) from inside its
    // executor closure. Without this hook the tool's JSON return value
    // was never wired to anything — `__operationComplete` was the
    // declared transition condition but nothing set it, so the state
    // would burn LLM turns until the stuck detector aborted.
    let liveStateParams: Map<string, unknown> | null = null;

    const paramList = config.requiredParams.map((p) => p.name).join(', ');
    const operationTool: Tool = {
      name: config.requiredTransition,
      description:
        `Finalise the "${config.name}" operation. ` +
        `Call this tool once you have produced the output described in the state prompt — ` +
        `it commits the work and transitions the workflow to the next state ("${config.targetState}"). ` +
        `Required parameters: ${paramList}.`,
      parameters: config.requiredParams.map((p) => ({
        name: p.name,
        type: p.type,
        description: p.description,
        required: p.required,
        ...(p.items ? { items: p.items } : {}),
      })),
      executor: async (args: Record<string, unknown>) => {
        // Validate required parameters
        for (const param of config.requiredParams) {
          if (param.required && args[param.name] === undefined) {
            return JSON.stringify({ success: false, error: `Missing required parameter: ${param.name}` });
          }

          // Run validation expression if provided
          if (param.validation && args[param.name] !== undefined) {
            const isValid = await this.evaluateExpression(param.validation, {
              value: args[param.name],
              params: new Map(),
            });
            if (!isValid) {
              return JSON.stringify({ success: false, error: `Validation failed for parameter: ${param.name}` });
            }
          }
        }

        // Commit the call onto stateParams so processTransitions on the
        // next iteration sees a destination and transitions there. We
        // also mirror each argument as a stateParam (the workflow's
        // next-state prompt commonly references the same name, e.g.
        // ${summaryText}) and set __operationComplete for any custom
        // expressions still keyed off it.
        if (liveStateParams) {
          for (const [k, v] of Object.entries(args)) {
            liveStateParams.set(k, v);
          }
          liveStateParams.set('__operationComplete', true);
          liveStateParams.set('nextState', config.targetState);
        }

        // The work is committed and the state is over, so the turn is too —
        // exactly like a transition tool. Without `endsTurn` the executor
        // asked the model for a follow-up in a finished state: one wasted
        // round trip per Operation visit (33 min across two weeks of
        // sessions), and models kept working there — the skeptic made 55
        // more tool calls after submitting its rebuttal. A failed call above
        // leaves the turn open so the model can fix its arguments.
        return { content: JSON.stringify({ success: true, nextState: config.targetState }), endsTurn: true };
      },
    };

    const captureParams: EntryActionFunction = async (params, _agent) => {
      liveStateParams = params;
      // Clear leftover markers from a previous Operation visit so we
      // don't auto-transition before the LLM has run.
      params.delete('__operationComplete');
    };

    return {
      name: config.name,
      description: config.description,
      type: 'semi-auto', // Semi-auto: LLM works, transition fires once tool is called
      tools: [operationTool],
      transitions: [
        {
          target: config.targetState,
          visibleToLLM: false,
          condition: async (params) => params.get('__operationComplete') === true,
        },
      ],
      prompt: config.prompt,
      entryActions: [this.createHistoryAction(config.historyMode), captureParams],
      errorRecoveryTransition: config.errorTransition,
      abilities: config.abilities,
      connectionId: config.connectionId,
    };
  }

  /**
   * Create a Subagent state.
   * Loads a workflow from the registry and runs it as a child agent;
   * its returnParams flow back into the parent's stateParams.
   */
  private createSubagentState(config: SubagentStateConfig): AgentState {
    const parentOptions = this.parentOptions;

    const entryAction: EntryActionFunction = async (params, parentAgent) => {
      // Lazy-import to break the package-level cycle between agents/services.
      const { WorkflowService } = await import('../services/WorkflowService.js');
      const child = await WorkflowService.getWorkflow(config.workflowId);
      if (!child) {
        throw new Error(`Subagent workflow '${config.workflowId}' not found in registry`);
      }

      // Build the child's input params by evaluating inputMappings against
      // the parent's params; literal fallback when expression evaluation
      // throws (matches the transition.parameterMapping convention).
      const childParams: Record<string, unknown> = {};
      if (config.inputMappings) {
        const decisionValue = params.get('__decisionValue');
        const lastValue = params.get('result');
        for (const [target, expression] of Object.entries(config.inputMappings)) {
          childParams[target] = evaluateParameterMapping(expression, params, decisionValue, lastValue);
        }
      }

      // Resolve the executor: explicit connectionId wins, otherwise the
      // child inherits the parent's executor instance.
      let childExecutor: LLMExecutor;
      if (config.connectionId) {
        const { ConnectionService } = await import('../services/ConnectionService.js');
        const conn = await ConnectionService.getConnection(config.connectionId);
        if (!conn) {
          throw new Error(`Connection '${config.connectionId}' not found for subagent state`);
        }
        childExecutor = await ConnectionService.createExecutor(conn);
      } else if (parentOptions?.executor) {
        childExecutor = parentOptions.executor;
      } else {
        throw new Error('Subagent state has no connectionId and no parent executor to inherit');
      }

      const sharedExecutor = childExecutor === parentOptions?.executor;
      const savedExecutor = sharedExecutor ? captureExecutorState(childExecutor) : null;
      let childAgent: StateMachineAgent;
      let result: Response;
      try {
        ({ agent: childAgent, result } = await this.runChildGraph(child, {
          executor: childExecutor,
          snapshot: childParams,
          parentAgent,
          abortOnError: true,
        }));
      } finally {
        if (savedExecutor) restoreExecutorState(childExecutor, savedExecutor);
      }

      // Pull back: child's final stateParams, then apply outputMappings
      // (rename) and returnParams (passthrough). outputMappings wins.
      const childParamsMap = childAgent.getStateParameters();
      if (config.outputMappings) {
        for (const [src, dest] of Object.entries(config.outputMappings)) {
          if (childParamsMap.has(src)) {
            params.set(dest, childParamsMap.get(src));
          }
        }
      }
      if (config.returnParams) {
        for (const name of config.returnParams) {
          if (childParamsMap.has(name) && !(config.outputMappings && name in config.outputMappings)) {
            params.set(name, childParamsMap.get(name));
          }
        }
      }
      params.set(`${config.name}__result`, result.content);
      params.set('nextState', config.targetState);
    };

    return {
      name: config.name,
      description: config.description,
      type: 'auto',
      tools: [],
      transitions: [{ target: config.targetState, visibleToLLM: false }],
      entryActions: [this.createHistoryAction(config.historyMode), entryAction],
      errorRecoveryTransition: config.errorTransition,
    };
  }

  /**
   * Create a ParallelSubagents state.
   * Runs each configured agent CONCURRENTLY on its own connection with its
   * own abilities, then writes each agent's findings into the parent's
   * stateParams under its `outputKey`. Each child is an independent
   * executor + StateMachineAgent (the only safe concurrency shape — a
   * StateMachineAgent mutates its executor per state, so children must not
   * share one). Each child is a minimal one-shot agent forced to call
   * `report(findings)` before ending, giving structured output.
   */
  /**
   * Build and run ONE child agent for a concurrent branch — the shared
   * core of `ParallelSubagents` branches and parallel-Foreach elements.
   * Each child gets its own executor + its own StateMachineAgent (the
   * only safe way to run agents in parallel: a StateMachineAgent mutates
   * its executor per state), inherits the parent's tools/instrumentation/
   * cwd, and is registered for interrupt fan-out for the duration of its
   * run. When `sharedMemory` is provided the child writes into the
   * PARENT's workflow memory (parallel-Foreach findings contract).
   */
  private async runChildGraph(
    childConfig: StateGraphConfig,
    opts: {
      executor: LLMExecutor;
      snapshot: Record<string, unknown>;
      parentAgent: StateMachineAgent;
      sharedMemory?: WorkflowMemory;
      abortOnError?: boolean;
    },
  ): Promise<{ agent: StateMachineAgent; result: Response }> {
    const childFactory = new StateBasedAgentFactory();
    const childAgent = childFactory.createAgent(childConfig, {
      executor: opts.executor,
      tools: this.parentOptions?.tools ?? [],
      instrumentation: this.parentOptions?.instrumentation,
      initialParams: opts.snapshot,
      humanInputHandler: this.humanInputHandler ?? undefined,
      abortOnError: opts.abortOnError ?? false,
      workingDirectory: this.workingDirectory,
      workspaceScope: this.workspaceScope,
      descriptiveMode: this.parentOptions?.descriptiveMode,
      // A child with its own memory object must not persist under the
      // parent's key: parallel children would race and overwrite each other.
      // Shared-memory children already mutate the parent's live store.
      persistentMemoryKey: undefined,
      defaultConnection: this.parentOptions?.defaultConnection,
      autoToolRoundLimit: this.parentOptions?.autoToolRoundLimit,
    });
    if (opts.sharedMemory) {
      childAgent.setWorkflowMemory(opts.sharedMemory);
    }

    // Forward a parent interrupt to this child (which runs on its own
    // executor). Registration also interrupts immediately if the parent
    // was already cancelled before this child started.
    opts.parentAgent.registerInterruptChild(childAgent);
    let result: Response;
    try {
      result = await childAgent.execute(opts.snapshot);
    } finally {
      opts.parentAgent.unregisterInterruptChild(childAgent);
    }
    return { agent: childAgent, result };
  }

  private createParallelSubagentsState(config: ParallelSubagentsStateConfig): AgentState {
    const maxChildIterations = config.maxChildIterations ?? 30;

    // Minimal one-shot child: do the work with the granted (typically
    // read-only) abilities, then commit findings via `report`.
    const runOn = async (
      spec: ParallelAgentSpec,
      childExecutor: LLMExecutor,
      snapshot: Record<string, unknown>,
      parentAgent: StateMachineAgent,
    ): Promise<{ outputKey: string; findings: unknown }> => {
      const childConfig: StateGraphConfig = {
        name: `${config.name}__${spec.label}`,
        version: '1.0.0',
        initialState: 'work',
        maxIterations: maxChildIterations,
        states: [
          {
            type: 'Operation',
            name: 'work',
            description: `Parallel agent "${spec.label}"`,
            prompt: spec.prompt,
            abilities: spec.abilities ?? [],
            requiredTransition: 'report',
            requiredParams: [
              {
                name: 'findings',
                type: 'string',
                description: 'Your findings and conclusions from this exploration.',
                required: true,
              },
            ],
            targetState: 'done',
          },
          { type: 'End', name: 'done', description: 'Exploration complete' },
        ],
      };

      const { agent: childAgent } = await this.runChildGraph(childConfig, {
        executor: childExecutor,
        snapshot,
        parentAgent,
      });
      const childParams = childAgent.getStateParameters();
      return { outputKey: spec.outputKey, findings: childParams.get('findings') ?? '' };
    };

    const runAgent = async (
      spec: ParallelAgentSpec,
      params: Map<string, unknown>,
      snapshot: Record<string, unknown>,
      parentAgent: StateMachineAgent,
    ): Promise<{ outputKey: string; findings: unknown; skipped?: boolean }> => {
      const { ConnectionService } = await import('../services/ConnectionService.js');
      if (!spec.connectionId?.trim()) {
        // No connection named: the workflow's default one, on an executor of
        // the agent's own (the parent's cannot be shared between agents).
        const fallback = this.parentOptions?.defaultConnection;
        if (!fallback) {
          throw new Error(
            `ParallelSubagents state '${config.name}': agent '${spec.label}' names no connectionId and the run has no default connection.`,
          );
        }
        return runOn(spec, await ConnectionService.createExecutor(fallback), snapshot, parentAgent);
      }
      const connId = substituteParams(spec.connectionId, params).trim();
      if (!connId || connId.includes('${')) {
        // Optional participant whose connection wasn't supplied: skip it
        // instead of failing the whole state, but still populate its
        // outputKey so downstream `${outputKey}` references resolve.
        if (spec.optional) {
          return {
            outputKey: spec.outputKey,
            findings: `(skipped: the "${spec.label}" agent has no connection configured)`,
            skipped: true,
          };
        }
        throw new Error(
          `ParallelSubagents state '${config.name}': agent '${spec.label}' has an unresolved connectionId '${spec.connectionId}'.`,
        );
      }
      const conn = await ConnectionService.getConnection(connId);
      if (!conn) {
        throw new Error(
          `ParallelSubagents state '${config.name}': connection '${connId}' (agent '${spec.label}') not found.`,
        );
      }
      if (conn.active === false && spec.optional) {
        return {
          outputKey: spec.outputKey,
          findings: `(skipped: the "${spec.label}" agent's connection '${conn.name || conn.id}' is deactivated)`,
          skipped: true,
        };
      }
      return runOn(spec, await ConnectionService.createExecutor(conn), snapshot, parentAgent);
    };

    const entryAction: EntryActionFunction = async (params, parentAgent) => {
      // Snapshot the parent params once so every child sees the same
      // ${query}/${projectFolder}/… values without racing on the live map.
      const snapshot = Object.fromEntries(params);
      // allSettled, NOT all: one child failing must not abandon its
      // still-running siblings. Promise.all rejects at the FIRST failure,
      // which orphaned the surviving children mid-run (they kept working,
      // unawaited, into a state the parent had already left) and dropped
      // every finding — a council run lost its primary explorer's entire
      // exploration to a transient connection error on the secondary.
      const settled = await Promise.allSettled(
        config.agents.map((spec) => runAgent(spec, params, snapshot, parentAgent)),
      );
      const failures: string[] = [];
      let produced = 0;
      settled.forEach((res, i) => {
        const spec = config.agents[i];
        if (res.status === 'fulfilled') {
          params.set(res.value.outputKey, res.value.findings);
          if (!res.value.skipped) produced += 1;
        } else {
          const msg = res.reason instanceof Error ? res.reason.message : String(res.reason);
          failures.push(`${spec.label}: ${msg}`);
          // Populate the outputKey anyway so downstream `${outputKey}`
          // references resolve — and so the next state KNOWS this
          // perspective is missing instead of silently synthesizing
          // from a gap.
          params.set(spec.outputKey, `(agent "${spec.label}" FAILED: ${msg})`);
        }
      });
      if (produced === 0) {
        // Nothing succeeded — that's a genuine state failure, not a
        // degraded-but-usable result.
        throw new Error(
          `ParallelSubagents state '${config.name}': no agent produced findings` +
            (failures.length ? ` — ${failures.join('; ')}` : ''),
        );
      }
      params.set('nextState', config.targetState);
    };

    return {
      name: config.name,
      description: config.description,
      type: 'auto',
      tools: [],
      transitions: [{ target: config.targetState, visibleToLLM: false }],
      entryActions: [this.createHistoryAction(config.historyMode), entryAction],
      errorRecoveryTransition: config.errorTransition,
    };
  }

  /**
   * Create an End state.
   * Terminal state that finalizes the workflow.
   */
  private createEndState(config: EndStateConfig): AgentState {
    // Entry action to prepare output
    const entryAction: EntryActionFunction = async (params, _agent) => {
      // Collect output parameters
      if (config.outputParams) {
        const output: Record<string, unknown> = {};
        for (const paramName of config.outputParams) {
          if (params.has(paramName)) {
            output[paramName] = params.get(paramName);
          }
        }
        params.set('__output', output);
      }

      // Set success message if provided
      if (config.successMessage) {
        params.set(
          '__successMessage',
          substituteParams(config.successMessage, params as Map<string, unknown>)
        );
      }
    };

    return {
      name: config.name,
      description: config.description,
      type: 'auto',
      tools: [],
      transitions: [], // No transitions - terminal state
      entryActions: [this.createHistoryAction(config.historyMode), entryAction],
    };
  }

  /**
   * Create StateTransition objects from TransitionConfig array.
   */
  private createTransitions(configs: TransitionConfig[]): StateTransition[] {
    return configs.map((config) => {
      const transition: StateTransition = {
        name: config.name,
        description: config.description,
        target: config.target,
        visibleToLLM: config.llmVisible ?? true,
        parameterMapping: config.parameterMappings,
      };

      if (config.condition) {
        transition.condition = this.createConditionFunction(config.condition);
      }

      if (config.record) {
        transition.record = config.record;
      }

      return transition;
    });
  }

  /**
   * Create a condition function from an expression string.
   */
  private createConditionFunction(expression: string): ConditionFunction {
    return async (params: Map<string, unknown>, agent: StateMachineAgent) => {
      // For auto-decision states, result in conditions refers to the provider output
      const resultValue = params.get('__decisionValue');
      const result = await this.evaluateExpression(expression, { params, result: resultValue, agent });
      return Boolean(result);
    };
  }

  /**
   * Evaluate a JavaScript expression in a sandboxed context.
   */
  private async evaluateExpression(
    expression: string,
    context: { params?: Map<string, unknown>; agent?: StateMachineAgent; value?: unknown; result?: unknown }
  ): Promise<unknown> {
    // Use the expression provider executor for sandboxed evaluation
    const provider: Provider = {
      type: 'expression',
      expression,
      trusted: this.config.allowTrustedExpressions ?? false,
    };

    const providerContext = this.createProviderContext(
      context.params ?? new Map(),
      context.result,
      context.agent,
    );
    const result = await ProviderExecutorFactory.execute(provider, providerContext);

    if (!result.success) {
      throw new Error(`Expression evaluation failed: ${result.error}`);
    }

    return result.data;
  }

  /**
   * Create a provider execution context.
   *
   * Pass `agent` whenever it is reachable (entry actions get it as a
   * second argument) so the executor can resolve `$memory("key")`
   * references in provider strings — without this, harness/executable
   * providers see the raw `$memory(...)` text instead of the value.
   */
  private createProviderContext(
    params: Map<string, unknown>,
    result?: unknown,
    agent?: StateMachineAgent,
  ): ProviderContext {
    return {
      params,
      allowTrusted: this.config.allowTrustedExpressions ?? false,
      workingDirectory: this.workingDirectory,
      result,
      memory: agent ? agent.getWorkflowMemory() : undefined,
    };
  }

  /**
   * Create an entry action for history management.
   */
  private createHistoryAction(mode?: HistoryMode): EntryActionFunction {
    return async (_params, agent) => {
      // During inline human-gated resolution (a transition tool resolving a
      // HumanInTheLoop entry action mid-tool-loop), skip the history reset:
      // clearing here would wipe the in-flight tool turn (the assistant
      // `tool_call` this entry runs under). The real clear/boundary update
      // happens when the main loop re-enters the state after the turn
      // completes — preserving the lastPreparedState bookkeeping.
      if (agent.isResolvingHumanGatedInline()) {
        return;
      }
      if (this.historyManager) {
        await this.historyManager.prepareForState(
          agent.getCurrentState(),
          mode ?? this.config.defaultHistoryMode
        );
      }
    };
  }
}

/**
 * Legacy type exports for backward compatibility.
 * @deprecated Use StateGraphConfig from types/state-machine.ts
 */
export type { StateGraphConfig as StateMachineConfiguration };
