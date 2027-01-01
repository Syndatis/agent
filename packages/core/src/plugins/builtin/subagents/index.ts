/**
 * `subagents` — delegate a whole assignment to another persona.
 *
 * `run_subagent` picks a persona, builds it a fresh executor from its own
 * connection and tools, and drives it as its *user* until it calls
 * `finalize`. The caller gets one thing back: the report. That asymmetry is
 * the point — the subagent's intermediate reasoning stays out of the
 * caller's context, so an orchestrator can farm out expensive work without
 * paying for it in tokens.
 *
 * Which personas are reachable, and where the child's progress is streamed,
 * come from the surrounding session via {@link ../../../lib/subagent-host}
 * — a plugin tool receives only its params, and the loader is a process
 * singleton, so neither can live in this module's state.
 */
import path from 'node:path';

import { ASSIGNMENT_CHECKLIST, guidelineNotice, withGuidelines, type GuidedInstruction } from '../../../agents/delegation-guidelines.js';
import {
  listSpawnablePersonas,
  personaConnection,
  runPersonaSubagent,
  type SubagentCatalogueEntry,
} from '../../../agents/persona-subagent.js';
import type { Tool, ToolParameter } from '../../../classes/LLMExecutor.js';
import { saveReportFiles } from '../../../lib/report-files.js';
import { CODING_AGENT_PROVIDERS, getSubagentHost, type CodingAgentProvider } from '../../../lib/subagent-host.js';
import { getExplicitWorkingDirectory } from '../../../lib/working-directory.js';
import type { NativePlugin } from '../../types.js';
import { toolFailure, toolSuccess } from '../tool-response.js';

const SUBAGENT_ABILITY = 'skill:subagent';

/** The most assignments `run_subagents` accepts in one call, and runs at once. */
const MAX_PARALLEL_TASKS = 8;
const MAX_PARALLEL_WIDTH = 3;

/** The external coding agents run_coding_agent can start. */
const CODING_PROVIDERS = CODING_AGENT_PROVIDERS;
type CodingProvider = CodingAgentProvider;

function isCodingProvider(value: unknown): value is CodingProvider {
  return (CODING_PROVIDERS as readonly unknown[]).includes(value);
}

/** The order the catalogue and list_coding_models name them in: the default one first. */
const CATALOGUE_ORDER: readonly CodingProvider[] = ['codex', 'claude-code', 'antigravity', 'mistral-agents'];

const BAD_PROVIDER = "`provider` must be 'claude-code', 'codex', 'antigravity' or 'mistral-agents'.";

/** How each agent is named for the user and the catalogue. */
const PROVIDER_LABELS: Readonly<Record<CodingProvider, string>> = {
  codex: 'Codex',
  'claude-code': 'Claude Code',
  antigravity: 'Antigravity',
  'mistral-agents': 'Mistral Agents',
};

/** The `todo` parameter of every delegation tool. */
const TODO_PARAM: ToolParameter = {
  name: 'todo',
  type: 'string',
  description:
    'The TODO element this assignment carries out, by exact title or id, when you have already ' +
    'planned it. Omit it and an element is added for the assignment. Either way the run works ' +
    'inside that element: it may add children and notes there and close it, and nothing else.',
  required: false,
};

/**
 * The external coding agents, for the catalogue: a model the user names ("an
 * Astra session") is often one of theirs, not a persona, and a model looking
 * for it looks here first. Empty where they cannot run.
 */
async function describeCodingAgents(host: ReturnType<typeof getSubagentHost>): Promise<string> {
  if (!host?.runCodingAgent) return '';
  const lines = ['External coding agents (run_coding_agent, not personas; pick model/effort from list_coding_models):'];
  for (const provider of CATALOGUE_ORDER) {
    const label = PROVIDER_LABELS[provider];
    let models = '';
    try {
      const catalog = host.codingModels ? await host.codingModels(provider) : undefined;
      models = (catalog?.models ?? [])
        .map((m) => `${m.id}${m.name && m.name !== m.id ? ` (${m.name})` : ''}${m.id === catalog?.defaultModel ? ' [default]' : ''}`)
        .join(', ');
    } catch { /* the listing is a hint; the tool still works without it */ }
    lines.push(`- ${provider} (${label})${models ? ` — models: ${models}` : ''}`);
  }
  return lines.join('\n');
}

