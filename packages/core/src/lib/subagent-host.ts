/**
 * Per-session host context for the `subagents` plugin.
 *
 * A native plugin tool receives only its `params` — no session, no
 * instrumentation, no notion of who called it — and the plugin loader is a
 * process singleton, so closure state would leak between concurrent
 * sessions. `run_subagent` nevertheless needs three things from whoever is
 * hosting it: somewhere to forward the child's progress, a policy for which
 * personas may be spawned, and a way for the session's Stop button to reach
 * a running child.
 *
 * Rather than thread those through every tool signature, the host publishes
 * them via an AsyncLocalStorage scoped to a single turn — exactly the
 * arrangement {@link ../lib/working-directory} already uses for the cwd.
 * AsyncLocalStorage scopes the value to one async call tree, so two chats
 * running concurrently in the same process never see each other's host.
 *
 * When no host is established (CLI use, tests, direct tool invocation) the
 * plugin still works: it simply runs the subagent without streaming its
 * progress anywhere.
 */

import { AsyncLocalStorage } from 'node:async_hooks';

import { getExplicitWorkingDirectory } from './working-directory.js';

export interface SubagentNotice {
  message: string;
  level?: 'warning';
}

/**
 * A progress signal from a running subagent, for the parent's UI.
 *
 * `source`, where present, names the sub-agent WITHIN the subagent that
 * produced the event — a workflow state or council role (e.g. "primary",
 * "reviewSecondary") when the subagent is running a workflow. It lets the UI
 * attribute a council's hundreds of internal steps to the right role instead
 * of collapsing them into one opaque "subagent" line. `thinking` carries the
 * reasoning trace so it is no longer stripped below the top-level agent.
 */
export type SubagentEvent =
  | {
      kind: 'started';
      runId: string;
      personaId: string;
      personaName: string;
      instruction: string;
      /** What this delegation is for, in a line: the box's title in the transcript. */
      description?: string;
    }
  | {
      kind: 'message';
      runId: string;
      personaId: string;
      content: string;
      thinking?: string;
      source?: string;
      /** The workflow state whose turn produced the message, when it came from a workflow. */
      state?: string;
    }
  | {
      kind: 'tool_call';
      runId: string;
      personaId: string;
      id: string;
      name: string;
      arguments: unknown;
      source?: string;
    }
  | {
      kind: 'tool_result';
      runId: string;
      personaId: string;
      id: string;
      name: string;
      result?: unknown;
      error?: unknown;
      source?: string;
    }
  | {
      kind: 'transition';
      runId: string;
      personaId: string;
      from?: string;
      to: string;
      name?: string;
      source?: string;
    }
  | {
      kind: 'progress';
      runId: string;
      personaId: string;
      /** `notice`: the executor stepped in (a result saved to a file, compaction, a loop guard). */
      phase: 'streaming' | 'retry' | 'limit' | 'error' | 'notice';
      message: string;
      level?: 'warning';
      elapsedMs?: number;
      source?: string;
    }
  | { kind: 'finished'; runId: string; personaId: string; ok: boolean; report?: string; error?: string };

/** The external coding agents a chat can delegate to: the same four a coding chat can drive. */
export const CODING_AGENT_PROVIDERS = ['claude-code', 'codex', 'antigravity', 'mistral-agents'] as const;
export type CodingAgentProvider = typeof CODING_AGENT_PROVIDERS[number];

export interface SubagentHost {
  /**
   * Forward a child's progress to the surrounding session. Must never
   * throw — a broken UI channel is not a reason to fail the subagent.
   */
  emit(event: SubagentEvent): void;

  /**
   * Persona ids that may be spawned from here. Undefined means "any
   * persona"; an empty array disables spawning entirely.
   */
  allowed?: string[];

  /**
   * Set under a read-only run: whatever it delegates runs read-only too.
   * Such a run gets no delegation tools, so this only matters if one slips
   * through.
   */
  readOnly?: boolean;

  /**
   * The persona doing the spawning, if known. Excluded from its own
   * catalogue so an agent cannot trivially recurse into itself.
   */
  selfPersonaId?: string;

  /**
   * How deep we already are. A subagent may itself be given the
   * `subagents` plugin, so this is what stops an unbounded chain.
   */
  depth?: number;

  /**
   * Whether tool calls in this session narrate themselves (a required
   * `wfDescription` per call). Children inherit it, so a delegated run keeps
   * reading the way its parent does. Undefined means on.
   */
  descriptiveMode?: boolean;

  /**
   * Register a cancel callback for the duration of a child run, returning
   * an unregister function. Lets the session's interrupt reach a child that
   * the parent executor knows nothing about.
   */
  registerCancel?(cancel: () => void): () => void;

