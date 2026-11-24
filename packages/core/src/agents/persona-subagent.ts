/**
 * Run a persona as a subagent.
 *
 * The caller supplies an instruction; this module builds a fresh executor
 * from the persona's own connection, gives it the persona's tools plus a
 * `finalize` tool, and then acts as that agent's *user* — feeding it turns
 * until it calls `finalize` (or gives up). The report comes back to the
 * calling tool.
 *
 * Shape follows the two existing precedents rather than inventing a third:
 *  - the terminator-tool pattern from {@link ./DelegatingAgent} (a closure
 *    flag flipped by a tool, checked after each turn), and
 *  - the never-throw, JSON-result contract from {@link ./workflow-delegate}
 *    — a failed subagent must come back as data the calling model can read
 *    and react to, not as an exception that kills the parent's turn.
 *
 * The child always gets its OWN executor. Sharing the parent's would mean
 * the snapshot/restore bookkeeping `workflow-spawn` has to do, and would
 * pin the child to the parent's model — the whole point of a persona is
 * that it carries its own.
 */
import { randomUUID } from 'node:crypto';

import type BaseLLMExecutor from '../classes/BaseLLMExecutor.js';
import type { LLMExecutor, Tool } from '../classes/LLMExecutor.js';
import { MCPClientWrapper } from '../classes/MCPClientWrapper.js';
import { getCallDescription } from '../lib/call-description.js';
import {
  InstrumentationEventType,
  type Instrumentation,
  type InstrumentationEvent,
} from '../lib/instrumentation.js';
import { describeCompaction, describeToolSpill } from '../lib/run-notices.js';
import {
  childHost,
  MAX_SUBAGENT_DEPTH,
  runWithSubagentHost,
  type SubagentHost,
  type SubagentNotice,
} from '../lib/subagent-host.js';
import { ToolCallEventCorrelator } from '../lib/ToolCallEventCorrelator.js';
import { runWithWorkingDirectory } from '../lib/working-directory.js';
import { ARTIFACT_READ_TOOL_NAMES, createArtifactsTools } from '../plugins/builtin/artifacts/index.js';
import { createDeliverablesTools, DELIVERABLE_LIST_TOOL_NAME } from '../plugins/builtin/deliverables/index.js';
import { createHardwareQueueTool } from '../plugins/builtin/hardware-queue/index.js';
import { appendKnowledgeContext, type KnowledgeScopeContext } from '../plugins/builtin/knowledge-base/index.js';
import { runWithSkillContext, SkillContext } from '../plugins/builtin/knowledge-base/skills-context.js';
import { appendProjectContext } from '../plugins/builtin/project-notes/index.js';
import { createRulesTools } from '../plugins/builtin/rules/index.js';
import { getNativePluginLoader } from '../plugins/NativePluginLoader.js';
import { AgentConnectionError, ConnectionInactiveError, ConnectionService } from '../services/ConnectionService.js';
import { PersonaService, type PersonaConfig } from '../services/PersonaService.js';
import { appendRules } from '../services/rules.js';
import {
  assignDelegate, createHostedTodoTools, getTodoHost, getTodoRun, releaseDelegateWork, runWithTodoRun, todoDigestFor,
  todoProtocolSection, trackTodoRun, withTodoDigest, type TodoRun,
} from '../services/todo/host.js';
import { WorkflowService } from '../services/WorkflowService.js';
import { getWorkspaceRegistry, getWorkspaceScope } from '../services/workspace/index.js';
import { isAgentProvider, isConnectionActive, type ConnectionConfig } from '../types/connection.js';

import { createAdhocWorkflowTool } from './adhoc-workflow-tool.js';
import { wrapToolForDescriptive } from './descriptive-tool.js';
import { makeExecutorAnswerer } from './human-answerer.js';
import type { AnswerAsHuman } from './workflow-spawn.js';
import { createWorkflowTools, type WorkflowToolSpec } from './workflow-tools.js';

const MAX_TRANSIENT_RECOVERIES = 2;

export type SubagentResult =
  | { ok: true; persona: string; report: string; turns: number }
  | { ok: false; persona: string; error: string; partial?: string; turns: number };

export interface RunPersonaSubagentOptions {
  personaId: string;
  instruction: string;
  /**
   * What this delegation is for, in a line — the title of its box in the
   * transcript. Defaults to the description of the tool call that started it
   * (`run_subagent`'s wfDescription); '' for none.
   */
  description?: string;
  /** Absolute project directory the child's file/shell tools operate in. */
  workingDirectory?: string;
  host?: SubagentHost;
  /**
   * Require a `wfDescription` on the child's tool calls. Defaults to the
   * host's setting, then to on — a delegated run is the stretch of transcript
   * a reader has least context for, so it is the last place bare tool names
   * help.
   */
  descriptiveMode?: boolean;
  /** Optional embedding/test bound on completed model turns, never tool calls. */
  maxTurns?: number;
  /**
   * Optional bound on automatic tool rounds across the whole run, for a role
   * that has no business with hundreds (the ad-hoc workflow validator). Past
   * it the agent may still call `finalize` / `give_up`.
   */
  maxToolRounds?: number;
  /**
   * Run without the power to change the working tree: no file writes or
   * edits, no shell, no symbol rewrites, no project-notes writes, no further
   * delegation, and no workflow whose states could do any of those. Reading,
   * web access and knowledge-base writes remain. Set for assignments run
   * side by side (`run_subagents`), which share one working directory — two
   * of them editing it at once is the one conflict nothing downstream could
   * sort out.
   */
  readOnly?: boolean;
  /**
   * What the delegating side added to the instruction from the knowledge
   * base's guidelines, shown in the run's box right after it opens.
   */
  guidelinesNote?: SubagentNotice;
  /**
   * The existing TODO element (id or exact title) this assignment carries
   * out. It becomes the run's assignment element; without it one is added
   * for the run. Either way the run may write only inside that element.
   */
  todo?: string;
}

/** Native tools a read-only run does not get: each changes the tree, or delegates to something that could. */
export const READ_ONLY_DENIED_TOOLS = new Set([
  'fs_write',
  'fs_edit',
  'shell_exec',
  'replace_symbol',
  'notes_append',
  'notes_set_section',
  'run_subagent',
  'run_subagents',
]);