/**
 * Returned with every read-only Claude Code report. Such a run has Read, Glob
 * and Grep only, so a delegate sent to verify changes or probe tools that way
 * can run nothing, and its report must say so.
 */
export const CLAUDE_READ_ONLY_NOTE =
  'This run had no shell (read-only Claude Code: Read, Glob and Grep only). Anything the ' +
  'report says it could not run was not run; if the assignment needed commands, run it again ' +
  'with access="workspace-write" and tell it not to change files.';

/** The same for a read-only Mistral Agents run: edits and commands are refused. */
export const MISTRAL_READ_ONLY_NOTE =
  'This run was read-only Mistral Agents: edits and commands were refused. Anything the report says it ' +
  'could not run was not run; if the assignment needed commands, run it again with ' +
  'access="workspace-write" and tell it not to change files.';

/** And for a read-only Antigravity run: its sandbox refuses edits and commands. */
export const ANTIGRAVITY_READ_ONLY_NOTE =
  'This run was read-only Antigravity: edits and commands were refused. Anything the report says it ' +
  'could not run was not run; if the assignment needed commands, run it again with ' +
  'access="workspace-write" and tell it not to change files.';

/**
 * What a caller must be told about a read-only run: all of these agents,
 * Codex excepted, cannot run commands then. Codex runs them in a read-only sandbox.
 */
export function readOnlyAccessNote(provider: string, access: string | undefined): { accessNote: string } | Record<string, never> {
  if (access !== 'read-only') return {};
  if (provider === 'claude-code') return { accessNote: CLAUDE_READ_ONLY_NOTE };
  if (provider === 'mistral-agents') return { accessNote: MISTRAL_READ_ONLY_NOTE };
  if (provider === 'antigravity') return { accessNote: ANTIGRAVITY_READ_ONLY_NOTE };
  return {};
}

/** A coding agent's report longer than this comes back as its head plus the saved file. */
const REPORT_INLINE_MAX_CHARS = 30_000;
const REPORT_HEAD_CHARS = 12_000;

/**
 * Save a coding agent's report under the CALLER's working directory — the one
 * place the caller's file tools can read; the agent may have run in another
 * checkout — and return it whole when short, else its head and the path: a
 * long report returned whole overflows the tool-result budget.
 */
export function codingReport(report: string, provider: string): Record<string, unknown> {
  const saved = saveReportFiles(report, provider, getExplicitWorkingDirectory(), undefined);
  if (!saved.autoPath) return { report };
  if (report.length <= REPORT_INLINE_MAX_CHARS) return { report, savedTo: saved.autoPath };
  const cut = report.lastIndexOf('\n', REPORT_HEAD_CHARS);
  const head = report.slice(0, cut > REPORT_HEAD_CHARS / 2 ? cut : REPORT_HEAD_CHARS);
  return {
    report: head,
    savedTo: saved.autoPath,
    reportLength: { chars: report.length, lines: report.split('\n').length },
    note: `The report is ${report.length} chars; above is its start. The whole report is in savedTo — read it with fs_read line ranges.`,
  };
}

/** Render one catalogue entry as a readable block: who it is, then what it can do. */
function describeCatalogueEntry(e: SubagentCatalogueEntry): string {
  const lines = [`- ${e.id} (${e.name})${e.description ? `: ${e.description}` : ''}`];
  if (e.workflows?.length) {
    lines.push('    workflows it can run:');
    for (const wf of e.workflows) {
      lines.push(`      • ${wf.name}${wf.description ? ` — ${wf.description}` : ''}`);
    }
  }
  if (e.plugins?.length) {
    lines.push(`    tool families: ${e.plugins.join(', ')}`);
  }
  return lines.join('\n');
}

