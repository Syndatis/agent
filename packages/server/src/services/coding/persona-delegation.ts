import path from 'node:path';

import { ASSIGNMENT_CHECKLIST, guidelineNotice, withGuidelines } from '@syndatis-agent/core/agents/delegation-guidelines';
import type { SubagentCatalogueEntry } from '@syndatis-agent/core/agents/persona-subagent';
import type { Tool } from '@syndatis-agent/core/classes/LLMExecutor';
import { getSessionContext } from '@syndatis-agent/core/lib/session-context';
import type { SubagentHost, SubagentNotice } from '@syndatis-agent/core/lib/subagent-host';
import { getToolAbortSignal } from '@syndatis-agent/core/lib/tool-abort';
import { guidelinesAdded } from '@syndatis-agent/core/plugins/builtin/subagents/index';
import { toolFailure, toolSuccess } from '@syndatis-agent/core/plugins/builtin/tool-response';

import { CODING_AGENT_WAIT_MAX_SECONDS } from './delegation.js';
import { defaultConnectionModel } from './model.js';

export type PersonaAccess = 'read-only' | 'workspace-write';

export interface PersonaStart {
  persona: string;
  instruction: string;
  access: PersonaAccess;
  /** A native connection's id or name; the persona's own (else the default native one) when omitted. */
  connection?: string;
  title?: string;
  directory?: string;
  todo?: string;
  guidelinesNote?: SubagentNotice;
}

export interface PersonaConnectionInfo {
  id: string;
  name: string;
  provider: string;
  model?: string;
  /** The one personas run on when they name none. */
  default?: boolean;
}

export type PersonaRunState =
  | { state: 'running'; persona: string; personaName: string; connection?: string; access: PersonaAccess; elapsedMs: number; lastMessage?: string }
  | {
    state: 'finished'; persona: string; personaName: string; connection?: string; access: PersonaAccess;
    /** `stopped` when persona_stop (or the caller's own stop) ended it. */
    status: 'finished' | 'failed' | 'stopped';
    result: { ok: boolean; report?: string; error?: string; partial?: string; turns: number };
  }
  | { state: 'unknown' };

/** What the server offers the persona_* tools; registered by the session manager. */
export interface PersonaDelegator {
  list(parentId: string): Promise<{ personas: SubagentCatalogueEntry[]; connections: PersonaConnectionInfo[] }>;
  start(parentId: string, req: PersonaStart): Promise<{ ok: true; runId: string; persona: string; personaName: string; connection?: string } | { ok: false; error: string }>;
  wait(parentId: string, runId: string, ms: number, signal?: AbortSignal): Promise<PersonaRunState>;
  stop(parentId: string, runId: string): Promise<{ ok: boolean; status?: string; error?: string }>;
}

let delegator: PersonaDelegator | undefined;

export function setPersonaDelegator(value: PersonaDelegator | undefined): void {
  delegator = value;
}

const PERSONA_START_TOOL_NAME = 'persona_start';
const PERSONA_WAIT_TOOL_NAME = 'persona_wait';
const PERSONA_STOP_TOOL_NAME = 'persona_stop';
export const LIST_PERSONAS_TOOL_NAME = 'list_personas';

/** The lines of the run's instructions that point at the persona tools. */
export function personaInstructions(readOnly: boolean): string {
  return `To have one of Syndatis's own personas (Orchestrator, Coder++, a researcher or reviewer) work on a native model connection `
    + `instead of a coding CLI, see what there is with ${LIST_PERSONAS_TOOL_NAME}, start one with ${PERSONA_START_TOOL_NAME} `
    + `and collect its report with ${PERSONA_WAIT_TOOL_NAME}, calling it again while it answers "running" `
    + `(each call waits up to ${CODING_AGENT_WAIT_MAX_SECONDS / 60} minutes). It runs as part of this session, `
    + `its tool calls follow the user's Syndatis permission settings, and it stops if this session is stopped. `
    + `Wait for what you started before you finish, unless you were told otherwise.`
    + (readOnly ? ' This run is read-only, so whatever it starts is read-only too.' : '');
}

function caller(): string | undefined {
  return getSessionContext()?.sessionId;
}

function unavailable(): string {
  return toolFailure('Starting personas is not available here.');
}

function text(value: unknown): string | undefined {
  return typeof value === 'string' && value.trim() ? value.trim() : undefined;
}

function seconds(value: unknown): number {
  const asked = typeof value === 'number' ? value : Number(value);
  if (!Number.isFinite(asked) || value === undefined || value === null || value === '') return CODING_AGENT_WAIT_MAX_SECONDS;
  return Math.min(CODING_AGENT_WAIT_MAX_SECONDS, Math.max(1, Math.round(asked)));
}

