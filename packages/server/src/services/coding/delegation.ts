import path from 'node:path';

import { ASSIGNMENT_CHECKLIST, guidelineNotice, withGuidelines } from '@syndatis-agent/core/agents/delegation-guidelines';
import type { Tool } from '@syndatis-agent/core/classes/LLMExecutor';
import { getSessionContext } from '@syndatis-agent/core/lib/session-context';
import type { SubagentHost, SubagentNotice } from '@syndatis-agent/core/lib/subagent-host';
import { getToolAbortSignal } from '@syndatis-agent/core/lib/tool-abort';
import { codingReport, guidelinesAdded, readOnlyAccessNote } from '@syndatis-agent/core/plugins/builtin/subagents/index';
import { toolFailure, toolSuccess } from '@syndatis-agent/core/plugins/builtin/tool-response';
import type { CodingProvider, ExecutorModelCatalog } from '@syndatis-agent/session-view';

import { defaultConnectionModel } from './model.js';

type Provider = CodingProvider;
type Access = 'read-only' | 'workspace-write';

interface CodingAgentStart {
  provider: Provider;
  instruction: string;
  access: Access;
  title?: string;
  directory?: string;
  model?: string;
  effort?: string;
  todo?: string;
  guidelinesNote?: SubagentNotice;
  /** Shown in the agent's box once it has started. */
  notes?: string[];
}

type CodingAgentState =
  | { state: 'running'; provider: Provider; access?: Access; elapsedMs?: number; lastMessage?: string }
  | { state: 'finished'; provider: Provider; access?: Access; status: string;
    result: { ok: boolean; report?: string; error?: string; sessionId?: string; model?: string; effort?: string } }
  | { state: 'unknown' };

/** What the server offers the coding_agent_* tools; registered by the session manager. */
export interface CodingDelegator {
  start(parentId: string, req: CodingAgentStart): Promise<{ ok: true; sessionId: string; model?: string; effort?: string } | { ok: false; error: string; sessionId?: string }>;
  wait(parentId: string, childId: string, ms: number, signal?: AbortSignal): Promise<CodingAgentState>;
  stop(parentId: string, childId: string): Promise<{ ok: boolean; status?: string; error?: string }>;
  models(provider: Provider): Promise<ExecutorModelCatalog>;
}

let delegator: CodingDelegator | undefined;

export function setCodingDelegator(value: CodingDelegator | undefined): void {
  delegator = value;
}

/**
 * How long one coding_agent_wait may block. Both CLIs are told to give the
 * knowledge server's calls a minute more than this (CODING_AGENT_CALL_TIMEOUT_MS):
 * Claude Code bounds an MCP call by the server's `timeout` (unbounded
 * without one), Codex by `tool_timeout_sec`.
 */
export const CODING_AGENT_WAIT_MAX_SECONDS = 600;
export const CODING_AGENT_CALL_TIMEOUT_MS = (CODING_AGENT_WAIT_MAX_SECONDS + 60) * 1000;

const CODING_AGENT_START_TOOL_NAME = 'coding_agent_start';
const CODING_AGENT_WAIT_TOOL_NAME = 'coding_agent_wait';
const CODING_AGENT_STOP_TOOL_NAME = 'coding_agent_stop';

/** The lines of the run's instructions that point at the tools. */
export function codingAgentInstructions(provider: string, readOnly: boolean): string {
  return `To have Codex, Claude Code, Antigravity or Mistral Agents do a piece of work as a separate session, start it with ${CODING_AGENT_START_TOOL_NAME} `
    + `and collect its report with ${CODING_AGENT_WAIT_TOOL_NAME}, calling it again while it answers "running" `
    + `(each call waits up to ${CODING_AGENT_WAIT_MAX_SECONDS / 60} minutes). It runs as a session of its own under this one `
    + `and stops if this one is stopped. Wait for what you started before you finish, unless you were told otherwise.`
    + (provider === 'claude-code' ? ' For a helper inside this run, your own Agent tool is simpler.' : '')
    + (readOnly ? ' This run is read-only, so whatever it starts is read-only too.' : '');
}

/** The default one first: what list_coding_models without a provider names in this order. */
const PROVIDERS: readonly Provider[] = ['codex', 'claude-code', 'antigravity', 'mistral-agents'];
const BAD_PROVIDER = "`provider` must be 'claude-code', 'codex', 'antigravity' or 'mistral-agents'.";

function caller(): string | undefined {
  return getSessionContext()?.sessionId;
}

function unavailable(): string {
  return toolFailure('Starting coding agents is not available here.');
}

function text(value: unknown): string | undefined {
  return typeof value === 'string' && value.trim() ? value.trim() : undefined;
}