/** Abilities that let a workflow change the tree; a read-only run cannot run a workflow granting any. */
const WRITE_ABILITIES = new Set(['file:write', 'file:edit', 'file:*', 'shell:exec', 'shell:*', 'file:structured_write', 'skill:delegate']);

/** Whether any state of `config` (or a parallel agent inside one) is granted a write ability. */
export function workflowCanWrite(config: { states: Array<Record<string, unknown>> }): boolean {
  const grants = (abilities: unknown) =>
    Array.isArray(abilities) && abilities.some((a) => typeof a === 'string' && WRITE_ABILITIES.has(a));
  return config.states.some(
    (state) =>
      grants(state.abilities) ||
      (Array.isArray(state.agents) && (state.agents as Array<Record<string, unknown>>).some((agent) => grants(agent.abilities))),
  );
}

/**
 * The connection a persona runs on — its own, or the default when it names
 * none — for callers that need to know its limits before running it (a
 * parallel delegation sizes itself by `maxParallel`). `null` when neither
 * resolves.
 */
export async function personaConnection(personaId: string): Promise<ConnectionConfig | null> {
  const persona = await PersonaService.getPersona(personaId).catch(() => null);
  if (!persona) return null;
  return (await connectionFor(persona.connectionId)).connection;
}

/**
 * The connection a persona runs on: its own, else the default. A deactivated
 * own connection gives way to an active default (`replaced` names it): a
 * connection out of credit is deactivated, and every persona pinned to it
 * must not stop working with it. One pinned to a CLI connection (Claude Code,
 * Codex), which cannot build an executor, gives way the same way.
 */
async function connectionFor(own: string | undefined): Promise<{ id?: string; connection: ConnectionConfig | null; replaced?: string; replacedWhy?: 'inactive' | 'agent' }> {
  // A blank connectionId (e.g. the portable reference personas ship with "")
  // means "use the default" — treat empty/whitespace as absent, not as a value
  // (`??` would let "" win and skip the default-connection fallback).
  const ownId = own?.trim();
  const defaultId = await ConnectionService.getDefaultExecutorConnectionId();
  const id = ownId || defaultId;
  if (!id) return { connection: null };
  const connection = ((await ConnectionService.getConnection(id)) as ConnectionConfig | null) ?? null;
  if (connection && (!isConnectionActive(connection) || isAgentProvider(connection.provider)) && ownId && defaultId && defaultId !== ownId) {
    const fallback = ((await ConnectionService.getConnection(defaultId).catch(() => null)) as ConnectionConfig | null) ?? null;
    if (fallback && isConnectionActive(fallback)) return { id: defaultId, connection: fallback, replaced: connection.name || connection.id, replacedWhy: isAgentProvider(connection.provider) ? 'agent' : 'inactive' };
  }
  return { id, connection };
}

/** Prefixed to a read-only run's instruction, so the model plans for what it cannot do. */
const READ_ONLY_PREFACE =
  'This assignment runs read-only, alongside other assignments working in the same directory: you ' +
  'cannot modify files, run shell commands, or delegate to personas. Investigate with the read and search ' +
  'tools (a Codex / Claude Code agent with access "read-only" is fine too); recording knowledge-base entries ' +
  'is allowed. Anything that should change goes into your report as a recommendation.';

/** One workflow a persona can run inline, summarised for the catalogue. */
export interface SubagentWorkflowSummary {
  id: string;
  name: string;
  description?: string;
}

/**
 * A persona a caller is allowed to spawn, with enough of its capabilities
 * that the caller can pick the right one WITHOUT spawning it to find out. A
 * persona is more than its one-line description: an Orchestrator that cannot
 * see that Coder++ runs the coding council will just tell it to "write the
 * code", never knowing the sophisticated path existed.
 */
export interface SubagentCatalogueEntry {
  id: string;
  name: string;
  description?: string;
  /** Native plugin ids the persona carries — the kinds of tools it has. */
  plugins?: string[];
  /** Workflows it can run inline, resolved to their names and descriptions. */
  workflows?: SubagentWorkflowSummary[];
}

/**
 * Personas spawnable from the current host: everything on disk, minus the
 * caller itself, intersected with the host's allow-list when it has one.
 * Each entry carries the persona's capabilities (plugins + resolved workflow
 * summaries) so a caller can choose without a probe spawn.
 */
export async function listSpawnablePersonas(
  host: SubagentHost | undefined,
): Promise<SubagentCatalogueEntry[]> {
  if (host?.allowed && host.allowed.length === 0) return [];
  let personas: PersonaConfig[];
  try {
    personas = await PersonaService.listPersonas();
  } catch {
    return [];
  }
  const spawnable = personas
    .filter((p) => p.id !== host?.selfPersonaId)
    .filter((p) => !host?.allowed || host.allowed.includes(p.id));

  return Promise.all(spawnable.map((p) => describePersona(p)));
}

/** Build a catalogue entry, resolving each declared workflow to its summary. */
async function describePersona(persona: PersonaConfig): Promise<SubagentCatalogueEntry> {
  const workflowSpecs = persona.workflows ?? [];
  const workflows: SubagentWorkflowSummary[] = [];
  for (const spec of workflowSpecs) {
    if (!spec?.workflowId) continue;
    let config: Awaited<ReturnType<typeof WorkflowService.getWorkflow>> = null;
    try {
      config = await WorkflowService.getWorkflow(spec.workflowId);
    } catch {
      /* a missing workflow file must not sink the whole catalogue */
    }
    workflows.push({
      id: spec.workflowId,
      name: config?.name ?? spec.workflowId,
      description: config?.description,
    });
  }
  return {
    id: persona.id,
    name: persona.name,
    description: persona.description,
    plugins: persona.nativePlugins?.length ? [...persona.nativePlugins] : undefined,
    workflows: workflows.length ? workflows : undefined,
  };
}

