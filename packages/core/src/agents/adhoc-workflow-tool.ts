/**
 * The ad-hoc workflow tool: a chat / coder / orchestrator agent writes a
 * `StateGraphConfig` INLINE and this tool validates it, delegates the
 * semantic pass to the `adhoc-workflow-runner` persona, and runs it.
 *
 * The pipeline, in order:
 *
 *  1. Parse (a JSON string is accepted as well as an object).
 *  2. Static validation — shape, reachability, termination
 *     (`validateAdhocWorkflowDefinition`). A broken definition never
 *     reaches the persona; the issues come straight back to the model.
 *  3. Guard rails — HumanInTheLoop states are refused unless the caller
 *     supplied an answerer (an ad-hoc run has no human), and a read-only
 *     run refuses definitions whose states could write.
 *  4. The validator persona (`adhoc-workflow-runner`) does the semantic
 *     pass the static checks cannot: correct state-type usage, abilities
 *     that exist, referenced workflows that exist, shell commands that
 *     are actually installed. It returns the final definition in a
 *     fenced json block.
 *  5. The final definition is re-validated statically, then run
 *     in-process on the caller's executor via `spawnWorkflowOnExecutor`
 *     (which snapshots and restores the executor around the run). Without
 *     a caller executor (the plugin/ability path) a fresh executor is
 *     built from the default connection.
 *
 * Nothing is persisted: an ad-hoc workflow lives exactly as long as its
 * report. The executor is shared with the caller, so per-agent
 * `connectionId` overrides inside the definition are NOT honoured — use a
 * registry workflow for that.
 */

import type { LLMExecutor, Tool } from '../classes/LLMExecutor.js';
import type { Instrumentation } from '../lib/instrumentation.js';
import { saveReportFiles } from '../lib/report-files.js';
import { getExplicitWorkingDirectory } from '../lib/working-directory.js';
import {
  ADHOC_WORKFLOW_PERSONA_ID,
  buildValidatorInstruction,
  containsHumanInTheLoop,
  extractDefinitionFromReport,
  validateAdhocWorkflowDefinition,
} from '../services/AdhocWorkflowService.js';
import { ConnectionService } from '../services/ConnectionService.js';
import type { ConnectionConfig } from '../types/connection.js';

import { spawnWorkflowOnExecutor, type AnswerAsHuman } from './workflow-spawn.js';

export const ADHOC_WORKFLOW_TOOL_NAME = 'run_adhoc_workflow';

/** Reports longer than this are truncated inline; the file has the full text. */
const INLINE_REPORT_CAP = 16_000;

export interface AdhocWorkflowToolContext {
  /** The caller's executor — the workflow runs on it (preferred path). */
  executor?: LLMExecutor;
  /** Working directory for the run and the validator persona. */
  workingDirectory?: string;
  /** Forwarded to the child run so its progress reaches the caller's stream. */
  instrumentation?: Instrumentation;
  /** Require a `wfDescription` on the child's tool calls (narrated runs). */
  descriptiveMode?: boolean;
  /** Stand in for the human at HITL states; without one, HITL is refused. */
  answerAsHuman?: AnswerAsHuman;
  /** The connection a spawned workflow's parallel loops size from. */
  defaultConnection?: ConnectionConfig;
  /** A read-only caller may not run a workflow whose states could write. */
  readOnly?: boolean;
}

function fail(
  error: string,
  extra: Record<string, unknown> = {},
): string {
  return JSON.stringify({ ok: false, error, ...extra });
}