function seconds(value: unknown): number {
  const asked = typeof value === 'number' ? value : Number(value);
  if (!Number.isFinite(asked) || value === undefined || value === null || value === '') return CODING_AGENT_WAIT_MAX_SECONDS;
  return Math.min(CODING_AGENT_WAIT_MAX_SECONDS, Math.max(1, Math.round(asked)));
}

/** A read-only run of an agent that cannot run commands then: the caller is told with its report, as run_coding_agent does. */
function accessNote(provider: Provider, access: Access | undefined): Record<string, unknown> {
  return readOnlyAccessNote(provider, access);
}

/**
 * The tools a Claude Code, Codex, Antigravity or Mistral Agents session uses
 * to start another coding agent, any of the four, as a delegate of its own: run_coding_agent's
 * counterpart for sessions that are not native chats. Served by the
 * knowledge bridge, which names the caller (the session context).
 */
export function createCodingAgentTools(options: { readOnly?: boolean } = {}): Tool[] {
  const start: Tool = {
    name: CODING_AGENT_START_TOOL_NAME,
    description:
      'Start Claude Code, Codex, Antigravity or Mistral Agents on a self-contained assignment, as a session of its own under this one, and '
      + `return its session_id at once. Collect the report with ${CODING_AGENT_WAIT_TOOL_NAME}. The agent cannot `
      + 'ask you anything: say what to do, where, how to check it and what to report. It gets the guidelines '
      + 'and knowledge-base entries that fit the assignment, and an element in your TODO.',
    parameters: [
      { name: 'provider', type: 'string', enum: [...PROVIDERS], description: "'codex' or 'claude-code'; 'antigravity' or 'mistral-agents' only when the user asked for that agent by name (they spend the user's own Google allowance or Mistral Vibe sign-in; Antigravity takes one assignment at a time, so a second start is refused while one runs).", required: true },
      { name: 'instruction', type: 'string', description: `The whole assignment. ${ASSIGNMENT_CHECKLIST}`, required: true },
      {
        name: 'access', type: 'string', enum: ['read-only', 'workspace-write'], required: false,
        description: "'read-only' (default) or 'workspace-write'. Read-only Claude Code has no shell (Read, Glob and "
          + "Grep only), read-only Antigravity and Mistral Agents have edits and commands refused, and read-only "
          + "Codex runs commands in its sandbox: an assignment that must run a command needs 'workspace-write', with \"do not change files\" "
          + 'in the instruction if that applies.',
      },
      { name: 'title', type: 'string', description: 'Short label for the session, for the transcript.', required: false },
      { name: 'directory', type: 'string', description: 'Absolute path to run in, when not this session\'s directory (a worktree, another repository).', required: false },
      {
        name: 'model', type: 'string', required: false,
        description: "A model id or short name from list_coding_models; the CLI's default when omitted. Pass an "
          + "expensive model such as 'astra' only when the user asked for it by name.",
      },
      { name: 'effort', type: 'string', description: "Reasoning effort from list_coding_models. Omitted: high on Codex, the model's own default on Claude Code.", required: false },
      { name: 'todo', type: 'string', description: 'The TODO element it carries out, by exact title or id; one is added when omitted.', required: false },
    ],
    executor: async (args) => {
      try {
        const parent = caller();
        if (!delegator || !parent) return unavailable();
        const raw = text(args.provider);
        if (!raw || !(PROVIDERS as readonly string[]).includes(raw)) return toolFailure(BAD_PROVIDER);
        const provider = raw as Provider;
        const instruction = text(args.instruction);
        if (!instruction) return toolFailure('`instruction` is required: the agent cannot ask you what you meant.');
        const access = text(args.access) ?? 'read-only';
        if (access !== 'read-only' && access !== 'workspace-write') return toolFailure("`access` must be 'read-only' or 'workspace-write'.");
        if (options.readOnly && access === 'workspace-write') {
          return toolFailure('This run is read-only, so what it starts is read-only too: use access "read-only".');
        }
        const directory = text(args.directory);
        if (directory && !path.isAbsolute(directory)) return toolFailure('`directory` must be an absolute path.');
        const askModel = await defaultConnectionModel().catch(() => undefined);
        const host: SubagentHost = { emit: () => {}, ...(askModel ? { askModel } : {}) };
        const guided = await withGuidelines(instruction, host, undefined, { provider });
        const started = await delegator.start(parent, {
          provider, instruction: guided.instruction, access,
          ...(text(args.title) ? { title: text(args.title) } : {}),
          ...(directory ? { directory } : {}),
          ...(text(args.model) ? { model: text(args.model) } : {}),
          ...(text(args.effort) ? { effort: text(args.effort) } : {}),
          ...(text(args.todo) ? { todo: text(args.todo) } : {}),
          guidelinesNote: guidelineNotice(guided),
        });
        if (!started.ok) return toolFailure(started.error, started.sessionId ? { sessionId: started.sessionId } : {});
        return toolSuccess({
          sessionId: started.sessionId, provider, access, status: 'running',
          ...(started.model ? { model: started.model } : {}), ...(started.effort ? { effort: started.effort } : {}),
          ...guidelinesAdded(guided),
          next: `Call ${CODING_AGENT_WAIT_TOOL_NAME} with session_id "${started.sessionId}" for its report.`,
        });
      } catch (err) {
        return toolFailure(`Could not start the coding agent: ${err instanceof Error ? err.message : String(err)}`);
      }
    },
  };

  const wait: Tool = {
    name: CODING_AGENT_WAIT_TOOL_NAME,
    description:
      `Wait for a coding agent you started with ${CODING_AGENT_START_TOOL_NAME}, up to \`seconds\` (at most `
      + `${CODING_AGENT_WAIT_MAX_SECONDS}, the default). Returns its report once it has ended, or status "running" `
      + 'with what it said last: then call again. If a call fails with a timeout, call again with fewer seconds.',
    parameters: [
      { name: 'session_id', type: 'string', description: `The id ${CODING_AGENT_START_TOOL_NAME} returned.`, required: true },
      { name: 'seconds', type: 'number', description: `How long to wait at most (1–${CODING_AGENT_WAIT_MAX_SECONDS}).`, required: false },
    ],
    executor: async (args) => {
      try {
        const parent = caller();
        if (!delegator || !parent) return unavailable();
        const id = text(args.session_id);
        if (!id) return toolFailure('`session_id` is required.');
        const state = await delegator.wait(parent, id, seconds(args.seconds) * 1000, getToolAbortSignal());
        if (state.state === 'unknown') return toolFailure('No coding agent you started has that id.');
        if (state.state === 'running') {
          const last = state.lastMessage ? state.lastMessage.slice(-600) : undefined;
          return toolSuccess({
            sessionId: id, provider: state.provider, status: 'running',
            ...(state.elapsedMs !== undefined ? { elapsedSeconds: Math.round(state.elapsedMs / 1000) } : {}),
            ...(last ? { lastMessage: last } : {}),
            next: `Still running: call ${CODING_AGENT_WAIT_TOOL_NAME} again, or ${CODING_AGENT_STOP_TOOL_NAME} to stop it.`,
          });
        }
        const { result } = state;
        const report = result.report ? codingReport(result.report, state.provider) : {};
        const extra = {
          sessionId: id, provider: state.provider, status: state.status,
          ...(result.model ? { model: result.model } : {}), ...(result.effort ? { effort: result.effort } : {}),
          ...accessNote(state.provider, state.access), ...report,
        };
        return result.ok ? toolSuccess(extra) : toolFailure(result.error ?? 'The coding agent did not finish successfully.', extra);
      } catch (err) {
        return toolFailure(`Could not wait for the coding agent: ${err instanceof Error ? err.message : String(err)}`);
      }
    },
  };

  const stop: Tool = {
    name: CODING_AGENT_STOP_TOOL_NAME,
    description: `Stop a coding agent you started with ${CODING_AGENT_START_TOOL_NAME}. Its session stays, with what it did so far.`,
    parameters: [{ name: 'session_id', type: 'string', description: `The id ${CODING_AGENT_START_TOOL_NAME} returned.`, required: true }],
    executor: async (args) => {
      try {
        const parent = caller();
        if (!delegator || !parent) return unavailable();
        const id = text(args.session_id);
        if (!id) return toolFailure('`session_id` is required.');
        const stopped = await delegator.stop(parent, id);
        return stopped.ok ? toolSuccess({ sessionId: id, status: stopped.status }) : toolFailure(stopped.error ?? 'Could not stop it.');
      } catch (err) {
        return toolFailure(`Could not stop the coding agent: ${err instanceof Error ? err.message : String(err)}`);
      }
    },
  };

  const models: Tool = {
    name: 'list_coding_models',
    description: `The models Claude Code, Codex, Antigravity and Mistral Agents can run on, with each model's reasoning efforts and the agent's default, for ${CODING_AGENT_START_TOOL_NAME}'s \`model\` and \`effort\`.`,
    parameters: [{ name: 'provider', type: 'string', enum: [...PROVIDERS], description: 'Only this agent; all four when omitted.', required: false }],
    executor: async (args) => {
      try {
        if (!delegator) return unavailable();
        const asked = text(args.provider);
        if (asked !== undefined && !(PROVIDERS as readonly string[]).includes(asked)) return toolFailure(BAD_PROVIDER);
        const catalogs: Record<string, unknown> = {};
        for (const provider of asked ? [asked as Provider] : PROVIDERS) catalogs[provider] = await delegator.models(provider);
        return toolSuccess(catalogs);
      } catch (err) {
        return toolFailure(`Could not list coding models: ${err instanceof Error ? err.message : String(err)}`);
      }
    },
  };

  return [start, wait, stop, models];
}