/** What a read-only persona run cannot do, said with its start and its report. */
const READ_ONLY_NOTE = 'Read-only: the persona can read, search and use the web and the knowledge base. '
  + 'It cannot change files, run commands, or start other personas or agents.';

/**
 * The tools a Claude Code, Codex, Antigravity or Mistral Agents session uses to
 * run one of Syndatis's personas, on a native connection, as a delegate of its
 * own: `run_subagent`'s counterpart for sessions that are not native chats.
 * Served by the knowledge bridge, which names the caller (the session context).
 */
export function createPersonaTools(options: { readOnly?: boolean } = {}): Tool[] {
  const list: Tool = {
    name: LIST_PERSONAS_TOOL_NAME,
    description: `The personas ${PERSONA_START_TOOL_NAME} can run, each with its tool families and workflows, and the native model `
      + 'connections they can run on (a persona uses its own connection, else the default one marked `default`).',
    parameters: [],
    executor: async () => {
      try {
        const parent = caller();
        if (!delegator || !parent) return unavailable();
        return toolSuccess({ ...(await delegator.list(parent)) });
      } catch (err) {
        return toolFailure(`Could not list personas: ${err instanceof Error ? err.message : String(err)}`);
      }
    },
  };

  const start: Tool = {
    name: PERSONA_START_TOOL_NAME,
    description:
      'Start one of Syndatis\'s personas (Orchestrator, Coder++, Researcher, Reviewer, …) on a native model connection with a '
      + `self-contained assignment, as part of this session, and return its run_id at once. Collect the report with ${PERSONA_WAIT_TOOL_NAME}. `
      + 'The persona cannot ask you anything: say what to do, where, how to check it and what to report. It gets the guidelines '
      + 'and knowledge-base entries that fit the assignment and an element in your TODO. Its tool calls go through the user\'s '
      + 'Syndatis permission settings, so one may wait for the user\'s approval.',
    parameters: [
      { name: 'persona', type: 'string', description: `The persona's id from ${LIST_PERSONAS_TOOL_NAME}, such as 'orchestrator' or 'coder-plus-plus'.`, required: true },
      { name: 'instruction', type: 'string', description: `The whole assignment. ${ASSIGNMENT_CHECKLIST}`, required: true },
      {
        name: 'access', type: 'string', enum: ['read-only', 'workspace-write'], required: false,
        description: "'read-only' (default) or 'workspace-write'. Read-only, a persona only reads, searches and uses the web and knowledge base: "
          + "no file changes, no commands, and an Orchestrator cannot delegate. A persona that must write code, run a build or delegate (Coder++, the Orchestrator) needs 'workspace-write'.",
      },
      {
        name: 'connection', type: 'string', required: false,
        description: `The id or name of a native connection from ${LIST_PERSONAS_TOOL_NAME} to run on. Omitted: the persona's own connection, else the default native one.`,
      },
      { name: 'title', type: 'string', description: 'Short label for the run, for the transcript.', required: false },
      { name: 'directory', type: 'string', description: 'Absolute path to work in, when not this session\'s directory (a worktree, another repository).', required: false },
      { name: 'todo', type: 'string', description: 'The TODO element it carries out, by exact title or id; one is added when omitted.', required: false },
    ],
    executor: async (args) => {
      try {
        const parent = caller();
        if (!delegator || !parent) return unavailable();
        const persona = text(args.persona);
        if (!persona) return toolFailure(`\`persona\` is required: pick an id from ${LIST_PERSONAS_TOOL_NAME}.`);
        const instruction = text(args.instruction);
        if (!instruction) return toolFailure('`instruction` is required: the persona cannot ask you what you meant.');
        const access = text(args.access) ?? 'read-only';
        if (access !== 'read-only' && access !== 'workspace-write') return toolFailure("`access` must be 'read-only' or 'workspace-write'.");
        if (options.readOnly && access === 'workspace-write') {
          return toolFailure('This run is read-only, so what it starts is read-only too: use access "read-only".');
        }
        const directory = text(args.directory);
        if (directory && !path.isAbsolute(directory)) return toolFailure('`directory` must be an absolute path.');
        const askModel = await defaultConnectionModel().catch(() => undefined);
        const host: SubagentHost = { emit: () => {}, ...(askModel ? { askModel } : {}) };
        // As run_subagent does: the guidelines that fit the assignment go along with it.
        const guided = await withGuidelines(instruction, host);
        const started = await delegator.start(parent, {
          persona, instruction: guided.instruction, access: access as PersonaAccess,
          ...(text(args.connection) ? { connection: text(args.connection) } : {}),
          ...(text(args.title) ? { title: text(args.title) } : {}),
          ...(directory ? { directory } : {}),
          ...(text(args.todo) ? { todo: text(args.todo) } : {}),
          guidelinesNote: guidelineNotice(guided),
        });
        if (!started.ok) return toolFailure(started.error);
        return toolSuccess({
          runId: started.runId, persona: started.persona, personaName: started.personaName, access, status: 'running',
          ...(started.connection ? { connection: started.connection } : {}),
          ...(access === 'read-only' ? { accessNote: READ_ONLY_NOTE } : {}),
          ...guidelinesAdded(guided),
          next: `Call ${PERSONA_WAIT_TOOL_NAME} with run_id "${started.runId}" for its report.`,
        });
      } catch (err) {
        return toolFailure(`Could not start the persona: ${err instanceof Error ? err.message : String(err)}`);
      }
    },
  };

  const wait: Tool = {
    name: PERSONA_WAIT_TOOL_NAME,
    description:
      `Wait for a persona you started with ${PERSONA_START_TOOL_NAME}, up to \`seconds\` (at most ${CODING_AGENT_WAIT_MAX_SECONDS}, the default). `
      + 'Returns its report once it has ended, or status "running" with what it said last: then call again. '
      + 'If a call fails with a timeout, call again with fewer seconds. A run does not survive a server restart.',
    parameters: [
      { name: 'run_id', type: 'string', description: `The id ${PERSONA_START_TOOL_NAME} returned.`, required: true },
      { name: 'seconds', type: 'number', description: `How long to wait at most (1–${CODING_AGENT_WAIT_MAX_SECONDS}).`, required: false },
    ],
    executor: async (args) => {
      try {
        const parent = caller();
        if (!delegator || !parent) return unavailable();
        const id = text(args.run_id);
        if (!id) return toolFailure('`run_id` is required.');
        const state = await delegator.wait(parent, id, seconds(args.seconds) * 1000, getToolAbortSignal());
        if (state.state === 'unknown') {
          return toolFailure('No persona you started has that id (a run is forgotten 30 minutes after it ends, and a server restart ends every run).');
        }
        const named = { runId: id, persona: state.persona, personaName: state.personaName, ...(state.connection ? { connection: state.connection } : {}) };
        if (state.state === 'running') {
          const last = state.lastMessage ? state.lastMessage.slice(-600) : undefined;
          return toolSuccess({
            ...named, status: 'running', elapsedSeconds: Math.round(state.elapsedMs / 1000),
            ...(last ? { lastMessage: last } : {}),
            next: `Still running: call ${PERSONA_WAIT_TOOL_NAME} again, or ${PERSONA_STOP_TOOL_NAME} to stop it.`,
          });
        }
        const { result } = state;
        const extra = {
          ...named, status: state.status, turns: result.turns,
          ...(state.access === 'read-only' ? { accessNote: READ_ONLY_NOTE } : {}),
          ...(result.report ? { report: result.report } : {}),
          ...(!result.ok && result.partial ? { partial: result.partial } : {}),
        };
        return result.ok ? toolSuccess(extra) : toolFailure(result.error ?? 'The persona did not finish successfully.', extra);
      } catch (err) {
        return toolFailure(`Could not wait for the persona: ${err instanceof Error ? err.message : String(err)}`);
      }
    },
  };

  const stop: Tool = {
    name: PERSONA_STOP_TOOL_NAME,
    description: `Stop a persona you started with ${PERSONA_START_TOOL_NAME}. What it changed so far stays; ${PERSONA_WAIT_TOOL_NAME} returns what it had reported.`,
    parameters: [{ name: 'run_id', type: 'string', description: `The id ${PERSONA_START_TOOL_NAME} returned.`, required: true }],
    executor: async (args) => {
      try {
        const parent = caller();
        if (!delegator || !parent) return unavailable();
        const id = text(args.run_id);
        if (!id) return toolFailure('`run_id` is required.');
        const stopped = await delegator.stop(parent, id);
        return stopped.ok ? toolSuccess({ runId: id, status: stopped.status }) : toolFailure(stopped.error ?? 'Could not stop it.');
      } catch (err) {
        return toolFailure(`Could not stop the persona: ${err instanceof Error ? err.message : String(err)}`);
      }
    },
  };

  return [list, start, wait, stop];
}
