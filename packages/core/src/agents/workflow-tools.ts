/**
 * Workflow-as-tool factory for chat sessions.
 *
 * Turns a set of registry workflows into LLM-facing `Tool`s so a normal
 * chat can invoke a whole workflow inline — the streamlined replacement
 * for launching a separate iterative-workflow chat window. Each workflow
 * becomes a `run_<workflowId>` tool that runs the workflow synchronously
 * on the chat's shared executor (via `spawnWorkflowOnExecutor`, which
 * snapshots/restores the chat's own tools + history around the run).
 *
 * Pinned params (fixed defaults chosen in the launcher) are merged into
 * every call and hidden from the tool schema. Any `projectDirectory`-typed
 * param is auto-filled from the chat's project directory, so the LLM never
 * has to supply a path.
 */


import type { LLMExecutor, Tool, ToolParameter } from '../classes/LLMExecutor.js';
import type { Instrumentation } from '../lib/instrumentation.js';
import { getExplicitWorkingDirectory } from '../lib/working-directory.js';
import type { StateGraphConfig, WorkflowParameter } from '../types/state-machine.js';

import { packageReport, runReport } from './workflow-report.js';
import {
  makeOnePassInputHandler,
  spawnWorkflowOnExecutor,
  type AnswerAsHuman,
  type SpawnWorkflowOptions,
} from './workflow-spawn.js';

/** A resolved workflow to attach, with its fixed defaults. */
export interface WorkflowToolSpec {
  /** Registry id — becomes part of the tool name. */
  workflowId: string;
  /** The resolved workflow config (already loaded from the registry). */
  config: StateGraphConfig;
  /** Fixed input values merged into every call, hidden from the LLM. */
  pinnedParams?: Record<string, unknown>;
}

/** Result of running one workflow pass as a chat tool. */
export interface RunWorkflowResult {
  ok: boolean;
  /** The workflow's final report — the ONLY thing returned to the chat model. */
  report?: string;
  error?: string;
}

/** Shared execution context for the generated tools. */
export interface WorkflowToolContext {
  /** The chat's executor — the workflow runs on it (fallback path only). */
  executor: LLMExecutor;
  /** The chat's project directory; auto-fills `projectDirectory` params. */
  workingDirectory?: string;
  /** Instrumentation forwarded to the child workflow run (fallback path). */
  instrumentation?: Instrumentation;
  /**
   * Require a `wfDescription` on the spawned workflow's tool calls. Threaded
   * from the caller so a child narrates its work like its parent; a delegated
   * run is otherwise the one stretch of transcript showing bare tool names.
   */
  descriptiveMode?: boolean;
  /**
   * Server-injected runner. When provided, the workflow runs as a PROPER
   * standalone execution (its own per-agent connections, its own SSE
   * stream mirrored into the chat as a sub-workflow window), one pass at a
   * time, and only the final report comes back as the tool result. When
   * absent, the tool falls back to the in-process `spawnWorkflowOnExecutor`
   * path (shared executor — does NOT respect per-agent connections).
   */
  runWorkflow?: (params: {
    workflowId: string;
    inputs: Record<string, unknown>;
    /** Per-pass task fed to the workflow's HumanInTheLoop (iterative only). */
    request?: string;
    iterative: boolean;
  }) => Promise<RunWorkflowResult>;
  /**
   * Fallback-path only: stand in for the human at the workflow's HITL states
   * by asking the caller's own model to answer from the session transcript.
   * When absent, an iterative workflow falls back to the canned one-pass
   * handler (answer the opening HITL with `request`, then end).
   */
  answerAsHuman?: AnswerAsHuman;
  registerWorkflowChild?: SpawnWorkflowOptions['registerChild'];
  /** Fallback-path only: the connection a spawned workflow's parallel loops size from. */
  defaultConnection?: SpawnWorkflowOptions['defaultConnection'];
}

/** Sanitize a workflow id into a valid, readable tool-name segment. */
function toolNameFor(workflowId: string): string {
  const slug = workflowId.replace(/[^a-zA-Z0-9_]+/g, '_').replace(/^_+|_+$/g, '');
  return `run_${slug || 'workflow'}`;
}

/** Map a workflow param type onto a JSON-schema tool-param type. */
function toolParamType(t: WorkflowParameter['type']): string {
  switch (t) {
    case 'number': return 'number';
    case 'boolean': return 'boolean';
    case 'object': return 'object';
    case 'array': return 'array';
    // connection ids and directory paths are strings on the wire.
    default: return 'string';
  }
}

/**
 * Fill blank pinned `connection`-typed workflow inputs.
 *
 * `secondaryConnection` takes `secondaryConnectionId` (when configured via
 * `DEFAULT_SECONDARY_CONNECTION_ID`) so a shipped persona whose `pinnedParams`
 * leave `secondaryConnection: ""` does not silently collapse the skeptic onto
 * the primary model; otherwise blank connection pins fall back to
 * `primaryConnectionId`. Explicit non-empty pins are kept as-is.
 */
export function resolvePinnedConnectionParams(
  config: Pick<StateGraphConfig, 'inputParameters'>,
  rawPinned: Record<string, unknown> | undefined,
  primaryConnectionId?: string,
  secondaryConnectionId?: string,
): Record<string, unknown> {
  const pinnedParams = { ...(rawPinned ?? {}) };
  for (const param of config.inputParameters ?? []) {
    if (
      param.type === 'connection' &&
      typeof pinnedParams[param.name] === 'string' &&
      !(pinnedParams[param.name] as string).trim()
    ) {
      const resolved =
        param.name === 'secondaryConnection' && secondaryConnectionId
          ? secondaryConnectionId
          : primaryConnectionId;
      if (resolved) pinnedParams[param.name] = resolved;
    }
  }
  return pinnedParams;
}