  /**
   * Delegate a self-contained assignment to an EXTERNAL coding agent
   * (Claude Code, Codex, Antigravity or Mistral Agents), run it to completion in this session's working
   * directory, and return its final report. Distinct from persona delegation:
   * a coding agent is a CLI-driven session, not an LLMExecutor, so it lives on
   * the server and this capability is injected by the host rather than built
   * here. Absent when the host cannot spawn one (a persona subagent, the CLI,
   * tests), in which case the tool reports the capability is unavailable.
   */
  runCodingAgent?(req: {
    provider: CodingAgentProvider;
    instruction: string;
    access?: 'read-only' | 'workspace-write';
    title?: string;
    /** Where to run, when not this session's own directory (a worktree, say). */
    directory?: string;
    /** A model id or short name from {@link SubagentHost.codingModels}; the executor's default when absent. */
    model?: string;
    /** Reasoning effort (`low` … `xhigh`, `max`); the model's default when absent. */
    effort?: string;
    /** The existing TODO element (id or exact title) the agent is to carry out; one is added for it when absent. */
    todo?: string;
    guidelinesNote?: SubagentNotice;
  }): Promise<{ ok: boolean; report?: string; sessionId?: string; error?: string; model?: string; effort?: string }>;

  /**
   * The models (and their reasoning efforts) an external coding agent can
   * run on, as that CLI reports them. Lives on the host for the same reason
   * `runCodingAgent` does; absent where coding agents cannot be spawned.
   */
  codingModels?(provider: CodingAgentProvider): Promise<CodingModelCatalog>;
  /**
   * Ask the delegating agent's own model a small question on the side: one
   * isolated request, its conversation untouched. Picks the guidelines that
   * fit a delegation (agents/delegation-guidelines). Not inherited by
   * {@link childHost}: a child that delegates asks its own model.
   */
  askModel?(system: string, user: string, maxTokens?: number, signal?: AbortSignal): Promise<string | undefined>;
}

export interface CodingModelCatalog {
  defaultModel?: string;
  models: Array<{ id: string; name?: string; efforts?: string[]; defaultEffort?: string }>;
  efforts?: string[];
  warning?: string;
}

/** Hard ceiling on nesting, independent of any host policy. */
export const MAX_SUBAGENT_DEPTH = 3;

const store = new AsyncLocalStorage<SubagentHost>();

/**
 * Run `fn` with `host` as the subagent host for anything it invokes. A
 * nullish host runs `fn` unchanged, inheriting any outer context.
 */
export function runWithSubagentHost<T>(host: SubagentHost | undefined | null, fn: () => T): T {
  if (!host) return fn();
  return store.run(host, fn);
}

/** The host for the current async context, or undefined outside one. */
export function getSubagentHost(): SubagentHost | undefined {
  return store.getStore();
}

/**
 * Derive the host a child should see: one level deeper, attributed to the
 * child persona, and sharing the parent's event sink so a grandchild's
 * progress still reaches the same session.
 *
 * External coding agents are inherited too, at every depth: an orchestrator
 * run as a subagent, or a coder it delegates to, can start a Codex or Claude
 * Code session like the chat at the top can. Without it the orchestration
 * tree stopped one level down. A coding agent is a leaf — it cannot call back
 * into delegation — so passing it down creates no recursion. A child's call
 * runs where the child works unless it names a directory.
 */
export function childHost(
  parent: SubagentHost | undefined,
  personaId: string,
  childAllowed: string[] | undefined,
  options: { readOnly?: boolean } = {},
): SubagentHost {
  const readOnly = options.readOnly === true || parent?.readOnly === true;
  const childPolicy = childAllowed ?? [];
  const allowed = parent?.allowed === undefined
    ? childPolicy
    : parent.allowed.filter((id) => childPolicy.includes(id));
  return {
    emit: (event) => parent?.emit(event),
    allowed,
    selfPersonaId: personaId,
    depth: (parent?.depth ?? 0) + 1,
    registerCancel: parent?.registerCancel?.bind(parent),
    // Inherited unchanged, so a chat that opted out of narration stays opted
    // out all the way down its delegation chain.
    descriptiveMode: parent?.descriptiveMode,
    ...(readOnly ? { readOnly } : {}),
    ...(parent?.runCodingAgent ? { runCodingAgent: codingAgentFor(parent.runCodingAgent.bind(parent), readOnly) } : {}),
    ...(parent?.codingModels ? { codingModels: parent.codingModels.bind(parent) } : {}),
  };
}

function codingAgentFor(
  run: NonNullable<SubagentHost['runCodingAgent']>,
  readOnly: boolean | undefined,
): NonNullable<SubagentHost['runCodingAgent']> {
  return async (req) => {
    // A read-only run shares its checkout with parallel runs: its coding
    // agents may read, not edit. Refused rather than downgraded, so the model
    // knows the edit did not happen.
    if (readOnly && req.access === 'workspace-write') {
      return {
        ok: false,
        error: 'This assignment runs read-only alongside others in the same checkout, so its coding agents do too: ' +
          'use access "read-only", and put the change in your report for the parent to make.',
      };
    }
    return run({ ...req, directory: req.directory ?? getExplicitWorkingDirectory() });
  };
}
