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
 *     supplied an answerer (an ad-hoc run has no human), and a definition
 *     that would run code on the host outside the tool permission gate
 *     (`executable` / `harness` providers, `allowTrustedExpressions`) is
 *     refused unless the caller may run that as a shell command itself.
 *     They run again on a definition the validator repaired.
 *  4. The validator persona (`adhoc-workflow-runner`) does the semantic
 *     pass the static checks cannot: correct state-type usage, abilities
 *     that exist, referenced workflows that exist, shell commands that
 *     are actually installed. A repaired definition comes back in a json
 *     block (fenced or bare); no definition means no repairs, and a reply
 *     opening with REFUSE stops the run.
 *  5. The final definition is re-validated statically, then run
 *     in-process on the caller's executor via `spawnWorkflowOnExecutor`
 *     (which snapshots and restores the executor around the run). Without
 *     a caller executor (the plugin/ability path) a fresh executor is
 *     built from the default connection.
 *
 * Nothing is persisted: an ad-hoc workflow lives exactly as long as its
 * report. States run on the caller's executor unless they name a
 * `connectionId`; a ParallelSubagents agent without one gets an executor of
 * its own on the caller's connection (`defaultConnection`).
 *
 * `action: "showWorkflowDocs"` returns the full format documentation
 * (`buildAdhocWorkflowDocs`) and runs nothing. Before it, the tool's own
 * description was all a model had, and the format documentation sat in the
 * validator persona's prompt — which only runs once the static checks pass.
 */

import type { LLMExecutor, Tool } from '../classes/LLMExecutor.js';
import { getCallDescription } from '../lib/call-description.js';
import type { Instrumentation } from '../lib/instrumentation.js';
import { getToolAbortSignal, toolAbortReason } from '../lib/tool-abort.js';
import { authorizeToolCall } from '../lib/tool-permissions.js';
import { getExplicitWorkingDirectory } from '../lib/working-directory.js';
import {
  ADHOC_WORKFLOW_PERSONA_ID,
  buildAdhocWorkflowDocs,
  buildValidatorInstruction,
  containsHumanInTheLoop,
  extractDefinitionFromReport,
  validateAdhocWorkflowDefinition,
} from '../services/AdhocWorkflowService.js';
import { ConnectionService } from '../services/ConnectionService.js';
import { WorkflowService } from '../services/WorkflowService.js';
import { matchesAbility } from '../types/ability.js';
import type { ConnectionConfig } from '../types/connection.js';
import type { StateGraphConfig } from '../types/state-machine.js';

import { INLINE_REPORT_CAP, packageReport, runReport } from './workflow-report.js';
import { spawnWorkflowOnExecutor, type AnswerAsHuman } from './workflow-spawn.js';
import { providerRunsCommand, stateProviders } from './write-capability.js';

export { runReport };

export const ADHOC_WORKFLOW_TOOL_NAME = 'run_adhoc_workflow';

/** How much of the validator's review rides along when it changed nothing. */
const VALIDATOR_NOTE_CAP = 2_000;
/**
 * No tool-round cap: a review that checks every command a definition names
 * needs 60+ varied calls, and a cap threw the whole review away. The repeat
 * guard ends a loop on one call; a turn limit bounds the rest.
 */
const VALIDATOR_TURNS = 3;

/** The validator's veto: its reply opens with REFUSE (bold or not). */
const REFUSAL = /^\W*REFUSE\b/i;

export const SHOW_WORKFLOW_DOCS = 'showWorkflowDocs';

const DOCS_HINT = `The full format: call ${ADHOC_WORKFLOW_TOOL_NAME} with action "${SHOW_WORKFLOW_DOCS}".`;

export interface AdhocWorkflowToolContext {
  /** The caller's executor — the workflow runs on it (preferred path). */
  executor?: LLMExecutor;
  /** Working directory for the run and the validator persona. */
  workingDirectory?: string;
  /**
   * Forwarded to the child run so its progress reaches the caller's stream.
   * A function is called when the tool runs: a chat installs its relay after
   * its tools are built, so a relay taken at build time was the wrong one.
   */
  instrumentation?: Instrumentation | (() => Instrumentation | null | undefined);
  /** Require a `wfDescription` on the child's tool calls (narrated runs). */
  descriptiveMode?: boolean;
  /** Stand in for the human at HITL states; without one, HITL is refused. */
  answerAsHuman?: AnswerAsHuman;
  /** The connection a spawned workflow's parallel loops size from. */
  defaultConnection?: ConnectionConfig;
}

function fail(
  error: string,
  extra: Record<string, unknown> = {},
): string {
  return JSON.stringify({ ok: false, error, ...extra });
}

