/**
 * Harness Provider Executor
 *
 * Bridges the workflow Provider system to harness tools. A workflow node
 * can declare e.g.
 *
 *   { type: 'harness', tool: 'build', args: { directory: '${projectFolder}' } }
 *
 * and this executor resolves the tool by name, substitutes ${paramName}
 * placeholders in the args object (recursively across strings, arrays
 * and nested objects), invokes the tool's executor, and wraps the
 * stringified result back into a ProviderResult.
 *
 * Important: harness tools are workflow-side service nodes, not LLM
 * tools — they must NOT be added to an LLMExecutor's tool list. Use
 * this provider variant from a Foreach.collectionProvider,
 * Decision.decisionProvider, or wrap inside ValidatorConfig.
 *
 * Each call is reviewed by the permission gate of the session that runs
 * the workflow (core's `authorizeToolCall`), as a native tool call would
 * be, and runs in the provider context's working directory.
 *
 * Substitution does not quote: a `${param}` inside `command` (run_and_report,
 * build, lint) becomes shell syntax. Pass values that may hold untrusted
 * text in `args` (or lint's `target`), which reach the command as separate
 * literal arguments.
 */

import { substituteExpressions } from '@syndatis-agent/core/agents/workflow-expressions';
import { substituteMemoryRefs } from '@syndatis-agent/core/agents/workflow-memory';
import type { Tool } from '@syndatis-agent/core/classes/LLMExecutor';
import { runWithToolAbortSignal } from '@syndatis-agent/core/lib/tool-abort';
import { authorizeToolCall } from '@syndatis-agent/core/lib/tool-permissions';
import { runWithWorkingDirectory } from '@syndatis-agent/core/lib/working-directory';
import {
  BaseProviderExecutor,
  ProviderExecutorFactory,
  successResult,
  failureResult,
} from '@syndatis-agent/core/providers/ProviderExecutor';
import { setHarnessCatalogueSource } from '@syndatis-agent/core/services/WorkflowEditorPrompt';
import type {
  HarnessProvider,
  ProviderContext,
  ProviderResult,
} from '@syndatis-agent/core/types/provider';

import { getAllTools } from '../tools/index.js';

let toolIndex: Map<string, Tool> | null = null;

function getToolIndex(): Map<string, Tool> {
  if (!toolIndex) {
    toolIndex = new Map();
    for (const tool of getAllTools()) {
      toolIndex.set(tool.name, tool);
    }
  }
  return toolIndex;
}

/**
 * Recursively substitute `${...}` and `$memory("key")` in any string value
 * inside an args object. A placeholder may be an expression
 * (`${current_month.file}`), evaluated in the workflow's expression sandbox
 * as a prompt's are. Non-string leaves are passed through untouched. Memory
 * substitution is skipped when no memory is supplied (e.g. CLI test paths
 * without a live agent).
 */
async function substituteArgs(value: unknown, context: ProviderContext): Promise<unknown> {
  if (typeof value === 'string') {
    const withParams = await substituteExpressions(value, context.params, { trusted: context.allowTrusted, memory: context.memory });
    return context.memory ? substituteMemoryRefs(withParams, context.memory) : withParams;
  }
  if (Array.isArray(value)) {
    return Promise.all(value.map((v) => substituteArgs(v, context)));
  }
  if (value && typeof value === 'object') {
    const out: Record<string, unknown> = {};
    for (const [k, v] of Object.entries(value as Record<string, unknown>)) {
      out[k] = await substituteArgs(v, context);
    }
    return out;
  }
  return value;
}

/**
 * Try to interpret a tool's string output as JSON; fall back to the
 * raw string when parsing fails or the caller asked for `text`.
 */
function parseToolOutput(raw: string, parser: 'json' | 'text' | undefined): unknown {
  if (parser === 'text') return raw;
  const trimmed = raw.trim();
  if (!trimmed) return raw;
  if (parser === 'json' || trimmed.startsWith('{') || trimmed.startsWith('[')) {
    try {
      return JSON.parse(trimmed);
    } catch {
      // Fall through to raw text when JSON parsing fails — the LLM
      // editor and downstream conditions can still inspect the string.
    }
  }
  return raw;
}

export class HarnessProviderExecutor extends BaseProviderExecutor<HarnessProvider> {
  async execute(provider: HarnessProvider, context: ProviderContext): Promise<ProviderResult> {
    const tool = getToolIndex().get(provider.tool);
    if (!tool) {
      return failureResult(
        `Harness tool '${provider.tool}' not found. Available: ${Array.from(getToolIndex().keys()).join(', ')}`,
      );
    }

    const args = ((await substituteArgs(provider.args ?? {}, context)) ?? {}) as Record<string, unknown>;

    try {
      const permission = await authorizeToolCall({ name: tool.name, arguments: args }, tool, context.abortSignal);
      if (!permission.allowed) {
        return failureResult(`[permissions] ${permission.reason ?? `Harness tool '${provider.tool}' was denied by permissions.`}`);
      }
      const run = () => runWithWorkingDirectory(context.workingDirectory, () => tool.executor(args));
      const raw = await (context.abortSignal ? runWithToolAbortSignal(context.abortSignal, run) : run());
      const data = parseToolOutput(typeof raw === 'string' ? raw : JSON.stringify(raw), provider.outputParser);
      return successResult(data);
    } catch (err) {
      const message = err instanceof Error ? err.message : String(err);
      return failureResult(`Harness tool '${provider.tool}' threw: ${message}`);
    }
  }
}

let registered = false;
let registeredExecutor: HarnessProviderExecutor | null = null;

/**
 * Register the harness provider with core's ProviderExecutorFactory.
 * Idempotent — safe to call from multiple boot paths (CLI, server,
 * tests).
 */
export function registerHarnessProvider(): HarnessProviderExecutor {
  if (registered && registeredExecutor) return registeredExecutor;
  registeredExecutor = new HarnessProviderExecutor();
  ProviderExecutorFactory.register('harness', registeredExecutor);
  // So core's workflow docs (run_adhoc_workflow's showWorkflowDocs) can list
  // the nodes a `harness` provider may name, without importing this package.
  setHarnessCatalogueSource(getHarnessCatalogue);
  registered = true;
  return registeredExecutor;
}

/**
 * Catalogue entry suitable for embedding in the workflow editor's
 * system prompt — gives the LLM editor enough information to suggest a
 * harness tool by name and wire it into a workflow as a Provider.
 */
export interface HarnessCatalogueEntry {
  name: string;
  description?: string;
  parameters: Array<{ name: string; type: string; description?: string; required: boolean }>;
}

/**
 * Snapshot of the live harness catalogue. Cheap to call (it just
 * inspects the in-memory Tool definitions) so callers can refresh it
 * each turn rather than caching a stale list.
 */
export function getHarnessCatalogue(): HarnessCatalogueEntry[] {
  return getAllTools().map((tool) => ({
    name: tool.name,
    description: tool.description,
    parameters: tool.parameters.map((p) => ({
      name: p.name,
      type: p.type,
      description: p.description,
      required: p.required,
    })),
  }));
}