/**
 * Build one Tool per spec. A param is exposed to the LLM only when it is
 * neither pinned nor a `projectDirectory` (which the chat auto-fills).
 */
export function createWorkflowTools(
  specs: WorkflowToolSpec[],
  ctx: WorkflowToolContext,
): Tool[] {
  const tools: Tool[] = [];

  for (const spec of specs) {
    const { config, workflowId } = spec;
    const pinned = spec.pinnedParams ?? {};
    const declared = config.inputParameters ?? [];
    const iterative = config.iterative === true;

    const dirParamNames = declared
      .filter((p) => p.type === 'projectDirectory')
      .map((p) => p.name);

    const exposed = declared.filter(
      (p) => !(p.name in pinned) && p.type !== 'projectDirectory',
    );

    const parameters: ToolParameter[] = exposed.map((p) => ({
      name: p.name,
      type: toolParamType(p.type),
      description: p.description,
      required: !!p.required,
      // Constrain the model to the declared options when the param is an enum.
      ...(p.enum && p.enum.length > 0 ? { enum: p.enum } : {}),
    }));

    // Every workflow tool can direct a copy of its report to a repo path.
    parameters.push({
      name: 'save_report_to',
      type: 'string',
      description:
        'Optional project-relative file path to save the full report to (e.g. "docs/dasheng-REFERENCE.md"). ' +
        'Regardless, every report is auto-saved under .synagent/reports/ and the saved path is returned.',
      required: false,
    });

    // Iterative workflows are driven turn-by-turn: the actual task for THIS
    // pass is not a config input parameter — it's the HumanInTheLoop query.
    // Expose it as a required `request` param; each call runs exactly one
    // pass and the chat model decides whether to call again.
    if (iterative) {
      parameters.unshift({
        name: 'request',
        type: 'string',
        description:
          'The task/question for this run. Each call performs one pass and returns its report; call again to iterate further.',
        required: true,
      });
    }

    const descLines = iterative
      ? [
          `Run one pass of the "${config.name}" workflow with your \`request\` and return its report. Call again to iterate. Returns {ok:true,output:{__result}} or {ok:false,error}.`,
        ]
      : [
          `Run the "${config.name}" workflow to completion and return its report as {ok:true,output:{__result}} or {ok:false,error}.`,
        ];
    if (config.description) descLines.push(config.description.trim());

    const tool: Tool = {
      name: toolNameFor(workflowId),
      description: descLines.join(' '),
      parameters,
      executor: async (args: Record<string, unknown>): Promise<string> => {
        // Precedence: pinned defaults < auto-filled project dir < LLM args.
        // `request` is fed to the HITL, not passed as a startWorkflow input.
        const inputs: Record<string, unknown> = { ...pinned };
        // Where the caller works now: fs_cwd may have moved it since the tool was built.
        const workingDirectory = getExplicitWorkingDirectory() ?? ctx.workingDirectory;
        for (const name of dirParamNames) {
          if (workingDirectory) inputs[name] = workingDirectory;
        }
        for (const p of exposed) {
          if (p.name in args && args[p.name] !== undefined) {
            inputs[p.name] = args[p.name];
          }
        }
        const request = iterative ? String(args.request ?? '').trim() : undefined;

        // Preferred path: proper standalone execution (per-agent connections
        // respected, progress mirrored into the chat sub-window).
        if (ctx.runWorkflow) {
          if (iterative && !request) {
            return JSON.stringify({ ok: false, error: '`request` is required for this workflow.' });
          }
          const r = await ctx.runWorkflow({ workflowId, inputs, request, iterative });
          if (!r.ok) return JSON.stringify({ ok: false, error: r.error });

          return JSON.stringify({
            ok: true,
            output: packageReport(r.report ?? '', workflowId, workingDirectory, args.save_report_to),
          });
        }

        // Fallback: in-process spawn on the shared executor. This is the path
        // a persona-subagent takes (no server ChatWorkflowRunner). A workflow's
        // HumanInTheLoop states have no human here, so either the caller's model
        // answers them (answerAsHuman — general, handles any HITL) or, absent
        // that, the canned one-pass handler feeds `request` to the opening HITL.
        if (iterative && !request && !ctx.answerAsHuman) {
          return JSON.stringify({ ok: false, error: '`request` is required for this workflow.' });
        }
        const result = await spawnWorkflowOnExecutor(ctx.executor, config, inputs, {
          instrumentation: ctx.instrumentation,
          workingDirectory,
          descriptiveMode: ctx.descriptiveMode,
          answerAsHuman: ctx.answerAsHuman,
          registerChild: ctx.registerWorkflowChild,
          defaultConnection: ctx.defaultConnection,
          delegatedRequest: request,
          humanInputHandler:
            !ctx.answerAsHuman && iterative && request
              ? makeOnePassInputHandler(request)
              : undefined,
        });
        if (!result.ok) return JSON.stringify(result);
        // The declared outputs stay beside the report, as the run produced them.
        return JSON.stringify({
          ok: true,
          output: {
            ...result.output,
            ...packageReport(runReport(result.output), workflowId, workingDirectory, args.save_report_to),
          },
        });
      },
    };

    tools.push(tool);
  }

  return tools;
}
