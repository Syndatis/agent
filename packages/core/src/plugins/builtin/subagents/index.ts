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
import {
  listSpawnablePersonas,
  personaConnection,
  runPersonaSubagent,
  type SubagentCatalogueEntry,
} from '../../../agents/persona-subagent.js';
import type { Tool } from '../../../classes/LLMExecutor.js';
import { saveReportFiles } from '../../../lib/report-files.js';
import { getSubagentHost } from '../../../lib/subagent-host.js';
import { getExplicitWorkingDirectory } from '../../../lib/working-directory.js';
import type { NativePlugin } from '../../types.js';
import { toolFailure } from '../tool-response.js';

export const SUBAGENT_ABILITY = 'skill:subagent';

/** The most assignments `run_subagents` accepts in one call, and runs at once. */
export const MAX_PARALLEL_TASKS = 8;
export const MAX_PARALLEL_WIDTH = 3;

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
          'The assignment, stated so it can be carried out with no follow-up questions: the ' +
          'goal, the relevant paths or context, any constraints, and exactly what the report ' +
          'should contain. Be specific — vague assignments come back vague.',
        required: true,
      },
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
        const result = await runPersonaSubagent({
          personaId,
          instruction,
          workingDirectory,
          host,
        });

        // The report is the subagent's whole deliverable, and as a tool result
        // it lives only in this turn's context. Keep a copy on disk, like a
        // workflow report, and say where it went.
        if (result.ok) {
          const saved = saveReportFiles(result.report, personaId, workingDirectory, undefined);
          if (saved.autoPath) return JSON.stringify({ ...result, savedTo: saved.autoPath });
        }
        return JSON.stringify(result);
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
      'no further delegation (reading, web access and knowledge-base writes are fine), because they ' +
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
            instruction: { type: 'string', description: 'The complete, self-contained assignment.' },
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
            const { persona, instruction } = tasks[i];
            const result = await runPersonaSubagent({ personaId: persona, instruction, workingDirectory, host, readOnly: true });
            if (result.ok) {
              const saved = saveReportFiles(result.report, persona, workingDirectory, undefined);
              results[i] = saved.autoPath ? { ...result, savedTo: saved.autoPath } : result;
            } else {
              results[i] = result;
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
    description:
      'List the personas you can delegate to with run_subagent, with what each is for AND what ' +
      'each can do — the workflows it can run and the tool families it carries. Read the ' +
      'workflows especially: a persona often has a sophisticated path (a coding council, a ' +
      'research council, an adversarial review) that a plain "go do X" instruction would never ' +
      'trigger. Check this before delegating so your instruction can name the capability you want.',
    parameters: [],
    executor: async (): Promise<string> => {
      try {
        const entries = await listSpawnablePersonas(getSubagentHost());
        if (entries.length === 0) return 'No personas are available as subagents in this session.';
        return entries.map(describeCatalogueEntry).join('\n\n');
      } catch (err) {
        return `Could not list subagents: ${err instanceof Error ? err.message : String(err)}`;
      }
    },
  };

  return {
    name: 'subagents',
    version: '0.1.0',
    description:
      'Delegate assignments to other personas and receive their reports. Tools: run_subagent, ' +
      'run_subagents (several independent read-only assignments at once), list_subagents. The ' +
      'subagent runs autonomously and reports back via its `finalize` tool.',
    abilities: {
      [SUBAGENT_ABILITY]: ['run_subagent', 'run_subagents', 'list_subagents'],
    },
    tools: [runSubagent, runSubagents, listSubagents],
  };
}
