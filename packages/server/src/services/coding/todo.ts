import type { HookCallback, Options } from '@anthropic-ai/claude-agent-sdk';

import { KNOWLEDGE_MCP_NAME } from '../KnowledgeMcpBridge.js';

/**
 * Claude Code's own list and plan tools. A run that has the TODO loses them,
 * so there is one plan. Not `TaskStop` (it stops background work) and not
 * `Task`/`Agent` (subagents).
 */
export const CLAUDE_PLANNER_TOOLS: readonly string[] = [
  'TodoWrite', 'TaskCreate', 'TaskGet', 'TaskList', 'TaskUpdate', 'EnterPlanMode', 'ExitPlanMode',
];

const PLANNER_DENIAL = `This run keeps its plan in the TODO. Use the todo_list, todo_add and todo_update tools of the ${KNOWLEDGE_MCP_NAME} server instead.`;

/**
 * `disallowedTools` takes the tools out of the main agent's context. Whether
 * that reaches a subagent Claude Code starts is not established, so the same
 * names are denied here as well, for any caller.
 */
export const claudePlannerGuard: HookCallback = async (hookInput) => {
  const name = (hookInput as { tool_name?: string }).tool_name;
  if (name && CLAUDE_PLANNER_TOOLS.includes(name)) {
    return { hookSpecificOutput: { hookEventName: 'PreToolUse', permissionDecision: 'deny', permissionDecisionReason: PLANNER_DENIAL } };
  }
  return { continue: true };
};

/** `options` without Claude Code's own planners, when the run has the TODO. */
export function withClaudeTodo(options: Options, enabled: boolean): Options {
  if (!enabled) return options;
  return {
    ...options,
    disallowedTools: [...new Set([...(options.disallowedTools ?? []), ...CLAUDE_PLANNER_TOOLS])],
    hooks: { ...options.hooks, PreToolUse: [...(options.hooks?.PreToolUse ?? []), { hooks: [claudePlannerGuard] }] },
  };
}

/** The Codex config override that removes its `update_plan` tool (codex-cli 0.169). */
export const CODEX_PLAN_OFF = 'tools.update_plan.enabled=false';

/** Said to Codex with the protocol, in its developer instructions. */
export const CODEX_TODO_LINE = `The todo_* tools of the ${KNOWLEDGE_MCP_NAME} server replace update_plan: do not keep a plan of your own.`;

interface CodexPlanItem { text: string; completed: boolean }

/**
 * Watches a Codex stream for its own plan. `codex exec --json` reports a plan
 * update as an item of type `todo_list` (`item.started`, then `item.updated`
 * and `item.completed`, each carrying the whole plan). The plan tool is
 * switched off for a run that has the TODO; this is the net under a binary
 * or model that keeps it anyway. Such a plan is not copied anywhere: it is
 * shown once, as it stood last, and the run is reported as not superseded.
 */
export class CodexPlanWatch {
  private items?: CodexPlanItem[];

  /** True when `item` is a plan update, which is not a step to relay. */
  observe(item: unknown): boolean {
    const value = item as { type?: unknown; items?: unknown } | null;
    if (value?.type !== 'todo_list') return false;
    this.items = (Array.isArray(value.items) ? value.items : []).map((entry) => {
      const step = entry as { text?: unknown; completed?: unknown } | null;
      return { text: String(step?.text ?? '').replace(/\s+/g, ' ').trim(), completed: step?.completed === true };
    });
    return true;
  }

  get seen(): boolean {
    return this.items !== undefined;
  }

  /** The notice for the transcript, or undefined when Codex kept no plan. */
  notice(): string | undefined {
    if (!this.items) return undefined;
    const shown = this.items.slice(0, 30).map((step) => `${step.completed ? '[x]' : '[ ]'} ${step.text.length > 200 ? `${step.text.slice(0, 199)}…` : step.text}`);
    const more = this.items.length > shown.length ? [`… and ${this.items.length - shown.length} more`] : [];
    return ['Codex kept a plan of its own (update_plan) in this run, so the TODO did not supersede it. '
      + 'Its last state, which is not in the TODO:', ...shown, ...more].join('\n');
  }
}