/*
 * Note: the catalogue is deliberately NOT baked into the tool description.
 * Which personas are reachable depends on the session, but the plugin (and
 * therefore its tool objects) is a process singleton — a description built
 * at load time would be wrong for every session but the first. Discovery
 * happens at call time instead, via `list_subagents` and the `available`
 * list returned when an unknown persona is named.
 */

/** What a delegation's result says about the guidelines and knowledge-base entries it was given. */
export function guidelinesAdded(guided: GuidedInstruction): Record<string, unknown> {
  return {
    ...(guided.applied.length ? { guidelinesAdded: guided.applied.map((g) => g.title) } : {}),
    ...(guided.note ? { guidelines: guided.note } : {}),
    ...(guided.fallback ? { guidelinesLevel: 'warning' } : {}),
    ...(guided.knowledge?.length ? { knowledgeAdded: guided.knowledge } : {}),
  };
}

/** A `todo` argument as an element reference, or undefined when none was given. */
function todoRef(value: unknown): string | undefined {
  return typeof value === 'string' && value.trim() ? value.trim() : undefined;
}

export function createSubagentsPlugin(): NativePlugin {
  const runSubagent: Tool = {
    name: 'run_subagent',
    description:
      'Delegate a complete, self-contained assignment to another persona and get back its ' +
      'report. The subagent runs autonomously with its own model and tools — it cannot ask you ' +
      'questions, so the instruction must carry everything it needs. Only its final report ' +
      'reaches you, which is what makes this cheap: use it to keep long investigations and ' +
      'bulk edits out of your own context. Blocks until the subagent finishes.',
    parameters: [
      {
        name: 'persona',
        type: 'string',
        description:
          'Id of the persona to run. Call this tool with an empty persona to list what is ' +
          'available in this session.',
        required: true,
      },
      {
        name: 'instruction',
        type: 'string',
        description:
          'The assignment, stated so it can be carried out with no follow-up questions. ' +
          ASSIGNMENT_CHECKLIST,
        required: true,
      },
      TODO_PARAM,
    ],
    executor: async (args: Record<string, unknown>): Promise<string> => {
      // Never throws: a failure has to come back as something the calling
      // model can read and react to, not as an exception that ends its turn.
      try {
        const host = getSubagentHost();
        const catalogue = await listSpawnablePersonas(host);

        if (catalogue.length === 0) {
          return toolFailure('No personas are available to run as subagents in this session.');
        }

        const personaId = String(args.persona ?? '').trim();
        const match = catalogue.find((entry) => entry.id === personaId);
        if (!match) {
          return toolFailure(
            personaId ? `Unknown persona '${personaId}'.` : 'No persona given.',
            { available: catalogue },
          );
        }

        const instruction = String(args.instruction ?? '').trim();
        if (!instruction) {
          return toolFailure(
            '`instruction` is required — the subagent cannot ask you what you meant.',
          );
        }

        const workingDirectory = getExplicitWorkingDirectory();
        // The guidelines that fit this assignment go along with it.
        const guided = await withGuidelines(instruction, host);
        const result = await runPersonaSubagent({
          personaId,
          instruction: guided.instruction,
          workingDirectory,
          host,
          ...(host?.readOnly ? { readOnly: true } : {}),
          guidelinesNote: guidelineNotice(guided),
          ...(todoRef(args.todo) ? { todo: todoRef(args.todo) } : {}),
        });

        // The report is the subagent's whole deliverable, and as a tool result
        // it lives only in this turn's context. Keep a copy on disk, like a
        // workflow report, and say where it went.
        if (result.ok) {
          const saved = saveReportFiles(result.report, personaId, workingDirectory, undefined);
          if (saved.autoPath) return JSON.stringify({ ...result, ...guidelinesAdded(guided), savedTo: saved.autoPath });
        }
        return JSON.stringify({ ...result, ...guidelinesAdded(guided) });
      } catch (err) {
        return toolFailure(err instanceof Error ? err.message : String(err));
      }
    },
  };

  const runSubagents: Tool = {
    name: 'run_subagents',
    description:
      'Run several INDEPENDENT assignments at the same time and get back every report. Use it when ' +
      'the pieces of an investigation do not depend on each other — documenting separate ' +
      'subsystems, researching separate questions, reviewing separate areas — instead of one ' +
      'run_subagent after another. Each assignment runs READ-ONLY: no file edits, no shell commands, ' +
      'no further delegation (reading, web access, knowledge-base writes, TODO and activity log ' +
      'updates, and skill_use are fine; guideline and skill definitions cannot be changed), because they ' +
      'share one working directory. Anything that edits files, builds, tests, or needs another ' +
      "assignment's result belongs in run_subagent. Up to " + `${MAX_PARALLEL_TASKS}` + ' assignments; they ' +
      'run a few at a time, as the personas\' connections allow. Blocks until all finish.',
    parameters: [
      {
        name: 'tasks',
        type: 'array',
        description:
          'The assignments: each a persona id and a self-contained instruction, exactly as for ' +
          'run_subagent. The reports come back in the same order.',
        required: true,
        items: {
          type: 'object',
          properties: {
            persona: { type: 'string', description: 'Id of the persona to run.' },
            instruction: { type: 'string', description: `The complete, self-contained assignment. ${ASSIGNMENT_CHECKLIST}` },
            description: {
              type: 'string',
              description: 'One short line naming this assignment; it titles its box in the transcript.',
            },
            todo: { type: 'string', description: TODO_PARAM.description },
          },
          required: ['persona', 'instruction'],
        },
      },
    ],
    executor: async (args: Record<string, unknown>): Promise<string> => {
      try {
        const host = getSubagentHost();
        const raw = Array.isArray(args.tasks) ? (args.tasks as Array<Record<string, unknown>>) : [];
        const tasks = raw.map((t) => ({
          persona: String(t?.persona ?? '').trim(),
          instruction: String(t?.instruction ?? '').trim(),
          // Each box its own title; the call's one description fits none of them.
          description: typeof t?.description === 'string' ? t.description.trim() : '',
          todo: todoRef(t?.todo),
        }));
        if (tasks.length === 0) return toolFailure('`tasks` must list at least one assignment.');
        if (tasks.length > MAX_PARALLEL_TASKS) {
          return toolFailure(`At most ${MAX_PARALLEL_TASKS} assignments per call; split the rest into another call.`);
        }
        const catalogue = await listSpawnablePersonas(host);
        const known = new Set(catalogue.map((entry) => entry.id));
        const problems = tasks.flatMap((t, i) =>
          !t.persona || !known.has(t.persona)
            ? [`task ${i + 1}: ${t.persona ? `unknown persona '${t.persona}'` : 'no persona given'}`]
            : !t.instruction
              ? [`task ${i + 1}: \`instruction\` is required`]
              : [],
        );
        if (problems.length > 0) {
          return toolFailure(`Nothing was run. ${problems.join('; ')}.`, { available: catalogue });
        }

        // As wide as every involved connection allows: a connection that
        // declares no `maxParallel` is taken to allow one request at a time.
        const connections = await Promise.all([...new Set(tasks.map((t) => t.persona))].map(personaConnection));
        const width = Math.max(
          1,
          Math.min(
            MAX_PARALLEL_WIDTH,
            tasks.length,
            ...connections.map((c) => (typeof c?.maxParallel === 'number' && c.maxParallel > 0 ? c.maxParallel : 1)),
          ),
        );

        const workingDirectory = getExplicitWorkingDirectory();
        const results: unknown[] = new Array(tasks.length);
        let next = 0;
        const worker = async (): Promise<void> => {
          while (next < tasks.length) {
            const i = next++;
            const { persona, instruction, description, todo } = tasks[i];
            // One assignment that throws (its persona became unloadable since the
            // check above) fails alone: the others' reports still come back.
            try {
              const guided = await withGuidelines(instruction, host);
              const result = await runPersonaSubagent({
                personaId: persona,
                instruction: guided.instruction,
                description,
                workingDirectory,
                host,
                readOnly: true,
                guidelinesNote: guidelineNotice(guided),
                ...(todo ? { todo } : {}),
              });
              if (result.ok) {
                const saved = saveReportFiles(result.report, persona, workingDirectory, undefined);
                results[i] = { ...result, ...guidelinesAdded(guided), ...(saved.autoPath ? { savedTo: saved.autoPath } : {}) };
              } else {
                results[i] = { ...result, ...guidelinesAdded(guided) };
              }
            } catch (err) {
              results[i] = { ok: false, persona, error: err instanceof Error ? err.message : String(err) };
            }
          }
        };
        await Promise.all(Array.from({ length: width }, () => worker()));
        return JSON.stringify({ ok: true, ranAtOnce: width, results });
      } catch (err) {
        return toolFailure(err instanceof Error ? err.message : String(err));
      }
    },
  };

  const listSubagents: Tool = {
    name: 'list_subagents',
    readOnly: true,
    description:
      'List the personas you can delegate to with run_subagent, with what each is for AND what ' +
      'each can do — the workflows it can run and the tool families it carries. Read the ' +
      'workflows especially: a persona often has a sophisticated path (a coding council, a ' +
      'research council, an adversarial review) that a plain "go do X" instruction would never ' +
      'trigger. Check this before delegating so your instruction can name the capability you want.',
    parameters: [],
    executor: async (): Promise<string> => {
      try {
        const host = getSubagentHost();
        const entries = await listSpawnablePersonas(host);
        const personas = entries.length === 0
          ? 'No personas are available as subagents in this session.'
          : entries.map(describeCatalogueEntry).join('\n\n');
        const coding = await describeCodingAgents(host);
        return coding ? `${personas}\n\n${coding}` : personas;
      } catch (err) {
        return `Could not list subagents: ${err instanceof Error ? err.message : String(err)}`;
      }
    },
  };

  const runCodingAgent: Tool = {
    name: 'run_coding_agent',
    description:
      'Delegate a self-contained coding assignment to an EXTERNAL coding agent — Claude Code ' +
      '(`claude-code`), Codex (`codex`), Antigravity (`antigravity`, the agy CLI) or Mistral Agents ' +
      '(`mistral-agents`, Mistral\'s Vibe CLI over ACP (vibe-acp)) — running in this chat\'s working directory, and get ' +
      'back its report. Use this instead of run_subagent when you want a real coding agent (its ' +
      'own editing/shell/search stack), not a native persona. It runs autonomously and cannot ' +
      'ask you questions, so the instruction must carry everything. The delegate is told to ' +
      "consult the shared knowledge base for this project's architectural goals and conventions " +
      'before it works AND to record what it learns back into it, so name any relevant KB topics ' +
      'you already know of in the instruction. ' +
      'Defaults to read-only, which on claude-code means NO shell and on antigravity and mistral-agents ' +
      'refuses edits and commands (see `access`); pass ' +
      'access="workspace-write" when editing files, or when any of those must run commands. Remote SSH/network assignments are supported through Codex sandbox escalation ' +
      'and automatic review. Carry the user-authorized host, operations, and constraints into the ' +
      'instruction. Do not add a stop-on-sandbox-failure gate or replace required remote execution ' +
      'with an offline handoff unless the user requested that restriction or fallback. ' +
      'A desktop-managed remote Codex connection is not automatically attached to this local CLI. ' +
      'Blocks until the agent finishes.',
    parameters: [
      {
        name: 'provider',
        type: 'string',
        enum: [...CODING_PROVIDERS],
        description:
          'Which coding agent to run the assignment on. Codex is the usual choice for coding work. ' +
          'Pick antigravity or mistral-agents only when the user asked for that agent by name: ' +
          'Antigravity spends the user\'s own Google account allowance and takes one assignment at a time ' +
          '(a second one is refused while another Antigravity session runs), and Mistral Agents the signed-in Mistral Vibe allowance.',
        required: true,
      },
      {
        name: 'instruction',
        type: 'string',
        description:
          'The assignment, stated so it can be carried out with no follow-up questions. ' +
          ASSIGNMENT_CHECKLIST + ' For remote work, name the authorized host and commands or operations, ' +
          'whether remote writes are allowed, and whether SSH or a native remote protocol is required. ' +
          'Preserve explicit user restrictions; do not infer a network prohibition from the sandbox.',
        required: true,
      },
      {
        name: 'access',
        type: 'string',
        enum: ['read-only', 'workspace-write'],
        description:
          'read-only (default): the agent may read and report but not change files. On claude-code ' +
          'it gets Read, Glob and Grep only — no shell, so it cannot run git, tests, builds, gh, curl ' +
          'or any other command; antigravity runs in its sandbox and both antigravity and mistral-agents ' +
          'have edits and commands refused; on codex it runs commands in a read-only sandbox. ' +
          'workspace-write: the agent may edit files and run commands. Request it for edits, or whenever a ' +
          'Claude Code, Mistral Agents or Antigravity assignment must run a command (verify with tests or a build, probe a tool, read git or CI ' +
          'state), and say in the instruction if it must not change files. ' +
          'These constraints apply to remote work too. Neither option itself enables ' +
          'Codex sandbox networking: authorized network commands request escalation through automatic ' +
          'review, which can deny them. Claude Code uses its own automatic permission handling.',
        required: false,
      },
      {
        name: 'title',
        type: 'string',
        description: 'Short label for the delegated session, for the transcript.',
        required: false,
      },
      TODO_PARAM,
      {
        name: 'directory',
        type: 'string',
        description:
          'Absolute path of the checkout to run in, when the work lives somewhere other than ' +
          "this chat's working directory — a worktree or a different repository. Omit to use " +
          "this chat's working directory, or its project's default directory.",
        required: false,
      },
      {
        name: 'model',
        type: 'string',
        description:
          'The model to run on: an id or short name from list_coding_models (a name the user ' +
          "used, like 'astra' or 'opus', is resolved against that list). Omit for the " +
          "agent's default (Codex defaults to Sol 6.2 / gpt-6.2-sol; 'astra' resolves to " +
          "gpt-6.2-astra). Do NOT reach for an " +
          "expensive model such as 'astra' on your own initiative — pass it only when the user " +
          'explicitly asked for that model by name; its cost is prohibitive.',
        required: false,
      },
      {
        name: 'effort',
        type: 'string',
        description:
          "Reasoning effort, from the model's list in list_coding_models (e.g. low, medium, " +
          "high, xhigh, max). Omit for the default: high on Codex, the model's own on the others.",
        required: false,
      },
    ],
    executor: async (args: Record<string, unknown>): Promise<string> => {
      // Never throws: a failure comes back as something the calling model can read.
      try {
        const host = getSubagentHost();
        if (!host?.runCodingAgent) {
          return toolFailure(
            "Coding-agent delegation isn't available in this session (only a top-level chat can " +
              'spawn Claude Code, Codex, Antigravity or Mistral Agents sessions).',
          );
        }
        const providerRaw = String(args.provider ?? '').trim();
        if (!isCodingProvider(providerRaw)) return toolFailure(BAD_PROVIDER);
        const instruction = String(args.instruction ?? '').trim();
        if (!instruction) {
          return toolFailure('`instruction` is required — the coding agent cannot ask you what you meant.');
        }
        const accessRaw = args.access === undefined ? 'read-only' : String(args.access);
        if (accessRaw !== 'read-only' && accessRaw !== 'workspace-write') {
          return toolFailure("`access` must be 'read-only' or 'workspace-write'.");
        }
        const title = typeof args.title === 'string' && args.title.trim() ? args.title.trim() : undefined;
        const directory = typeof args.directory === 'string' && args.directory.trim() ? args.directory.trim() : undefined;
        if (directory && !path.isAbsolute(directory)) {
          return toolFailure('`directory` must be an absolute path.');
        }
        const model = typeof args.model === 'string' && args.model.trim() ? args.model.trim() : undefined;
        const effort = typeof args.effort === 'string' && args.effort.trim() ? args.effort.trim() : undefined;
        // The guidelines that fit this assignment go along with it, and the
        // knowledge-base entries closest to it; the coding session's opening
        // message carries them under their own headings. A guideline meant for
        // the other coding agent stays behind. The knowledge protocol and the
        // run's project and task reach the agent through the coding runner
        // (knowledgeInstructions), not from here: a preface here made the
        // third copy of it.
        const guided = await withGuidelines(instruction, host, undefined, { provider: providerRaw });
        const result = await host.runCodingAgent({
          provider: providerRaw,
          instruction: guided.instruction,
          access: accessRaw,
          guidelinesNote: guidelineNotice(guided),
          title,
          directory,
          model,
          effort,
          ...(todoRef(args.todo) ? { todo: todoRef(args.todo) } : {}),
        });
        if (!result.ok) {
          return toolFailure(result.error ?? 'The coding agent did not finish successfully.', {
            provider: providerRaw,
            ...(result.sessionId ? { sessionId: result.sessionId } : {}),
            ...guidelinesAdded(guided),
          });
        }
        return toolSuccess({
          provider: providerRaw,
          ...(result.sessionId ? { sessionId: result.sessionId } : {}),
          access: accessRaw,
          ...readOnlyAccessNote(providerRaw, accessRaw),
          ...guidelinesAdded(guided),
          ...(result.model ? { model: result.model } : {}),
          ...(result.effort ? { effort: result.effort } : {}),
          ...codingReport(result.report ?? '', providerRaw),
        });
      } catch (err) {
        return toolFailure(`Could not run the coding agent: ${err instanceof Error ? err.message : String(err)}`);
      }
    },
  };

  const listCodingModels: Tool = {
    name: 'list_coding_models',
    readOnly: true,
    description:
      'List the models an external coding agent (Claude Code, Codex, Antigravity or Mistral Agents) can run on, with each ' +
      "model's reasoning efforts and the executor's default — as the CLIs report them. Use it " +
      'to pick run_coding_agent\'s `model` and `effort`, e.g. when the user names a model.',
    parameters: [
      {
        name: 'provider',
        type: 'string',
        enum: [...CODING_PROVIDERS],
        description: 'Only this agent; all four when omitted.',
        required: false,
      },
    ],
    executor: async (args: Record<string, unknown>): Promise<string> => {
      try {
        const host = getSubagentHost();
        if (!host?.codingModels) {
          return toolFailure("Coding agents aren't available in this session, so neither are their models.");
        }
        const asked = args.provider === undefined ? undefined : String(args.provider);
        if (asked !== undefined && !isCodingProvider(asked)) return toolFailure(BAD_PROVIDER);
        const providers: readonly CodingProvider[] = asked ? [asked] : CATALOGUE_ORDER;
        const catalogs: Record<string, unknown> = {};
        for (const provider of providers) catalogs[provider] = await host.codingModels(provider);
        return toolSuccess(catalogs);
      } catch (err) {
        return toolFailure(`Could not list coding models: ${err instanceof Error ? err.message : String(err)}`);
      }
    },
  };

  return {
    name: 'subagents',
    version: '0.1.0',
    description:
      'Delegate assignments to other personas and receive their reports. Tools: run_subagent, ' +
      'run_subagents (several independent read-only assignments at once), list_subagents, and ' +
      'run_coding_agent (delegate to an external Claude Code / Codex / Antigravity / Mistral Agents coding agent, on a model ' +
      'from list_coding_models). The ' +
      'subagent runs autonomously and reports back via its `finalize` tool.',
    abilities: {
      [SUBAGENT_ABILITY]: ['run_subagent', 'run_subagents', 'list_subagents', 'run_coding_agent', 'list_coding_models'],
    },
    tools: [runSubagent, runSubagents, listSubagents, runCodingAgent, listCodingModels],
  };
}