export async function runPersonaSubagent(
  options: RunPersonaSubagentOptions,
): Promise<SubagentResult> {
  const { personaId, instruction } = options;
  const runId = randomUUID();
  const host = options.host;
  const maxTurns = normaliseTurnLimit(options.maxTurns);

  if ((host?.depth ?? 0) >= MAX_SUBAGENT_DEPTH) {
    return {
      ok: false,
      persona: personaId,
      error: `Subagent nesting limit (${MAX_SUBAGENT_DEPTH}) reached; refusing to spawn another level.`,
      turns: 0,
    };
  }

  const persona = await PersonaService.getPersona(personaId);
  if (!persona) {
    return { ok: false, persona: personaId, error: `No persona with id '${personaId}'.`, turns: 0 };
  }

  const basePrompt = await PersonaService.getPersonaSystemPrompt(personaId);
  if (!basePrompt?.trim()) {
    return {
      ok: false,
      persona: personaId,
      error: `Persona '${personaId}' has no usable system prompt. Check its systemPrompt or promptFile configuration.`,
      turns: 0,
    };
  }

  const resolved = await connectionFor(persona.connectionId);
  const connectionId = resolved.id;
  if (!connectionId) {
    return {
      ok: false,
      persona: personaId,
      error: `Persona '${personaId}' has no connectionId and no default connection is configured.`,
      turns: 0,
    };
  }
  const connection = resolved.connection;
  if (!connection) {
    return {
      ok: false,
      persona: personaId,
      error: `Persona '${personaId}' references connection '${connectionId}', which does not exist.`,
      turns: 0,
    };
  }
  if (!isConnectionActive(connection)) {
    return { ok: false, persona: personaId, error: new ConnectionInactiveError(connection).message, turns: 0 };
  }
  if (isAgentProvider(connection.provider)) {
    return { ok: false, persona: personaId, error: new AgentConnectionError(connection).message, turns: 0 };
  }

  // Its place in the caller's TODO: the assignment element and the binding
  // that confines this run to it are written, in one transaction, before the
  // run exists. With no element (the write was refused) the run starts with
  // no binding, and the store refuses every write it attempts.
  const todoCaller = getTodoHost() ? getTodoRun() : undefined;
  let todoRun: TodoRun | undefined;
  let todoNotice: string | undefined;
  if (todoCaller) {
    const assigned = await assignDelegate({
      caller: todoCaller, runId, actorId: `persona:${personaId}`, label: persona.name,
      titles: [options.description, getCallDescription(), instruction], details: instruction, element: options.todo,
    });
    if (options.todo && !assigned.element) {
      return { ok: false, persona: personaId, error: `todo: ${assigned.error ?? 'that element could not be assigned.'}`, turns: 0 };
    }
    todoRun = assigned.run;
    if (!assigned.element) todoNotice = `No TODO element could be assigned to this run (${assigned.error ?? 'unknown reason'}): it can read the TODO, not write it.`;
  }

  // Built inside the try below: a connection that cannot give an executor fails
  // this run with a result, where a rejection took a whole run_subagents batch with it.
  let executor!: BaseLLMExecutor;

  // Terminator state, flipped from inside the `finalize` tool.
  let finalized = false;
  let report: string | undefined;
  let failure: string | undefined;

  let mcpClient: MCPClientWrapper | undefined;
  let unregisterCancel: (() => void) | undefined;
  // A second executor on the same connection, spun up only if a delegated
  // workflow raises a HumanInTheLoop: it answers on the subagent's behalf while
  // the subagent's own executor is blocked awaiting the workflow tool result.
  let answererExecutor: BaseLLMExecutor | undefined;
  const workflowChildren = new Set<{ requestInterrupt: (reason?: string) => void }>();
  let turns = 0;
  const skills = new SkillContext();
  // Alive from here to the end of the run: an element it left in progress is
  // not stale while it works.
  const releaseTodoRun = trackTodoRun(runId);

  // The subagent's own tools narrate like everything else. The workflow path
  // already wraps inside StateMachineAgent; nothing wrapped a persona
  // subagent's direct tools, which is why a delegated reviewer's fs_read
  // showed up bare next to the parent's narrated calls. Declared at function
  // scope (not inside the try) so attachPersonaTools — a sibling declared
  // after the finally — can see it too.
  const descriptive = options.descriptiveMode ?? options.host?.descriptiveMode ?? true;
  const wrap = (t: Tool): Tool => (descriptive ? wrapToolForDescriptive(t) : t);

  try {
    executor = (await ConnectionService.createExecutor(connection)) as BaseLLMExecutor;
    // Stamps every event this executor emits, which is what lets the parent
    // attribute interleaved child activity to the right subagent.
    trySetName(executor, `subagent:${persona.name}`);

    // The user's rules come before the project's notes and AGENTS.md, as in a
    // chat; a subagent runs in its parent's project (the inherited scope).
    // A delegate gets the short TODO protocol here; its element and the digest
    // go with the assignment (they change, and the system prompt is cached).
    const protocolPrompt = appendRules(
      `${basePrompt}\n\n${SUBAGENT_PROTOCOL}${todoRun ? `\n\n${todoProtocolSection(true)}` : ''}`, getWorkspaceScope()?.projectId).prompt;
    const systemPrompt = options.workingDirectory
      ? appendProjectContext(protocolPrompt, options.workingDirectory).prompt
      : protocolPrompt;
    executor.setSystemPrompt(systemPrompt);

    await attachPersonaTools(executor, persona, host, personaId, runId);
    // The knowledge-base protocol rides the system prompt of every persona
    // that carries the plugin's tools: query before relying on how something
    // behaves, record what was learned after.
    if (executor.listTools().some((t) => t.name === 'kb_query')) {
      // A subagent runs inside its parent's turn, so it inherits the parent's
      // project and task through the async scope context. Its prompt has to
      // name them: the scope of what it records is a choice it makes, and a
      // model cannot choose 'project' without knowing which project it is in.
      // One that can read the base but not write to it (the ad-hoc workflow
      // validator) gets only the reading half of the protocol.
      const readOnly = !executor.listTools().some((t) => t.name === 'kb_add');
      executor.setSystemPrompt(
        appendKnowledgeContext(executor.getSystemPrompt() ?? systemPrompt, describeWorkspaceScope(), { readOnly }).prompt,
      );
    }

    // Flip the terminator flag AND interrupt the executor. `execute()` runs
    // its own auto-perform loop (below), which only ends when the model stops
    // emitting tool calls. Both terminators END THE TURN (`endsTurn`): the
    // executor answers the batch they were in and returns without asking the
    // model for a follow-up, so `execute()` unwinds right after the first
    // finalize and the loop below sees `finalized`. (This used to be done by
    // interrupting the executor from inside the tool, which still let one
    // more request leave for the provider before the abort caught up.)
    executor.addTool(wrap(makeFinalizeTool(() => {
      finalized = true;
    }, (value) => {
      report = value;
    })));
    executor.addTool(wrap(makeGiveUpTool(() => {
      finalized = true;
    }, (value) => {
      failure = value;
    })));
    executor.setAutoPerformTool(true);
    // A subagent's tool use is bounded by cancellation, provider context,
    // workflow maxIterations and the repeat-loop guard—not an arbitrary call
    // count. A reviewer can legitimately need hundreds of calls in one turn.
    executor.setAutoToolRoundLimit(options.maxToolRounds ?? null);

    // Kept so it can be re-applied each turn: a delegated workflow swaps the
    // executor's instrumentation to its own for the duration of the run (and
    // does not restore it), so without re-setting, the subagent's turns AFTER
    // a workflow would stream through the wrong sink.
    const bridge = host ? bridgeInstrumentation(host, personaId, runId) : null;
    if (host && bridge) {
      executor.setInstrumentation(bridge);
      unregisterCancel = host.registerCancel?.(() => {
        const reason = 'The parent session was interrupted.';
        executor.interrupt(reason);
        answererExecutor?.interrupt(reason);
        for (const child of workflowChildren) child.requestInterrupt(reason);
      });
      const description = options.description ?? getCallDescription();
      host.emit({
        kind: 'started',
        runId,
        personaId,
        personaName: persona.name,
        instruction,
        ...(description ? { description } : {}),
      });
      if (options.guidelinesNote) {
        host.emit({ kind: 'progress', runId, personaId, phase: 'notice', ...options.guidelinesNote });
      }
      if (todoNotice) host.emit({ kind: 'progress', runId, personaId, phase: 'notice', message: todoNotice });
      if (resolved.replaced) {
        host.emit({
          kind: 'progress', runId, personaId, phase: 'notice',
          message: resolved.replacedWhy === 'agent'
            ? `Its connection '${resolved.replaced}' runs a CLI and cannot run a persona; it runs on the default connection '${connection.name || connection.id}'.`
            : `Its connection '${resolved.replaced}' is deactivated; it runs on the default connection '${connection.name || connection.id}'.`,
        });
      }
    }

    // The child runs with its own host (one level deeper) so that if it in
    // turn has the `subagents` plugin, its children are still bounded and
    // still stream to the same session.
    const nested = childHost(host, personaId, persona.allowedSubagents, { readOnly: options.readOnly });
    // This persona's own delegations choose their guidelines with its own model.
    if (executor.requestOneShot) nested.askModel = executor.requestOneShot.bind(executor);

    await skills.prepare(instruction, { visibleTo: getWorkspaceScope(), workingDirectory: options.workingDirectory,
      notice: (message) => host?.emit({ kind: 'progress', runId, personaId, phase: 'notice', message }),
    });
    executor.setSystemPrompt(appendKnowledgeContext(executor.getSystemPrompt() ?? systemPrompt, describeWorkspaceScope(),
      { protocol: false, skills: skills.section }).prompt);
    const result = await runWithTodoRun(todoRun, () => runWithSkillContext(skills, () => runWithWorkingDirectory(options.workingDirectory, () =>
      runWithSubagentHost(nested, async (): Promise<SubagentResult> => {
        let prompt = options.readOnly ? `${READ_ONLY_PREFACE}\n\n${instruction}` : instruction;
        let lastContent = '';
        let transientRecoveries = 0;
        let loopStops = 0;

        while (maxTurns === null || turns < maxTurns) {
          turns++;
          let loopGuardStopped: string | undefined;
          // Restore the subagent's own event sink: a workflow tool run in the
          // previous turn leaves the executor pointed at the workflow's
          // instrumentation (see `bridge` above).
          if (bridge) executor.setInstrumentation(bridge);
          try {
            const streamingStartedAt = Date.now();
            let lastHeartbeat = streamingStartedAt;
            const response = await executor.executeStreaming(withTodoDigest(prompt, await todoDigestFor(todoRun)), () => {
              const now = Date.now();
              if (host && now - lastHeartbeat >= 30_000) {
                lastHeartbeat = now;
                host.emit({
                  kind: 'progress',
                  runId,
                  personaId,
                  phase: 'streaming',
                  elapsedMs: now - streamingStartedAt,
                  message: `Model is still generating (${Math.round((now - streamingStartedAt) / 1000)}s).`,
                });
              }
            });
            lastContent = response.content ?? lastContent;
            loopGuardStopped = response.loopGuardStopped;
            // A plain executor turn emits no AgentMessage (only the workflow
            // state machine does), so the bridge never sees the subagent's OWN
            // message or reasoning. Forward it explicitly — this is what makes
            // the subagent's thinking visible, not just the top-level agent's.
            if (host && (response.content?.trim() || response.thinking?.trim())) {
              host.emit({
                kind: 'message',
                runId,
                personaId,
                content: response.content ?? '',
                thinking: response.thinking,
              });
            }
          } catch (err) {
            // finalize/give_up interrupt the executor to break out of its
            // auto-perform loop; on streaming/completion providers that
            // surfaces here as a thrown "aborted". When we asked for that
            // stop (finalized), it is the expected clean finish, not a
            // failure — fall through to deliver the report. Any other throw
            // (a real cancel, a provider error) still propagates.
            if (
              !finalized &&
              !executor.isExecutionInterrupted() &&
              transientRecoveries < MAX_TRANSIENT_RECOVERIES &&
              isTransientProviderFailure(err)
            ) {
              transientRecoveries++;
              const message = err instanceof Error ? err.message : String(err);
              host?.emit({
                kind: 'progress',
                runId,
                personaId,
                phase: 'retry',
                message:
                  `Provider request failed (${message}); continuing from preserved tool history ` +
                  `(recovery ${transientRecoveries}/${MAX_TRANSIENT_RECOVERIES}).`,
              });
              prompt =
                'The provider timed out, but your prior tool results are preserved. Continue the ' +
                'assignment from that evidence. Do not repeat completed work; finalize when done.';
              continue;
            }
            if (!finalized) throw err;
          }

          if (finalized) break;
          if (executor.isExecutionInterrupted()) {
            return {
              ok: false,
              persona: personaId,
              error: executor.getInterruptReason() ?? 'Interrupted.',
              partial: lastContent,
              turns,
            };
          }
          // The loop guard ended the turn. Nudging it to continue sent it
          // straight back into the loop, for ever (one validator: 55 minutes),
          // so it gets one turn to finish, and a second stop ends the run.
          if (loopGuardStopped) {
            loopStops++;
            if (loopStops >= 2) {
              return {
                ok: false,
                persona: personaId,
                error: `Stopped: it kept calling \`${loopGuardStopped}\` with the same arguments after the loop guard ended its turn.`,
                partial: lastContent,
                turns,
              };
            }
            prompt = loopStopNudge(loopGuardStopped);
            continue;
          }
          // We are this agent's user: nudge rather than answer, so it keeps
          // driving itself toward finalize instead of waiting on us.
          prompt = CONTINUE_NUDGE;
        }

        if (failure !== undefined) {
          return { ok: false, persona: personaId, error: failure, partial: lastContent, turns };
        }
        if (!finalized) {
          return {
            ok: false,
            persona: personaId,
            error: `Subagent did not call finalize within ${maxTurns ?? turns} turns.`,
            partial: lastContent,
            turns,
          };
        }
        // `report` is optional on finalize, so an agent may end with nothing
        // but its closing message — use that rather than returning a blank.
        const delivered = report && report.trim() ? report : lastContent;
        return { ok: true, persona: personaId, report: delivered, turns };
      }),
    )));

    host?.emit(
      result.ok
        ? { kind: 'finished', runId, personaId, ok: true, report: result.report }
        : { kind: 'finished', runId, personaId, ok: false, error: result.error },
    );
    return result;
  } catch (err) {
    const message = err instanceof Error ? err.message : String(err);
    host?.emit({ kind: 'finished', runId, personaId, ok: false, error: message });
    return { ok: false, persona: personaId, error: message, turns };
  } finally {
    await skills.dispose().catch(() => {});
    // What it left in progress goes back to planned with a note, so its
    // caller can settle it; then the run no longer counts as alive.
    await releaseDelegateWork(todoRun, `${persona.name} ended with this still in progress.`);
    releaseTodoRun();
    unregisterCancel?.();
    try {
      executor?.setInstrumentation(null);
    } catch {
      /* not all executors accept a null instrumentation */
    }
    executor?.clearTools();
    try {
      answererExecutor?.clearTools();
    } catch {
      /* the answerer holds no tools, but never let cleanup throw */
    }
    if (mcpClient) {
      try {
        await mcpClient.close();
      } catch {
        /* best effort — a stuck MCP child must not fail the subagent */
      }
    }
  }

  /** Attach the persona's MCP servers and native plugins to `executor`. */
  async function attachPersonaTools(
    target: LLMExecutor,
    config: PersonaConfig,
    parentHost: SubagentHost | undefined,
    selfId: string,
    runId: string,
  ): Promise<void> {
    const servers = config.mcpServers ?? [];
    if (servers.length > 0) {
      try {
        mcpClient = new MCPClientWrapper(servers);
        await mcpClient.initializeClients();
        for (const server of servers) {
          for (const tool of mcpClient.getToolsForServer(server) ?? []) {
            addUnlessShadowed(target, wrap(tool));
          }
        }
      } catch (err) {
        console.warn(`[persona-subagent] MCP setup failed for '${selfId}':`, err);
      }
    }

    const plugins = config.nativePlugins ?? [];
    const allowedNativeTools = config.allowedNativeTools
      ? new Set(config.allowedNativeTools)
      : null;
    if (plugins.length > 0) {
      try {
        const loader = await getNativePluginLoader();
        const atLimit = (parentHost?.depth ?? 0) + 1 >= MAX_SUBAGENT_DEPTH;
        for (const name of plugins) {
          // A subagent at the nesting limit gets everything except the
          // ability to spawn more — better than handing it a tool that can
          // only ever refuse.
          if (name === 'subagents' && atLimit) continue;
          for (const tool of loader.getToolsForPlugin(name) ?? []) {
            if (allowedNativeTools && !allowedNativeTools.has(tool.name)) continue;
            if (options.readOnly && READ_ONLY_DENIED_TOOLS.has(tool.name)) continue;
            addUnlessShadowed(target, wrap(tool));
          }
        }
      } catch (err) {
        console.warn(`[persona-subagent] native plugin setup failed for '${selfId}':`, err);
      }
    }

    // A persona's declared workflows are as much a part of what it is as its
    // plugins — Coder++ IS "the coder that runs the coding council". The chat
    // path wires these via createWorkflowTools; without the same wiring here a
    // persona spawned as a subagent silently loses its workflow tools and
    // falls back to plain calls. There is no server ChatWorkflowRunner in
    // core, so the tools take the in-process `spawnWorkflowOnExecutor`
    // fallback: the workflow runs on the subagent's OWN executor (its model),
    // which is exactly right for a persona acting on its own behalf.
    // Stand in for the human at any HITL the workflow raises: a one-shot
    // inference on a fresh executor from THIS persona's connection (the
    // subagent's own model), seeded by workflow-spawn with the calling
    // transcript and the workflow's latest output. Lazily created — most
    // workflows never hit a HITL — and reused across prompts. Shared by the
    // persona's workflow tools and the ad-hoc workflow tool below.
    let answerAsHuman: AnswerAsHuman | undefined;
    const workflows = config.workflows ?? [];
    if (workflows.length > 0) {
      try {
        const specs: WorkflowToolSpec[] = [];
        for (const wf of workflows) {
          if (!wf?.workflowId) continue;
          const wfConfig = await WorkflowService.getWorkflow(wf.workflowId);
          if (!wfConfig) {
            console.warn(
              `[persona-subagent] workflow '${wf.workflowId}' for '${selfId}' not found; skipping.`,
            );
            continue;
          }
          if (options.readOnly && workflowCanWrite(wfConfig as unknown as { states: Array<Record<string, unknown>> })) continue;
          const pinnedParams = { ...(wf.pinnedParams ?? {}) };
          for (const param of wfConfig.inputParameters ?? []) {
            if (
              param.type === 'connection' &&
              typeof pinnedParams[param.name] === 'string' &&
              !(pinnedParams[param.name] as string).trim()
            ) {
              pinnedParams[param.name] = connectionId;
            }
          }
          specs.push({ workflowId: wf.workflowId, config: wfConfig, pinnedParams });
        }
        // Stand in for the human at any HITL the workflow raises: a one-shot
        // inference on a fresh executor from THIS persona's connection (the
        // subagent's own model), seeded by workflow-spawn with the calling
        // transcript and the workflow's latest output. Lazily created — most
        // workflows never hit a HITL — and reused across prompts.
        answerAsHuman = makeExecutorAnswerer(async (systemPrompt, userPrompt) => {
          if (!connection) throw new Error('No connection available to answer the workflow prompt.');
          if (!answererExecutor) {
            answererExecutor = (await ConnectionService.createExecutor(connection)) as BaseLLMExecutor;
            trySetName(answererExecutor, `subagent:${config.name}:human`);
          }
          answererExecutor.setSystemPrompt(systemPrompt);
          answererExecutor.clearMessages();
          const res = await answererExecutor.execute(userPrompt);
          return res.content ?? '';
        });
        // Forward the workflow's INTERNALS to the host so a delegated council
        // (potentially hundreds of steps) is no longer a black box: its state
        // agents' messages + reasoning, tool calls, and transitions stream up,
        // each attributed to the role that produced it. The workflow swaps this
        // onto the executor for the duration of its run, so there is no
        // double-forwarding with the subagent's own bridge.
        for (const tool of createWorkflowTools(specs, {
          executor: target,
          workingDirectory: options.workingDirectory,
          descriptiveMode: descriptive,
          answerAsHuman,
          instrumentation: parentHost ? makeWorkflowHostBridge(parentHost, selfId, runId) : undefined,
          registerWorkflowChild: (child) => {
            workflowChildren.add(child);
            return () => workflowChildren.delete(child);
          },
          // The persona's own connection: what the workflow's states default
          // to, and what a parallel loop sizes its batches from.
          defaultConnection: connection ?? undefined,
        })) {
          addUnlessShadowed(target, wrap(tool));
        }
      } catch (err) {
        console.warn(`[persona-subagent] workflow setup failed for '${selfId}':`, err);
      }
    }

    // The ad-hoc workflow runner: define a workflow inline, have it validated
    // (static checks + the adhoc-workflow-runner persona) and run it. Skipped
    // for read-only runs — a workflow's states can shell out, the same reason
    // the persona-workflow block above skips writing workflows. Runs on the
    // subagent's OWN executor, with the same HITL answerer its workflows use.
    if (!options.readOnly) {
      addUnlessShadowed(
        target,
        wrap(
          createAdhocWorkflowTool({
            executor: target,
            workingDirectory: options.workingDirectory,
            descriptiveMode: descriptive,
            answerAsHuman,
            instrumentation: parentHost ? makeWorkflowHostBridge(parentHost, selfId, runId) : undefined,
            defaultConnection: connection ?? undefined,
          }),
        ),
      );
    }

    // The TODO tools, whatever the persona's plugin list or curated tool list
    // says: an installed persona still names the retired task list. They act
    // for the run named above, so this run writes only inside its assignment.
    // A read-only run keeps them: read-only is about the working tree. Only
    // where a host runs a store for them.
    for (const tool of getTodoHost() ? createHostedTodoTools() : []) addUnlessShadowed(target, wrap(tool));

    // The user's rules: anyone may read them; changing one takes a run that
    // may write, and a persona whose tool list is curated must name the tool.
    for (const tool of createRulesTools({ write: !options.readOnly })) {
      const listed = !allowedNativeTools || allowedNativeTools.has(tool.name);
      if (tool.name.endsWith('_list') || listed) addUnlessShadowed(target, wrap(tool));
    }

    // Its turn on the GPU. A run that may execute commands may run a benchmark
    // or a test suite; one that shares the GPU with another session's
    // measures both wrong. Read-only runs execute nothing.
    if (!options.readOnly) addUnlessShadowed(target, wrap(createHardwareQueueTool()));

    // Publishing a file for the user: what a subagent produces should reach
    // them as a link, not a path. Read-only runs may still list.
    for (const tool of createDeliverablesTools({ write: !options.readOnly })) {
      const listed = !allowedNativeTools || allowedNativeTools.has(tool.name);
      if (tool.name === DELIVERABLE_LIST_TOOL_NAME || listed) addUnlessShadowed(target, wrap(tool));
    }

    // Artifacts the user keeps across sessions (dashboards, status pages):
    // anyone may find and read them; changing one takes a run that may write.
    for (const tool of createArtifactsTools({ write: !options.readOnly })) {
      const listed = !allowedNativeTools || allowedNativeTools.has(tool.name);
      if ((ARTIFACT_READ_TOOL_NAMES as readonly string[]).includes(tool.name) || listed) addUnlessShadowed(target, wrap(tool));
    }
  }
}

