/**
 * Workflow delegation — built-in `delegate` tool.
 *
 * Mirrors the workflow-memory module's shape: an ability-gated factory
 * that returns LLM-facing tools. Unlike MCP-provided abilities, this
 * one is purely in-process — the tool spawns a child StateMachineAgent
 * using the same machinery as the `Subagent` state.
 *
 * The catalogue (which workflows the LLM may delegate to) is declared
 * at the parent workflow level as `delegates: string[]`. The tool's
 * description enumerates each entry with its declared input/output
 * parameters so the LLM knows the contract of every callable
 * sub-workflow without a separate "list" round-trip.
 *
 * Gating: a state must include the `skill:delegate` ability before
 * any tools from this module are registered. Combined with the
 * top-level `delegates` whitelist, this gives a state-level *and*
 * workflow-level on/off switch.
 */

import { Tool } from '../classes/LLMExecutor.js';
import type { WorkflowParameter } from '../types/state-machine.js';

/** Ability identifier that unlocks the `delegate` tool. */
export const DELEGATE_ABILITY = 'skill:delegate';

/**
 * Metadata for one entry in the delegate catalogue, pre-loaded by the
 * factory so the tool description can list every callable workflow
 * with its declared contract.
 */
export interface DelegateCatalogueEntry {
  /** Workflow id (filename stem in the workflow registry). */
  id: string;
  /** Display name from the child workflow's `name` field. */
  name: string;
  /** Optional description from the child workflow. */
  description?: string;
  /** Child workflow's declared input parameters. */
  inputParameters?: WorkflowParameter[];
  /** Child workflow's declared output parameters. */
  outputParameters?: WorkflowParameter[];
}

/**
 * Result shape returned by `DelegateContext.spawn`.
 *
 * Discriminated on `ok`: success cases carry an `output` map keyed by
 * the child workflow's declared `outputParameters`; failure cases
 * carry a textual `error`. The tool serialises this to JSON so the
 * LLM sees a stable, machine-parsable response regardless of which
 * branch fired.
 */
export type DelegateSpawnResult =
  | { ok: true; output: Record<string, unknown> }
  | { ok: false; error: string };

/**
 * Delegation context plumbed in from the agent factory. The factory
 * owns the closure over the parent executor, instrumentation, working
 * directory, etc., so this module stays decoupled from
 * WorkflowService / ConnectionService.
 */
export interface DelegateContext {
  /** Pre-loaded list of delegate workflows the LLM may call. */
  catalogue: DelegateCatalogueEntry[];
  /** Run the named child workflow synchronously and collect its outputs. */
  spawn: (id: string, inputs: Record<string, unknown>) => Promise<DelegateSpawnResult>;
}

/**
 * Render a parameter list as a compact one-liner.
 *
 * The format is `name:type` per entry, with `*` suffix marking
 * required parameters and `,` as the separator. Compact on purpose:
 * OpenAI caps tool descriptions at 1024 chars and this list runs
 * inside that budget. Per-param descriptions live on the workflow's
 * JSON definition — the tool description is just there to make the
 * LLM aware of the contract *shape*.
 *
 * Examples:
 *   `filePath:str*, topic:str, format:str*`
 *   `(none)`
 */
function renderParamList(params: WorkflowParameter[] | undefined): string {
  if (!params || params.length === 0) return '(none)';
  const short = (t: string): string => {
    switch (t) {
      case 'string': return 'str';
      case 'number': return 'num';
      case 'boolean': return 'bool';
      case 'object': return 'obj';
      case 'array': return 'arr';
      case 'connection': return 'conn';
      case 'projectDirectory': return 'dir';
      default: return t;
    }
  };
  return params
    .map((p) => `${p.name}:${short(p.type)}${p.required ? '*' : ''}`)
    .join(', ');
}

/**
 * Truncate a one-liner description to a budget while still ending on a
 * sentence-ish boundary when possible. Used to keep the
 * per-delegate blurb short enough that the overall tool description
 * stays under OpenAI's 1024-char limit even for catalogues with five
 * or six entries.
 */
function shortDesc(text: string | undefined, limit: number): string {
  if (!text) return '';
  const trimmed = text.trim();
  if (trimmed.length <= limit) return trimmed;
  // Prefer cutting at the first sentence boundary inside the budget.
  const slice = trimmed.slice(0, limit);
  const periodAt = slice.lastIndexOf('. ');
  if (periodAt > limit / 2) return slice.slice(0, periodAt + 1);
  return slice.replace(/\s+\S*$/, '') + '…';
}

