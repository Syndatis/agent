import type { Tool } from '../classes/LLMExecutor.js';
import { runWithCallDescription } from '../lib/call-description.js';

/**
 * Wrap a tool so the model must supply a `wfDescription` — one sentence
 * saying what THIS call is for — alongside the tool's real arguments.
 *
 * The description is delivered to instrumentation with the call (the
 * executor emits ToolCallRequested with the original arguments), which is how
 * a transcript row comes to read "Read mmvq.cu to inspect the rows-per-block
 * constant" instead of `fs_read`. It is stripped before the underlying handler
 * runs, so the tool itself never sees it.
 *
 * Lives here, not on StateMachineAgent, because the same treatment applies to
 * every executor that registers tools: a chat's plugin tools, a persona
 * subagent's inherited tools, and a workflow state's tools should all narrate
 * the same way. Idempotent — wrapping an already-wrapped tool returns it
 * unchanged, so a tool that passes through two registration paths does not
 * end up demanding the parameter twice.
 */
export function wrapToolForDescriptive(tool: Tool): Tool {
  if ((tool as unknown as { __descriptiveWrapped?: boolean }).__descriptiveWrapped) {
    return tool;
  }
  const descParam = {
    name: 'wfDescription',
    type: 'string',
    description:
      'REQUIRED. One short sentence in natural language describing what you are accomplishing with this specific tool call (e.g. "Read mmvq.cu to inspect the rows-per-block constant"). Shown to the user in place of the raw tool name.',
    required: true,
  };
  // Spread first so every other field the tool carries — `cleanup`,
  // `endsTurn`, anything added later — survives the wrap. Listing fields by
  // name here silently dropped `endsTurn` from transition tools once.
  const wrapped: Tool = {
    ...tool,
    parameters: [descParam, ...tool.parameters],
    executor: async (args: Record<string, unknown>) => {
      const rest: Record<string, unknown> = {};
      for (const [k, v] of Object.entries(args ?? {})) {
        if (k === 'wfDescription') continue;
        rest[k] = v;
      }
      // Stripped from the arguments, but published: a delegation this call
      // starts takes it as its box's title (`getCallDescription`).
      const description = typeof args?.wfDescription === 'string' && args.wfDescription.trim()
        ? args.wfDescription.trim()
        : undefined;
      return runWithCallDescription(description, () => tool.executor(rest));
    },
  };
  (wrapped as unknown as { __descriptiveWrapped: boolean }).__descriptiveWrapped = true;
  return wrapped;
}