/**
 * `addTool` does not dedupe and dispatch resolves by first match, so a
 * duplicate name would silently shadow. Skip rather than shadow — and never
 * let a persona's own tool displace `finalize`.
 */
function addUnlessShadowed(executor: LLMExecutor, tool: Tool): void {
  if (RESERVED_TOOL_NAMES.has(tool.name)) return;
  if (executor.getTool?.(tool.name)) return;
  executor.addTool(tool);
}

const RESERVED_TOOL_NAMES = new Set(['finalize', 'give_up']);

function makeFinalizeTool(markDone: () => void, setReport: (value: string) => void): Tool {
  return {
    name: 'finalize',
    description:
      'Finish this assignment and hand your results back to the agent that delegated it. Call ' +
      'this exactly once, when the work is done. Everything you want the caller to know must be ' +
      'in `report` — it is the ONLY thing they receive; your intermediate messages are not ' +
      'visible to them.',
    parameters: [
      {
        name: 'report',
        type: 'string',
        description:
          'Your results, in full: what you did, what you found, and anything the caller needs ' +
          'in order to act. Include file paths, commands and concrete findings rather than ' +
          'summaries of them. Optional, but omitting it wastes the assignment.',
        required: false,
      },
    ],
    executor: async (params: Record<string, unknown>): Promise<string> => {
      const value = typeof params.report === 'string' ? params.report : '';
      setReport(value);
      markDone();
      return 'Report delivered. This assignment is complete — stop working and make no further tool calls.';
    },
    endsTurn: true,
  };
}