/**
 * Build the delegate tool's description string. Compact by design:
 * OpenAI rejects tool descriptions over 1024 chars and Anthropic's
 * attention drops off on long descriptions. The LLM needs three
 * things from this string:
 *
 *   1. Awareness that the tool exists and what it broadly does.
 *   2. The list of available delegate ids (so it picks a valid one).
 *   3. Each delegate's input/output *shape* (names + types) — enough
 *      to assemble a call without a separate "list" round-trip.
 *
 * Everything else (full per-param descriptions, prose around the
 * delegate's behaviour) lives on the delegate workflow itself and can
 * be inspected through the workflow editor. Keeping the description
 * minimal also leaves room in the LLM's tool-call attention budget
 * for actual reasoning about which delegate to call.
 *
 * Suffix legend: `*` after a param name marks a required parameter.
 */
function renderDelegateDescription(catalogue: DelegateCatalogueEntry[]): string {
  const lines: string[] = [
    'Run another workflow as a sub-agent (sync). Returns {ok:true,output:{...}} or {ok:false,error}. `*` = required param.',
    'Delegates:',
  ];
  // Allocate ~80-120 chars per delegate; truncate the per-workflow
  // description aggressively. With a 1024 budget, this lets us list
  // ~6 delegates comfortably and still leaves headroom for the
  // intro/legend lines above.
  const PER_DELEGATE_DESC_LIMIT = 110;
  for (const entry of catalogue) {
    const desc = shortDesc(entry.description, PER_DELEGATE_DESC_LIMIT);
    const head = desc ? `${entry.id}: ${desc}` : entry.id;
    lines.push(`• ${head}`);
    lines.push(`  in[${renderParamList(entry.inputParameters)}] → out[${renderParamList(entry.outputParameters)}]`);
  }
  return lines.join('\n');
}

/**
 * Build the LLM-facing delegate tools for a state.
 *
 * Returns an empty array unless BOTH (a) the state has the
 * `skill:delegate` ability and (b) the agent's `DelegateContext`
 * carries at least one catalogue entry. The two-key gate is
 * intentional: a workflow that lists `delegates` but never enables
 * `skill:delegate` in any state still pre-loads the catalogue (no
 * harm) but the LLM never sees the tool; the inverse — a state
 * enabling `skill:delegate` while the workflow declares no delegates
 * — silently no-ops rather than exposing an empty tool the LLM would
 * thrash against.
 */
export function createDelegateTools(
  context: DelegateContext | null,
  abilities: string[],
): Tool[] {
  if (!context) return [];
  if (!abilities.includes(DELEGATE_ABILITY)) return [];
  if (context.catalogue.length === 0) return [];

  const allowedIds = context.catalogue.map((c) => c.id);

  const tool: Tool = {
    name: 'delegate',
    description: renderDelegateDescription(context.catalogue),
    parameters: [
      {
        name: 'workflow',
        type: 'string',
        description: `Id of the delegate to run. Must be one of: ${allowedIds.join(', ')}.`,
        required: true,
        enum: allowedIds,
      },
      {
        name: 'inputs',
        type: 'object',
        description:
          'Input parameter map keyed by the delegate\'s declared `inputParameters` names. Pass `{}` for delegates that declare no inputs.',
        required: false,
      },
    ],
    executor: async (args: Record<string, unknown>): Promise<string> => {
      const workflow = String(args.workflow ?? '').trim();
      if (!workflow) {
        return JSON.stringify({ ok: false, error: 'workflow is required' });
      }
      if (!allowedIds.includes(workflow)) {
        return JSON.stringify({
          ok: false,
          error: `workflow '${workflow}' is not in this workflow's delegate catalogue. Allowed: ${allowedIds.join(', ') || '(none)'}.`,
        });
      }
      // Models often send the object as a JSON string; read it rather than
      // run the delegate with no inputs at all.
      let inputsRaw = args.inputs;
      if (typeof inputsRaw === 'string' && inputsRaw.trim()) {
        try {
          inputsRaw = JSON.parse(inputsRaw);
        } catch {
          return JSON.stringify({ ok: false, error: '`inputs` must be an object (or a JSON object string).' });
        }
      }
      if (inputsRaw !== undefined && inputsRaw !== null && inputsRaw !== '' && (typeof inputsRaw !== 'object' || Array.isArray(inputsRaw))) {
        return JSON.stringify({ ok: false, error: '`inputs` must be an object keyed by the delegate\'s input parameter names.' });
      }
      const inputs: Record<string, unknown> = (inputsRaw as Record<string, unknown> | undefined | null) || {};
      try {
        const result = await context.spawn(workflow, inputs);
        return JSON.stringify(result);
      } catch (err) {
        const msg = err instanceof Error ? err.message : String(err);
        return JSON.stringify({ ok: false, error: msg });
      }
    },
  };

  return [tool];
}