export function createAdhocWorkflowTool(ctx: AdhocWorkflowToolContext = {}): Tool {
  return {
    name: ADHOC_WORKFLOW_TOOL_NAME,
    description:
      'Define a workflow INLINE and run it, after validation. Pass the complete StateGraphConfig as ' +
      '`definition` (an object, or a JSON string). The definition is checked first — shape, graph ' +
      'reachability and termination (every path must reach an End state) — and then verified ' +
      'semantically by the ad-hoc-workflow-runner persona (state-type usage, abilities that exist, ' +
      'shell commands that are installed). Only a definition that passes both is run. Returns ' +
      '{ok:true,output:{__result}} with the workflow’s report, or {ok:false,error,issues} with what ' +
      'to fix. HumanInTheLoop states are refused (no human is present). Per-state connectionId ' +
      'overrides are not honoured — use a registry workflow for multi-model runs.',
    parameters: [
      {
        name: 'definition',
        type: 'object',
        description:
          'The complete StateGraphConfig: {name, version, initialState, states:[…]}. Eight state types: ' +
          'SimpleTask (prompt, abilities, transitions), Foreach (collectionProvider, iteratorParam, ' +
          'repeatTransition, finishTransition), Decision (mode, transitions), HumanInTheLoop (REFUSED ' +
          'here), Operation (requiredTransition, requiredParams, targetState), Subagent (workflowId, ' +
          'targetState), ParallelSubagents (agents, targetState), End (outputParams). Every state needs ' +
          'name/type/description; every non-End state needs outgoing edges that reach an End.',
        required: true,
      },
      {
        name: 'params',
        type: 'object',
        description: 'Input parameters for the workflow, keyed by the names its inputParameters declare.',
        required: false,
      },
      {
        name: 'save_report_to',
        type: 'string',
        description:
          'Optional project-relative file path to save the full report to. Regardless, every report is ' +
          'auto-saved under .synagent/reports/ and the saved path is returned.',
        required: false,
      },
    ],
    executor: async (args: Record<string, unknown>): Promise<string> => {
      const workingDirectory = ctx.workingDirectory ?? getExplicitWorkingDirectory();
      try {
        // ---- 1. parse -------------------------------------------------------
        let definition: unknown = args.definition;
        if (typeof definition === 'string') {
          try {
            definition = JSON.parse(definition);
          } catch (err) {
            return fail(
              `\`definition\` is not valid JSON: ${err instanceof Error ? err.message : String(err)}`,
              { stage: 'parse' },
            );
          }
        }

        // ---- 2. static validation -------------------------------------------
        const staticResult = validateAdhocWorkflowDefinition(definition);
        if (!staticResult.ok || !staticResult.config) {
          return fail(
            `The workflow definition is not valid:\n- ${staticResult.issues.join('\n- ')}`,
            { stage: 'static-validation', issues: staticResult.issues },
          );
        }
        let config = staticResult.config;

        // ---- 3. guard rails ---------------------------------------------------
        if (containsHumanInTheLoop(config) && !ctx.answerAsHuman) {
          return fail(
            'The definition contains a HumanInTheLoop state, but an ad-hoc run has no human to answer ' +
              'it. Remove the HumanInTheLoop state (a Decision or a SimpleTask with an LLM-chosen ' +
              'transition is the ad-hoc equivalent), or run this as a registry workflow where the user ' +
              'can answer.',
            { stage: 'static-validation' },
          );
        }
        if (ctx.readOnly) {
          // Dynamic import: persona-subagent imports this module statically.
          const { workflowCanWrite } = await import('./persona-subagent.js');
          if (workflowCanWrite(config as unknown as { states: Array<Record<string, unknown>> })) {
            return fail(
              'This run is read-only, but the definition’s states grant write abilities ' +
                '(file:write / shell:exec / …). Remove them, or run the workflow from a writable session.',
              { stage: 'static-validation' },
            );
          }
        }

        // ---- 4. validator persona --------------------------------------------
        let validatedBy = 'static-checks';
        let validatorNote: string | undefined;
        const { runPersonaSubagent } = await import('./persona-subagent.js');
        const { getSubagentHost } = await import('../lib/subagent-host.js');
        const sub = await runPersonaSubagent({
          personaId: ADHOC_WORKFLOW_PERSONA_ID,
          instruction: buildValidatorInstruction(config, staticResult, workingDirectory),
          workingDirectory,
          host: getSubagentHost(),
        });
        if (sub.ok) {
          const extracted = extractDefinitionFromReport(sub.report);
          if (!extracted) {
            return fail(
              'The validator persona did not return a final definition in a ```json fenced block, so ' +
                'there is nothing safe to run.\n\nValidator report:\n' +
                sub.report.slice(0, INLINE_REPORT_CAP),
              { stage: 'persona-validation' },
            );
          }
          const recheck = validateAdhocWorkflowDefinition(extracted);
          if (!recheck.ok || !recheck.config) {
            return fail(
              'The validator persona returned a definition that still fails validation:\n- ' +
                `${recheck.issues.join('\n- ')}`,
              { stage: 'persona-validation', issues: recheck.issues },
            );
          }
          config = recheck.config;
          validatedBy = ADHOC_WORKFLOW_PERSONA_ID;
        } else {
          // The persona could not run (missing, depth limit, no connection).
          // The static checks DID run, so proceed — but say so.
          validatorNote =
            `Validator persona '${ADHOC_WORKFLOW_PERSONA_ID}' was unavailable (${sub.error}); ` +
            'the definition ran on static validation only.';
        }

        // ---- 5. run ------------------------------------------------------------
        const inputs: Record<string, unknown> =
          args.params && typeof args.params === 'object' && !Array.isArray(args.params)
            ? { ...(args.params as Record<string, unknown>) }
            : {};
        for (const p of config.inputParameters ?? []) {
          if (p.type === 'projectDirectory' && workingDirectory && inputs[p.name] === undefined) {
            inputs[p.name] = workingDirectory;
          }
        }

        let executor = ctx.executor;
        if (!executor) {
          // Standalone path (workflow state / plugin load): a fresh executor
          // on the default connection.
          executor = await ConnectionService.createDefaultExecutor();
        }

        const result = await spawnWorkflowOnExecutor(executor, config, inputs, {
          instrumentation: ctx.instrumentation,
          workingDirectory,
          descriptiveMode: ctx.descriptiveMode,
          answerAsHuman: ctx.answerAsHuman,
          defaultConnection: ctx.defaultConnection,
        });

        if (!result.ok) {
          return fail(result.error ?? 'The workflow run failed.', {
            stage: 'run',
            validatedBy,
          });
        }

        const report =
          typeof result.output?.__result === 'string'
            ? (result.output.__result as string)
            : JSON.stringify(result.output ?? {}, null, 2);
        const saved = saveReportFiles(report, 'adhoc-workflow', workingDirectory, args.save_report_to as string | undefined);
        const inline =
          report.length > INLINE_REPORT_CAP
            ? `${report.slice(0, INLINE_REPORT_CAP)}\n\n…[truncated — full report saved to ${saved.requestedPath ?? saved.autoPath ?? 'nowhere (no project directory)'}]`
            : report;
        return JSON.stringify({
          ok: true,
          output: {
            __result: inline,
            workflow: config.name,
            validatedBy,
            ...(validatorNote ? { validatorNote } : {}),
            ...(saved.autoPath ? { report_file: saved.autoPath } : {}),
            ...(saved.requestedPath ? { saved_to: saved.requestedPath } : {}),
            ...(saved.error ? { save_report_to_error: saved.error } : {}),
          },
        });
      } catch (err) {
        return fail(err instanceof Error ? err.message : String(err), { stage: 'internal' });
      }
    },
  };
}