function makeGiveUpTool(markDone: () => void, setFailure: (value: string) => void): Tool {
  return {
    name: 'give_up',
    description:
      'Abandon this assignment when you genuinely cannot complete it — the instruction is ' +
      'contradictory, the information you need does not exist, or you lack a required tool. ' +
      'Prefer finalize with a partial report; use this only when there is nothing useful to report.',
    parameters: [
      {
        name: 'reason',
        type: 'string',
        description: 'What blocked you, and what the caller would need to change.',
        required: true,
      },
    ],
    executor: async (params: Record<string, unknown>): Promise<string> => {
      setFailure(String(params.reason ?? 'No reason given.'));
      markDone();
      return 'Assignment abandoned. Stop working and make no further tool calls.';
    },
    endsTurn: true,
  };
}

/**
 * Re-tag the child's own instrumentation into host events. The parent's
 * instrumentation is deliberately NOT handed to the child: the chat session
 * bridge records tool calls into the current turn, so the child's would be
 * persisted as though the parent had made them.
 */
function bridgeInstrumentation(host: SubagentHost, personaId: string, runId: string): Instrumentation {
  const ids = new ToolCallEventCorrelator(`${runId}:persona`);
  return {
    emit(event: InstrumentationEvent): void {
      try {
        switch (event.type) {
          case InstrumentationEventType.AgentMessage: {
            const data = (event.data ?? {}) as { content?: unknown; thinking?: unknown };
            if (typeof data.content === 'string' && data.content.trim()) {
              host.emit({
                kind: 'message',
                runId,
                personaId,
                content: data.content,
                thinking: typeof data.thinking === 'string' ? data.thinking : undefined,
              });
            }
            return;
          }
          case InstrumentationEventType.ToolCallRequested: {
            const data = (event.data ?? {}) as Record<string, unknown>;
            const call = (data.toolCall ?? {}) as Record<string, unknown>;
            const name = str(data.name) ?? str(data.toolName) ?? str(call.name);
            if (!name) return;
            host.emit({
              kind: 'tool_call',
              runId,
              personaId,
              id: ids.request(str(data.id) ?? str(call.id), name),
              name,
              arguments: data.arguments ?? data.args ?? call.arguments,
            });
            return;
          }
          case InstrumentationEventType.ToolCallFinished: {
            const data = (event.data ?? {}) as Record<string, unknown>;
            const call = (data.toolCall ?? {}) as Record<string, unknown>;
            const name = str(data.name) ?? str(call.name);
            if (!name) return;
            host.emit({
              kind: 'tool_result',
              runId,
              personaId,
              id: ids.result(str(data.id) ?? str(call.id), name),
              name,
              result: data.result,
              error: data.error,
            });
            return;
          }
          case InstrumentationEventType.PromptExecutionError: {
            const message = typeof event.data === 'string'
              ? event.data
              : str((event.data as Record<string, unknown> | undefined)?.error)
                ?? String(event.data ?? 'Provider request failed; retrying.');
            host.emit({ kind: 'progress', runId, personaId, phase: /retry/i.test(message) ? 'retry' : 'error', message });
            return;
          }
          case InstrumentationEventType.StreamingProgress: {
            const data = (event.data ?? {}) as Record<string, unknown>;
            const elapsedMs = typeof data.elapsedMs === 'number' ? data.elapsedMs : undefined;
            host.emit({
              kind: 'progress',
              runId,
              personaId,
              phase: 'streaming',
              elapsedMs,
              message: elapsedMs
                ? `Model is still generating (${Math.round(elapsedMs / 1000)}s).`
                : 'Model is still generating.',
            });
            return;
          }
          case InstrumentationEventType.ToolUseFiltered: {
            const data = (event.data ?? {}) as Record<string, unknown>;
            const reason = str(data.reason);
            if (!reason?.includes('[AUTO_TOOL_LIMIT]')) return;
            host.emit({ kind: 'progress', runId, personaId, phase: 'limit', message: reason });
            return;
          }
          // Things the executor did that change what the agent sees: shown in
          // its box like a stall, so a quiet stretch has a visible reason.
          case InstrumentationEventType.ToolResponseTruncated:
          case InstrumentationEventType.ContextCondensed:
          case InstrumentationEventType.ExecutorNotice: {
            host.emit({ kind: 'progress', runId, personaId, phase: 'notice', message: describeRunNotice(event) });
            return;
          }
          default:
            return;
        }
      } catch {
        // A broken UI channel must never take the subagent down with it.
      }
    },
  };
}