/**
 * The documentation for `showWorkflowDocs`, with the connections and
 * workflows a definition may name. Either list failing to load leaves it
 * out rather than failing the docs.
 */
async function workflowDocs(): Promise<string> {
  const [connections, workflows] = await Promise.all([
    ConnectionService.listConnections().catch(() => []),
    WorkflowService.listWorkflows().catch(() => []),
  ]);
  return buildAdhocWorkflowDocs({
    connections: connections.map((c) => ({ id: c.id, name: c.name, provider: c.provider, model: c.model })),
    workflows: workflows.map((w) => ({ id: w.id, description: w.config.description })),
  });
}

/**
 * What the validator is asked to review, in words: the workflow and what
 * each state is told to do. Guidelines are picked from this, not from the
 * validator's instruction, which is mostly the same format reference every
 * time and would match the same guidelines for every workflow.
 */
export function validatorSubject(config: StateGraphConfig): string {
  const lines = [
    `Review and repair an ad-hoc workflow definition before it runs: "${config.name}"` +
      (config.description?.trim() ? ` (${config.description.trim()})` : '') + '.',
  ];
  for (const state of config.states) {
    const parts = [state.description];
    if ('prompt' in state) parts.push(state.prompt);
    if (state.type === 'Decision' && state.decisionPrompt) parts.push(state.decisionPrompt);
    if (state.type === 'ParallelSubagents') parts.push(...state.agents.map((agent) => agent.prompt));
    const what = parts.join(' ').replace(/\s+/g, ' ').trim();
    lines.push(`- ${state.name} (${state.type})${what ? `: ${what}` : ''}`);
  }
  return lines.join('\n');
}

/**
 * What a definition would run on the host outside the tool permission gate,
 * as shell-like command lines: each `executable` provider's command, each
 * `harness` provider's tool, and `allowTrustedExpressions` (expressions with
 * full access to the server process).
 */
export function hostExecutions(config: StateGraphConfig): string[] {
  const commands: string[] = [];
  if (config.allowTrustedExpressions === true) {
    commands.push(`(trusted JavaScript expressions of workflow "${config.name}", run in the server process)`);
  }
  for (const state of config.states) {
    for (const provider of stateProviders(state as unknown as Record<string, unknown>)) {
      if (!providerRunsCommand(provider)) continue;
      const p = provider as { type: string; command?: unknown; args?: unknown; tool?: unknown };
      commands.push(p.type === 'executable'
        ? [p.command, ...(Array.isArray(p.args) ? p.args : [])].map(String).join(' ')
        : `(harness tool "${String(p.tool)}" in state "${state.name}")`);
    }
  }
  return commands;
}

/**
 * Why `config` may not run for this caller, or null. A definition that runs
 * commands on the host needs a caller that may run them itself: one with
 * `shell_exec`, whose permission settings allow each command.
 */
async function hostExecutionRefusal(config: StateGraphConfig, executor: LLMExecutor | undefined): Promise<string | null> {
  const commands = hostExecutions(config);
  if (commands.length === 0) return null;
  const shell = executor?.getTool?.('shell_exec');
  if (!shell) {
    return 'The definition runs code on the host outside the tool permission gate ' +
      `(${commands.join('; ')}), and this caller cannot run shell commands. Use SimpleTask states with ` +
      'the shell:exec ability instead, so each command goes through the tool permissions, or remove it.';
  }
  for (const [index, command] of commands.entries()) {
    const verdict = await authorizeToolCall(
      { id: `adhoc-host-${index}`, name: 'shell_exec', arguments: { command } }, shell, getToolAbortSignal());
    if (!verdict.allowed) {
      return `The permission settings refuse what the definition would run on the host (${command})` +
        (verdict.reason ? `: ${verdict.reason}` : '.');
    }
  }
  return null;
}

/**
 * Why a definition is not worth a workflow, or null: its only working state
 * runs commands on the caller's own model, and the caller has a shell. Chats
 * wrapped single commands this way, paying for a validator review and a second
 * model loop each time.
 */
export function singleCommandRefusal(config: StateGraphConfig, executor: Pick<LLMExecutor, 'getTool'> | undefined): string | null {
  if (!executor?.getTool?.('shell_exec')) return null;
  const working = config.states.filter((state) => state.type !== 'End');
  if (working.length !== 1 || !['SimpleTask', 'Operation', 'Decision'].includes(working[0].type)) return null;
  const state = working[0] as unknown as Record<string, unknown>;
  if (typeof state.connectionId === 'string' && state.connectionId.trim()) return null;
  const abilities = Array.isArray(state.abilities) ? state.abilities : [];
  const runsCommands = abilities.some((a) => typeof a === 'string' && matchesAbility('shell:exec', a))
    || stateProviders(state).some(providerRunsCommand);
  return runsCommands
    ? `This workflow is one state ("${String(state.name)}") that runs commands, and you have shell_exec yourself: call it directly. `
      + 'Use a workflow for a loop, a fan-out or several stages, or run_subagent to keep a long job out of your context.'
    : null;
}

