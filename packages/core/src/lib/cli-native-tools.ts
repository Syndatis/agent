/** Our tool names that duplicate what Claude Code and Codex provide themselves; neither CLI is handed them. */
export const CLI_DUPLICATED_SYNDATIS_TOOLS = new Set([
  // file-system and git-read plugins: the CLIs read, write, edit, grep, glob and inspect git themselves.
  'fs_read', 'fs_write', 'fs_edit', 'fs_search', 'fs_grep', 'fs_glob',
  'git_status', 'git_diff', 'git_log',
  // shell-exec plugin: Bash / exec_command already run commands.
  'shell_exec',
  // Harness file search and command/HTTP runners are covered by glob, grep and shell.
  'find_files', 'run_and_report', 'curl',
  // web-access plugin: both CLIs supply web search.
  'web_search',
  // Retired task-list plugin: local planning is displaced by the shared TODO tools.
  'task_list', 'task_add', 'task_set_status', 'task_note', 'task_move',
]);

export function withoutCliDuplicates<T extends { name: string }>(tools: T[]): T[] {
  return tools.filter((tool) => !CLI_DUPLICATED_SYNDATIS_TOOLS.has(tool.name));
}