/**
 * Bridge a delegated workflow's own instrumentation into host events, so the
 * subagent's workflow (a coding council, an adversarial review) streams its
 * internals up to the parent session. Mirrors the shape ChatWorkflowRunner
 * mirrors into a chat's `subworkflow_*` events, but targets the subagent host
 * and tags every event with the emitting role (`source`) so the UI can nest
 * the steps rather than flatten them under one subagent line.
 */
function makeWorkflowHostBridge(host: SubagentHost, personaId: string, runId: string): Instrumentation {
  const ids = new ToolCallEventCorrelator(`${runId}:workflow`);
  return {
    emit(event: InstrumentationEvent): void {
      try {
        const emitter = (event as { emitter?: string }).emitter;
        const data = (event.data ?? {}) as Record<string, unknown>;
        const call = (data.toolCall ?? {}) as Record<string, unknown>;
        switch (event.type) {
          case InstrumentationEventType.AgentMessage: {
            const content = typeof data.content === 'string' ? data.content : '';
            const thinking = typeof data.thinking === 'string' ? data.thinking : undefined;
            if (!content.trim() && !thinking?.trim()) return;
            host.emit({
              kind: 'message',
              runId,
              personaId,
              source: str(data.source) ?? emitter,
              content,
              thinking,
              state: str(data.state),
            });
            return;
          }
          case InstrumentationEventType.ToolCallRequested: {
            const name = str(data.name) ?? str(data.toolName) ?? str(call.name);
            if (!name) return;
            host.emit({
              kind: 'tool_call',
              runId,
              personaId,
              source: emitter,
              id: ids.request(str(data.id) ?? str(call.id), name, emitter),
              name,
              arguments: data.arguments ?? data.args ?? call.arguments,
            });
            return;
          }
          case InstrumentationEventType.ToolCallFinished: {
            const name = str(data.name) ?? str(call.name);
            if (!name) return;
            host.emit({
              kind: 'tool_result',
              runId,
              personaId,
              source: emitter,
              id: ids.result(str(data.id) ?? str(call.id), name, emitter),
              name,
              result: data.result,
              error: data.error,
            });
            return;
          }
          case InstrumentationEventType.AgentStart: {
            // The workflow's first state is entered without a transition.
            // Announce it as one, so the transcript opens that state's box
            // instead of filing its work under the persona — or, when the
            // persona re-runs the workflow, under the previous run's stale
            // last step.
            const to = str(data.initialState);
            if (!to) return;
            host.emit({ kind: 'transition', runId, personaId, source: emitter, to, name: 'start' });
            return;
          }
          case InstrumentationEventType.AgentProgress: {
            // Only real state transitions carry a toState; skip Foreach
            // bookkeeping and non-transition progress.
            const to = str(data.toState);
            if (!to || to.startsWith('__foreach_')) return;
            host.emit({
              kind: 'transition',
              runId,
              personaId,
              source: emitter,
              from: str(data.fromState),
              to,
              name: str(data.transition),
            });
            return;
          }
          case InstrumentationEventType.PromptExecutionError: {
            const message = typeof event.data === 'string'
              ? event.data
              : str((event.data as Record<string, unknown> | undefined)?.error)
                ?? String(event.data ?? 'Provider request failed; retrying.');
            host.emit({
              kind: 'progress',
              runId,
              personaId,
              phase: /retry/i.test(message) ? 'retry' : 'error',
              message,
              source: emitter,
            });
            return;
          }
          case InstrumentationEventType.StreamingProgress: {
            const elapsedMs = typeof data.elapsedMs === 'number' ? data.elapsedMs : undefined;
            host.emit({
              kind: 'progress',
              runId,
              personaId,
              phase: 'streaming',
              elapsedMs,
              source: emitter,
              message: elapsedMs
                ? `Model is still generating (${Math.round(elapsedMs / 1000)}s).`
                : 'Model is still generating.',
            });
            return;
          }
          case InstrumentationEventType.ToolResponseTruncated:
          case InstrumentationEventType.ContextCondensed:
          case InstrumentationEventType.ExecutorNotice: {
            host.emit({ kind: 'progress', runId, personaId, phase: 'notice', message: describeRunNotice(event), source: emitter });
            return;
          }
          case InstrumentationEventType.ToolUseFiltered: {
            const reason = str(data.reason);
            if (!reason?.includes('[AUTO_TOOL_LIMIT]')) return;
            host.emit({
              kind: 'progress',
              runId,
              personaId,
              phase: 'limit',
              message: reason,
              source: emitter,
            });
            return;
          }
          default:
            return;
        }
      } catch {
        /* a broken UI channel must never take the workflow down with it */
      }
    },
  };
}