/** The checks a definition must pass before it runs, before and after the validator repairs it. */
async function guardRails(config: StateGraphConfig, ctx: AdhocWorkflowToolContext): Promise<string | null> {
  if (containsHumanInTheLoop(config) && !ctx.answerAsHuman) {
    return 'The definition contains a HumanInTheLoop state, but an ad-hoc run has no human to answer ' +
      'it. Remove the HumanInTheLoop state (a Decision or a SimpleTask with an LLM-chosen ' +
      'transition is the ad-hoc equivalent), or run this as a registry workflow where the user ' +
      'can answer.';
  }
  return hostExecutionRefusal(config, ctx.executor);
}

export function createAdhocWorkflowTool(ctx: AdhocWorkflowToolContext = {}): Tool {
  return {
    name: ADHOC_WORKFLOW_TOOL_NAME,
    description:
      'Define a workflow INLINE and run it, after validation. Pass the complete StateGraphConfig as ' +
      '`definition` (an object, or a JSON string). The definition is checked first — every state\'s ' +
      'fields, graph reachability and termination (every path must reach an End state) — and then ' +
      'verified semantically by the ad-hoc-workflow-runner persona (abilities that exist, shell ' +
      'commands that are installed). Only a definition that passes both is run. Returns ' +
      '{ok:true,output:{__result}} with the End state\'s outputParams as the report, or ' +
      '{ok:false,error,issues} with what to fix. HumanInTheLoop states are refused (no human is ' +
      `present). Call with action "${SHOW_WORKFLOW_DOCS}" (no definition) for the full documentation — ` +
      'every state type\'s fields, transitions, providers, the abilities, connections and workflows ' +
      'available here, and a worked example; read it before writing anything beyond SimpleTask → End. ' +
      'To run several personas side by side, use run_subagents instead. To run a command, call shell_exec: ' +
      'a workflow whose only state runs commands is refused when you have a shell.',
    parameters: [
      {
        name: 'action',
        type: 'string',
        description:
          `"run" (the default) validates and runs \`definition\`. "${SHOW_WORKFLOW_DOCS}" returns the full ` +
          'workflow documentation and runs nothing.',
        required: false,
      },
      {
        name: 'definition',
        type: 'object',
        description:
          'The complete StateGraphConfig: {name, version: "1.0.0", initialState, inputParameters?, states:[…]}. ' +
          'Every state has type, name, description. A transition is {name, target}. SimpleTask: prompt, ' +
          'abilities ["file:read", …], transitions. Decision: mode "auto"|"manual", decisionProvider or ' +
          'decisionPrompt, transitions. Foreach: collectionProvider, iteratorParam, repeatTransition, ' +
          'finishTransition. Operation: prompt, requiredTransition, requiredParams, targetState. Subagent: ' +
          'workflowId, targetState. ParallelSubagents: agents [{label, prompt, outputKey, abilities?, ' +
          'connectionId?}], targetState — agents are prompts, not personas. End: outputParams ["name", …]. ' +
          `HumanInTheLoop is refused. Required unless action is "${SHOW_WORKFLOW_DOCS}".`,
        required: false,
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
      // Where the caller works now: fs_cwd may have moved it since the tool was built.
      const workingDirectory = getExplicitWorkingDirectory() ?? ctx.workingDirectory;
      try {
        const action = typeof args.action === 'string' && args.action.trim() ? args.action.trim() : 'run';
        if (action.toLowerCase() === SHOW_WORKFLOW_DOCS.toLowerCase()) return await workflowDocs();
        if (action !== 'run') {
          return fail(`Unknown action '${action}'. Use "run" (the default) or "${SHOW_WORKFLOW_DOCS}".`, { stage: 'parse' });
        }
        if (args.definition === undefined || args.definition === null || args.definition === '') {
          return fail(`\`definition\` is required to run a workflow. ${DOCS_HINT}`, { stage: 'parse' });
        }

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
            `The workflow definition is not valid:\n- ${staticResult.issues.join('\n- ')}\n\n${DOCS_HINT}`,
            { stage: 'static-validation', issues: staticResult.issues },
          );
        }
        let config = staticResult.config;

        // ---- 3. guard rails ---------------------------------------------------
        const refusal = singleCommandRefusal(config, ctx.executor) ?? await guardRails(config, ctx);
        if (refusal) return fail(refusal, { stage: 'static-validation' });

        // ---- 4. validator persona --------------------------------------------
        let validatedBy = 'static-checks';
        let validatorNote: string | undefined;
        const { runPersonaSubagent } = await import('./persona-subagent.js');
        const { getSubagentHost } = await import('../lib/subagent-host.js');
        const host = getSubagentHost();
        const { guidelineNotice, withGuidelines } = await import('./delegation-guidelines.js');
        const subject = validatorSubject(config);
        const guided = await withGuidelines(subject, host);
        const sub = await runPersonaSubagent({
          personaId: ADHOC_WORKFLOW_PERSONA_ID,
          // The box this run shows in: titled with what the workflow does.
          description: config.description?.trim() || getCallDescription() || `Workflow "${config.name}"`,
          instruction: buildValidatorInstruction(
            config, staticResult, workingDirectory, await workflowDocs(), guided.instruction.slice(subject.length),
          ),
          workingDirectory,
          host,
          maxTurns: VALIDATOR_TURNS,
          ...(guided.note ? { guidelinesNote: guidelineNotice(guided) } : {}),
        });
        if (!sub.ok) {
          // The persona could not run (missing, depth limit, no connection) or
          // did not finish its review within its budget. The static checks
          // DID run, so proceed — but say so.
          validatorNote =
            `Validator persona '${ADHOC_WORKFLOW_PERSONA_ID}' did not complete a review (${sub.error}); ` +
            'the definition ran on static validation only.';
        } else if (REFUSAL.test(sub.report)) {
          return fail(`The validator persona refused to run this definition:\n${sub.report.slice(0, INLINE_REPORT_CAP)}`, {
            stage: 'persona-validation',
          });
        } else {
          validatedBy = ADHOC_WORKFLOW_PERSONA_ID;
          const extracted = extractDefinitionFromReport(sub.report);
          if (!extracted) {
            // No block = no repairs: the definition runs as submitted. The
            // block was never a veto (an unsalvageable one came back unchanged
            // and ran); refusing on its absence refused a definition the
            // validator had just called sound, because it saw no reason to
            // repeat it.
            validatorNote =
              'The validator returned no revised definition, so the definition ran as submitted. Its review: ' +
              sub.report.slice(0, VALIDATOR_NOTE_CAP);
          } else {
            const recheck = validateAdhocWorkflowDefinition(extracted);
            if (!recheck.ok || !recheck.config) {
              return fail(
                'The validator persona returned a definition that still fails validation:\n- ' +
                  `${recheck.issues.join('\n- ')}`,
                { stage: 'persona-validation', issues: recheck.issues },
              );
            }
            const repairedRefusal = await guardRails(recheck.config, ctx);
            if (repairedRefusal) {
              return fail(`The validator persona's repaired definition cannot run: ${repairedRefusal}`, { stage: 'persona-validation' });
            }
            config = recheck.config;
          }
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

        // Stop means stop: the tool call's abort signal must end the spawned run.
        // The chat's interrupt aborts this tool call's signal and its own executor,
        // but it never reaches the state machine spawned here — without this the
        // run keeps looping after Stop, every tool call failing with the interrupt
        // reason while the model is still called.
        const toolSignal = getToolAbortSignal();
        const result = await spawnWorkflowOnExecutor(executor, config, inputs, {
          instrumentation: typeof ctx.instrumentation === 'function' ? ctx.instrumentation() ?? undefined : ctx.instrumentation,
          workingDirectory,
          descriptiveMode: ctx.descriptiveMode,
          answerAsHuman: ctx.answerAsHuman,
          defaultConnection: ctx.defaultConnection,
          // The definition is the whole brief: its states must not see the chat.
          freshHistory: true,
          registerChild: (child) => {
            if (!toolSignal) return () => {};
            const onAbort = () => {
              try {
                child.requestInterrupt(toolAbortReason(toolSignal));
              } catch {
                /* best-effort */
              }
            };
            if (toolSignal.aborted) {
              onAbort();
              return () => {};
            }
            toolSignal.addEventListener('abort', onAbort, { once: true });
            return () => toolSignal.removeEventListener('abort', onAbort);
          },
        });

        if (!result.ok) {
          return fail(result.error ?? 'The workflow run failed.', {
            stage: 'run',
            validatedBy,
          });
        }

        const { __result, ...saved } = packageReport(runReport(result.output), 'adhoc-workflow', workingDirectory, args.save_report_to);
        return JSON.stringify({
          ok: true,
          output: {
            __result,
            workflow: config.name,
            validatedBy,
            ...(validatorNote ? { validatorNote } : {}),
            ...(staticResult.warnings.length > 0 ? { warnings: staticResult.warnings } : {}),
            ...saved,
          },
        });
      } catch (err) {
        return fail(err instanceof Error ? err.message : String(err), { stage: 'internal' });
      }
    },
  };
}
