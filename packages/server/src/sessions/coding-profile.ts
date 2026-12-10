import path from 'node:path';

import type { LLMExecutor, Tool, ToolExecutionResult } from '@syndatis-agent/core/classes/LLMExecutor';
import OpenAILLMExecutor from '@syndatis-agent/core/classes/OpenAILLMExecutor';
import { getExplicitWorkingDirectory } from '@syndatis-agent/core/lib/working-directory';

const CODING_TOOLS = new Set([
  'fs_read', 'fs_write', 'fs_edit', 'fs_search', 'fs_glob', 'shell_exec',
  'hardware_queue',
]);

export const PARALLEL_READ_GUIDANCE =
  'Issue independent file reads, searches, or symbol lookups together in one response, up to four tool calls. ' +
  'Use small groups of relevant reads. Wait for their results before choosing edits. ' +
  'Keep edits and commands in dependency order; a command may change files.';

export const CODING_GUIDANCE = PARALLEL_READ_GUIDANCE + '\n' +
  'Use the task\'s file overview to read relevant small files directly; avoid a repository-wide symbol survey. ' +
  'Before changing shared behavior, read the owning method, its immediate callers and the public entry points that reach it, ' +
  'including other methods that apply the same rule or update the same state, and fix every path the request covers; ' +
  'preserve valid behavior outside the requested fix. When you change a condition, check all of it against the stated contract, ' +
  'not only the failing example. Make a focused edit, then check it with empty, zero, one and several inputs and at each boundary, ' +
  'including input that is fully consumed, and confirm that stored state such as counters, totals and statuses matches what ' +
  'every entry point reports. Finish when the change is complete. ' +
  'Use the project or task\'s existing check commands for the language you changed: Python checks for Python, ' +
  'TypeScript checks for TypeScript. Check tool availability before inventing another command. ' +
  'Do not repeat unchanged reads or checks unless new evidence requires them. ' +
  'Use tools_discover to find and enable other configured tools, including structured code navigation for large files, ' +
  'rules, TODOs, reports, workflows and MCP attachment. ' +
  'Acquire hardware_queue before any GPU or NPU run and release it after the run.';

/** Enables the supported wire flag without overriding a connection's explicit choice. */
export function enableParallelToolCalls(executor: LLMExecutor): void {
  if (!(executor instanceof OpenAILLMExecutor)) return;
  const params = executor.getParams() ?? {};
  executor.setParams({ ...params, parallel_tool_calls: params.parallel_tool_calls ?? true });
}

/** Keeps file coordinates while removing the JSON envelope from model input. */
export function compactFileRead(tool: Tool, directory?: string): Tool {
  return {
    ...tool,
    executor: async (args): Promise<string | ToolExecutionResult> => {
      const raw = await tool.executor(args);
      if (typeof raw !== 'string') return raw;
      let result: Record<string, unknown>;
      try { result = JSON.parse(raw); } catch { return raw; }
      if (!result || result.ok !== true || typeof result.content !== 'string' ||
          !['full', 'line_range'].includes(String(result.mode)) ||
          (result.encoding !== undefined && !['utf-8', 'utf8'].includes(String(result.encoding)))) return raw;
      const { content, ...metadata } = result;
      const first = typeof result.start_line === 'number' ? result.start_line : 1;
      const lines = content === '' ? [] : content.split(/\r?\n/);
      if (content.endsWith('\n')) lines.pop();
      const file = typeof result.path === 'string' ? result.path : String(args.path);
      // Where the chat works now: fs_cwd may have moved it since the profile was applied.
      const base = getExplicitWorkingDirectory() ?? directory;
      const label = base ? path.relative(base, file) || path.basename(file) : file;
      const next = result.next_start_line ? `; next_start_line=${result.next_start_line}` : '';
      const range = lines.length ? `${first}-${first + lines.length - 1}` : 'empty';
      return {
        content: `${label}:${range}${next}\n` +
          (lines.length ? lines.map((line, i) => `${first + i}|${line}`).join('\n') : '(empty selection)'),
        metadata,
      };
    },
  };
}

/** Starts with coding tools; discovery exposes the other configured tools on demand. */
export function applyCodingToolProfile(
  executor: LLMExecutor,
  directory?: string,
  wrap: (tool: Tool) => Tool = (tool) => tool,
): void {
  const catalog = new Map(executor.listTools().map((tool) => [tool.name, tool]));
  const hidden = new Map<string, Tool>();
  executor.clearTools();
  for (const tool of catalog.values()) {
    if (!CODING_TOOLS.has(tool.name)) { hidden.set(tool.name, tool); continue; }
    executor.addTool(tool.name === 'fs_read' ? compactFileRead(tool, directory) : tool);
  }
  executor.addTool(wrap({
    name: 'tools_discover',
    description: 'Find other configured tools, or enable tools by their exact names. Discovery does not run them.',
    parameters: [
      { name: 'query', type: 'string', required: false, description: 'Words to match in tool names or descriptions. Omit to list all.' },
      { name: 'names', type: 'array', items: { type: 'string' }, maxItems: 8, required: false, description: 'Exact tool names to enable, at most eight.' },
    ],
    executor: async ({ query, names }) => {
      if (names !== undefined && (!Array.isArray(names) || names.length > 8 ||
          names.some((name) => typeof name !== 'string' || !catalog.has(name)))) {
        return JSON.stringify({ ok: false, error: 'names must contain at most eight configured tool names.' });
      }
      if (query !== undefined && typeof query !== 'string') return JSON.stringify({ ok: false, error: 'query must be a string.' });
      for (const name of (names ?? []) as string[]) {
        if (!hidden.has(name)) continue;
        executor.addTool(hidden.get(name)!);
        hidden.delete(name);
      }
      const words = typeof query === 'string' ? query.toLowerCase().split(/\s+/).filter(Boolean) : [];
      return JSON.stringify({ ok: true, tools: [...catalog.values()]
        .filter((tool) => words.every((word) => `${tool.name} ${tool.description ?? ''}`.toLowerCase().includes(word)))
        .map((tool) => ({ name: tool.name, enabled: !hidden.has(tool.name), description: tool.description?.split('\n')[0].slice(0, 180) })) });
    },
    cleanup: async () => { for (const tool of hidden.values()) await tool.cleanup?.(); },
  }));
}