function str(value: unknown): string | undefined {
  return typeof value === 'string' && value.length > 0 ? value : undefined;
}

function isTransientProviderFailure(error: unknown): boolean {
  const value = error as { name?: unknown; message?: unknown; status?: unknown; statusCode?: unknown; code?: unknown };
  const name = String(value?.name ?? '');
  const message = String(value?.message ?? error ?? '');
  const status = Number(value?.status ?? value?.statusCode);
  const code = String(value?.code ?? '');
  return (
    name === 'APIConnectionTimeoutError' ||
    status === 408 ||
    status === 409 ||
    status === 429 ||
    status >= 500 ||
    ['ECONNREFUSED', 'ECONNRESET', 'ETIMEDOUT', 'ENOTFOUND', 'EAI_AGAIN', 'ECONNABORTED', 'EPIPE'].includes(code) ||
    /timeout|timed\s*out|network|connection|unable to connect/i.test(message)
  );
}

function trySetName(executor: LLMExecutor, name: string): void {
  try {
    executor.setName?.(name);
  } catch {
    /* setName is optional on exotic executors */
  }
}

function normaliseTurnLimit(value: number | undefined): number | null {
  if (typeof value !== 'number' || !Number.isFinite(value)) return null;
  return Math.max(1, Math.floor(value));
}

