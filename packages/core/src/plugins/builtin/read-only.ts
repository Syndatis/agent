import type { Tool } from '../../classes/LLMExecutor.js';

/**
 * Tools a read-only run (every `run_subagents` assignment) keeps although
 * they are not marked `readOnly`. They change only the shared knowledge base,
 * the activity log or the caller's TODO list, read the web, where overlapping
 * calls could trip a provider's rate limit, or materialize a skill's files in
 * the run's own directory (`skill_use`). None of them touches the working tree,
 * a file served to the user, a guideline or skill definition that rides later
 * prompts, a process or another agent.
 */
export const READ_ONLY_RUN_KEEPS: ReadonlySet<string> = new Set([
  'kb_add', 'kb_update', 'kb_retire', 'kb_resolve', 'kb_merge', 'kb_flag_conflict',
  'skill_use', 'activity_log',
  'todo_list', 'todo_add', 'todo_update',
  'web_search', 'fetch_content',
]);

/** Whether a read-only run may keep `tool`: it changes nothing (`readOnly`), or it is one {@link READ_ONLY_RUN_KEEPS} names. */
export function allowedInReadOnlyRun(tool: Pick<Tool, 'name' | 'readOnly'>): boolean {
  return tool.readOnly === true || READ_ONLY_RUN_KEEPS.has(tool.name);
}

/** The tools of `tools` a read-only run keeps. */
export function readOnlyRunTools<T extends Pick<Tool, 'name' | 'readOnly'>>(tools: readonly T[]): T[] {
  return tools.filter(allowedInReadOnlyRun);
}
