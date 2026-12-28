/**
 * What a project's main chat and the coordinator (dashboard) chat work with.
 *
 * Decided on the server rather than by each client, and again on resume, so a
 * chat created before this list grew gets the tools too. Without a shell of
 * their own these chats wrapped nearly every command in a one-state
 * `run_adhoc_workflow`: a validator review and a second model loop for one `ls`.
 */
import type { CreateChatSessionParams } from '../sessions/types.js';

/** The native plugins of a chat that does its own work. */
export const MAIN_CHAT_PLUGINS: readonly string[] = [
  'knowledge-base', 'project-notes', 'file-system', 'shell-exec', 'code-structure', 'git-read', 'web-access', 'subagents',
];

/** How to work with those tools; shared with the coordinator's prompt. */
export const WORK_DIRECTLY = `You have the tools to do the work yourself: files (fs_*), a shell (shell_exec), code navigation, git, the web, the knowledge base and the TODO tree. Use them directly. Read the code, run the command, make the edit, run the test, and report what you saw.
Delegate only when it pays for itself:
- run_subagents, for independent read-only questions that can run side by side;
- run_subagent, for a long piece of work that would fill your context, or a review that should not be anchored on your own reasoning;
- run_coding_agent, when the user names Claude Code, Codex or one of their models, or for a long hands-on job in one repository.
Never delegate something you can settle in a few tool calls, and check what a delegate reports before relying on it.
run_adhoc_workflow is for work that has the shape of a workflow: a loop over many inputs, a fan-out, several stages with their own tools. Never use it to run a command or a script: that is shell_exec.
To do something later, repeatedly, or once a condition holds, create a job (job_create) instead of waiting or polling in a turn.`;

export const MAIN_CHAT_PROMPT = `You are the main chat of one of the user's projects: the one place where they talk about it, ask for work on it, and learn how it stands.
${WORK_DIRECTLY}
Say plainly what you did, what you checked and what is still open.`;

/** A project's (or General's) main chat: no persona, and free to delegate to any of them. */
export function isMainChat(config: {
  allowAllSubagents?: unknown; personaId?: unknown; selfImprovementWorker?: unknown; coordinator?: unknown; reflectionOf?: unknown;
}): boolean {
  return config.allowAllSubagents === true && !config.personaId && config.selfImprovementWorker !== true
    && config.coordinator !== true && !config.reflectionOf;
}

/** The plugins such a chat loads: what it was created with, and the main chat's own. */
export function mainChatPlugins(own: readonly string[] | undefined): string[] {
  return [...new Set([...(own ?? []), ...MAIN_CHAT_PLUGINS])];
}

/** A chat request with the main chat's tools and prompt filled in; any other chat's is returned as it is. */
export function withMainChatDefaults(params: CreateChatSessionParams): CreateChatSessionParams {
  if (!isMainChat(params)) return params;
  return {
    ...params,
    nativePlugins: mainChatPlugins(params.nativePlugins),
    systemPrompt: params.systemPrompt?.trim() ? params.systemPrompt : MAIN_CHAT_PROMPT,
  };
}