/** Appended to the persona's own prompt so it knows the calling convention. */
const SUBAGENT_PROTOCOL = `## Running as a subagent

You have been delegated a single assignment by another agent, not by a human.

- Work autonomously. Nobody is going to answer questions, so do not ask any —
  if something is ambiguous, choose the most reasonable reading, proceed, and
  say what you assumed in your report.
- When the assignment is complete, call \`finalize\` with a \`report\`. That
  report is the ONLY thing the caller sees; nothing else you write reaches
  them. Include concrete details — paths, commands, findings — not a summary
  of the fact that you did some work.
- If you genuinely cannot proceed, call \`give_up\` with the reason. Prefer
  \`finalize\` with a partial report whenever you have anything useful.
- Between turns you will be prompted to continue. That prompt is automated;
  it carries no new information.`;

const CONTINUE_NUDGE =
  'Continue the assignment. If it is complete, call `finalize` with your report now; ' +
  'if you are blocked and cannot proceed, call `give_up`.';

function loopStopNudge(tool: string): string {
  return (
    `Your last turn was stopped because you kept calling \`${tool}\` with the same arguments. ` +
    'Do not call it with those arguments again. Call `finalize` now with what you have found, ' +
    'saying what you could not check, or `give_up` if you have nothing.'
  );
}

/** The current run's project and task, named, for the knowledge prompt section. */
function describeWorkspaceScope(): KnowledgeScopeContext | undefined {
  const scope = getWorkspaceScope();
  if (!scope) return undefined;
  try {
    const registry = getWorkspaceRegistry();
    return {
      projectId: scope.projectId,
      projectName: registry.getProject(scope.projectId)?.name,
      taskId: scope.taskId,
      taskName: registry.getTask(scope.taskId)?.name,
    };
  } catch {
    return { projectId: scope.projectId, taskId: scope.taskId };
  }
}

/** A run notice's user-facing line, whichever of the three events it is. */
function describeRunNotice(event: { type: string; data?: unknown }): string {
  const data = (event.data ?? {}) as Record<string, unknown>;
  if (event.type === InstrumentationEventType.ToolResponseTruncated) return describeToolSpill(data);
  if (event.type === InstrumentationEventType.ContextCondensed) return describeCompaction(data);
  return typeof data.message === 'string' ? data.message : 'The executor stepped in.';
}
