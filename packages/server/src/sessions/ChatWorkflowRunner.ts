import { randomUUID } from 'node:crypto';

import {
  InstrumentationEventType,
  type InstrumentationEvent,
} from '@syndatis-agent/core/lib/instrumentation';
import { ToolCallEventCorrelator } from '@syndatis-agent/core/lib/ToolCallEventCorrelator';
import type { ConnectionConfig } from '@syndatis-agent/core/types/connection';
import type { HumanInputOption } from '@syndatis-agent/session-view';

import { CONNECTION_QUEUE_NOTICE, type WorkflowManager } from '../services/WorkflowManager.js';

import type { InputAnswer } from './pending-input.js';
import type { SessionEvent } from './types.js';

/**
 * Put a question to the chat's user and wait: the chosen option, or null when
 * it is withdrawn. `answer` hands the choice and its fields to the run.
 */
export type ChatAsker = (prompt: string, options: HumanInputOption[], signal: AbortSignal, answer: InputAnswer) => Promise<string | null>;

/**
 * Runs a workflow attached to a chat as a tool, as a PROPER standalone
 * `WorkflowManager` execution — so the workflow's per-agent connections
 * (mainConnection / secondaryConnection / …) resolve to their own
 * executors instead of sharing the chat's single executor.
 *
 * One `run()` performs exactly ONE pass:
 *   - iterative workflows (e.g. the coding council, which loops back to a
 *     HumanInTheLoop): start the run, feed the `request` to the awaited
 *     HITL, then wait until it loops back to awaiting input (pass done);
 *   - non-iterative workflows: start and wait for completion.
 *
 * Throughout, the execution's raw instrumentation events are mirrored into
 * the chat's SSE stream as `subworkflow_*` events so the UI can render a
 * nested sub-window (per-agent reasoning / tool calls / transitions). Only
 * the final report is returned to the chat model as the tool result.
 *
 * Executions are EPHEMERAL: each call spins up a fresh run and tears it
 * down afterwards. Cross-call continuity comes from the workflow's own
 * persistent-memory store (scoped by workflow+project), not from keeping
 * the execution alive.
 */
export class ChatWorkflowRunner {
  private emit: (event: SessionEvent) => void = () => {};
  private ask?: ChatAsker;
  /**
   * The execution currently running for this chat (if any). Tracked so the
   * chat's Stop button can cancel it: interrupting the chat executor alone
   * doesn't unblock the tool call, which is awaiting this run.
   */
  private activeExecutionId: string | null = null;
  private cancelled = false;
  private readonly toolEvents = new ToolCallEventCorrelator(`subworkflow:${randomUUID()}`);

  constructor(
    private readonly workflowManager: WorkflowManager,
    /**
     * The chat's connection, used as the workflow's DEFAULT executor so
     * states without an explicit per-agent `${...}` connection run on the
     * model the user picked for the chat — rather than falling back to the
     * WorkflowManager's bootstrap default.
     */
    private readonly defaultConnection?: ConnectionConfig,
  ) {}

  /** Point mirrored sub-workflow events at the owning chat session. */
  setEmitter(emit: (event: SessionEvent) => void): void {
    this.emit = emit;
  }

  /**
   * How the run's questions reach the chat's user. A run started from a chat
   * that stopped at a HumanInTheLoop state used to show nothing in the chat:
   * model_optimizer's correctness question waited three hours unseen.
   */
  setAsker(ask: ChatAsker): void {
    this.ask = ask;
  }

  /**
   * Cancel the sub-workflow currently running for this chat, if any. Called
   * when the user hits Stop on the chat: `cancelWorkflow` flips the execution
   * to a terminal status, which unblocks the `waitUntil` poll in `run()` so
   * the tool call returns and the chat turn ends.
   */
  cancelActive(reason = 'stopped by user'): void {
    this.cancelled = true;
    if (this.activeExecutionId) {
      try {
        this.workflowManager.cancelWorkflow(this.activeExecutionId, reason);
      } catch {
        /* best-effort */
      }
    }
  }

  async run(params: {
    workflowId: string;
    inputs: Record<string, unknown>;
    request?: string;
    iterative: boolean;
  }): Promise<{ ok: boolean; report?: string; error?: string }> {
    const { workflowId, inputs, request, iterative } = params;
    this.cancelled = false;
    this.toolEvents.reset();

    this.emit({ type: 'subworkflow_started', data: { workflowId } });

    // The last non-empty agent message content is the workflow's report:
    // for the coding council that's the `finalize` state's answer, which is
    // the last model turn before the run loops back to awaiting input.
    let lastReport = '';

    const onEvent = (event: InstrumentationEvent) => {
      this.mirror(event);
      if (event.type === InstrumentationEventType.AgentMessage) {
        const d: any = event.data ?? {};
        if (typeof d.content === 'string' && d.content.trim()) lastReport = d.content;
      }
    };

    let executionId: string | undefined;
    try {
      executionId = await this.workflowManager.startWorkflow(workflowId, inputs, {
        onEvent,
        title: `chat:${workflowId}`,
        connectionOverride: this.defaultConnection,
        // Always log the full transcript to ~/.synagent/logs/<executionId>/ —
        // an attached workflow (e.g. the coding council or a researcher) that
        // stalls can only be diagnosed from its own transcript.
        logToFile: true,
      });
      this.activeExecutionId = executionId;
      // If Stop was hit between startWorkflow and here, cancel immediately.
      if (this.cancelled) {
        try {
          this.workflowManager.cancelWorkflow(executionId, 'stopped by user');
        } catch {
          /* best-effort */
        }
      }

      // No wall-clock timeout on the run itself: a council pass is
      // legitimately long-running. The user can stop the chat turn to abort
      // (`cancelActive` flips the execution terminal, unblocking the waits).
      // We also guard each wait against the run terminating early (error/end)
      // so we never spin forever on a dead execution.
      const terminal = () => {
        const st = this.workflowManager.getExecutionStatus(executionId!);
        return !!st && st.status !== 'running';
      };

      if (iterative) {
        // Wait for the initial HumanInTheLoop (or an early exit), then feed
        // the request — but only if it actually parked at the HITL.
        await this.waitUntil(() => this.workflowManager.isAwaitingInput(executionId!) || terminal());
        if (this.workflowManager.isAwaitingInput(executionId)) {
          const opts = this.workflowManager.getPendingInputOptions(executionId);
          const option = opts?.[0]?.name ?? 'ask';
          const paramName = opts?.[0]?.requiredParams?.[0]?.name ?? 'query';
          this.workflowManager.provideHumanInput(executionId, option, { [paramName]: request ?? '' });

          // Pass is done when the run loops back to awaiting input, or ends.
          await this.waitUntil(() => this.workflowManager.isAwaitingInput(executionId!) || terminal());
        }
      } else {
        // Non-iterative: run to a terminal status, putting each question the
        // run stops at to the chat's user.
        for (;;) {
          await this.waitUntil(() => terminal() || this.workflowManager.isAwaitingInput(executionId!));
          if (terminal()) break;
          await this.relayQuestion(workflowId, executionId, terminal);
        }
      }

      const st = this.workflowManager.getExecutionStatus(executionId);
      // User hit Stop (or the run was otherwise cancelled): report it as such
      // rather than pretending success with a partial report.
      if (this.cancelled || st?.status === 'interrupted') {
        const error = 'stopped by user';
        this.emit({ type: 'subworkflow_completed', data: { error } });
        return { ok: false, error };
      }
      if (st && st.status === 'error') {
        const error = st.error ?? 'workflow errored';
        this.emit({ type: 'subworkflow_completed', data: { error } });
        return { ok: false, error };
      }

      // Prefer the workflow's DECLARED result (End-state output params like
      // `report`) over the last agent message: the final message is often a
      // closing pleasantry ("The analysis is complete.") while the real
      // report lives in the outputs.
      const report = this.extractResultText(st?.result) || lastReport || '(workflow produced no report)';
      this.emit({ type: 'subworkflow_completed', data: { report } });
      return { ok: true, report };
    } catch (err) {
      const error = err instanceof Error ? err.message : String(err);
      this.emit({ type: 'subworkflow_completed', data: { error } });
      return { ok: false, error };
    } finally {
      // Cancel (unblocks a run parked at its HITL) then FORGET the in-memory
      // execution — but keep its persisted row so the chat can be fully
      // restored later. The row is hidden from the workflow-history sidebar
      // (SessionStore.listRecentWorkflows excludes the `chat:` title).
      if (executionId) {
        try {
          this.workflowManager.cancelWorkflow(executionId, 'chat one-pass complete');
        } catch {
          /* best-effort */
        }
        try {
          await this.workflowManager.forgetExecution(executionId);
        } catch {
          /* best-effort */
        }
      }
      this.activeExecutionId = null;
    }
  }

  /**
   * Ask the chat's user the question the run waits on, and hand the answer to
   * the run. Returns once the run no longer waits on it: answered here, from
   * the run's own view, or the run ended.
   */
  private async relayQuestion(workflowId: string, executionId: string, terminal: () => boolean): Promise<void> {
    const stillAsking = () => !terminal() && this.workflowManager.isAwaitingInput(executionId);
    const pending = this.workflowManager.getPendingHumanInputEvent(executionId);
    if (!pending || !this.ask) {
      await this.waitUntil(() => !stillAsking());
      return;
    }
    const data = pending.data as { prompt?: unknown; options?: unknown };
    const options: HumanInputOption[] = (Array.isArray(data.options) ? data.options : []).map((o: any) => ({
      name: String(o.name),
      label: String(o.label ?? o.name),
      ...(o.description ? { description: String(o.description) } : {}),
      ...(Array.isArray(o.requiredParams) ? { requiredParams: o.requiredParams } : {}),
    }));
    const withdraw = new AbortController();
    const watch = this.waitUntil(() => withdraw.signal.aborted || !stillAsking()).then(() => withdraw.abort());
    const answer: InputAnswer = (option, params) =>
      this.workflowManager.provideHumanInput(executionId, option, params) ? option : undefined;
    try {
      await this.ask(`The ${workflowId} workflow asks:\n\n${String(data.prompt ?? '')}`, options, withdraw.signal, answer);
    } finally {
      withdraw.abort();
      await watch;
    }
    // Answered: wait for the run to take it before looking for the next question.
    await this.waitUntil(() => !stillAsking());
  }

  /** Map a raw core instrumentation event to a chat `subworkflow_*` event. */
  private mirror(event: InstrumentationEvent): void {
    const emitter = (event as any).emitter as string | undefined;
    const d: any = event.data ?? {};
    switch (event.type) {
      case InstrumentationEventType.AgentMessage:
        this.emit({
          type: 'subworkflow_agent_message',
          data: {
            source: d.source ?? emitter,
            content: d.content ?? '',
            thinking: d.thinking,
            state: d.state,
          },
        });
        return;
      case InstrumentationEventType.ToolCallRequested: {
        const tc: any = d.toolCall ?? {};
        const name = d.name ?? d.toolName ?? tc.name ?? 'tool';
        this.emit({
          type: 'subworkflow_tool_call',
          data: {
            source: emitter,
            id: this.toolEvents.request(
              optionalString(d.id ?? d.toolCallId ?? tc.id),
              String(name),
              emitter,
            ),
            name,
            arguments: d.arguments ?? d.args ?? d.params ?? tc.arguments,
          },
        });
        return;
      }
      case InstrumentationEventType.ToolCallFinished: {
        const tc: any = d.toolCall ?? {};
        const name = tc.name ?? d.name ?? d.toolName ?? 'tool';
        this.emit({
          type: 'subworkflow_tool_result',
          data: {
            source: emitter,
            id: this.toolEvents.result(
              optionalString(tc.id ?? d.id ?? d.toolCallId),
              String(name),
              emitter,
            ),
            name,
            result: d.result,
            error: d.error,
          },
        });
        return;
      }
      case InstrumentationEventType.PromptExecutionError: {
        // A failed or retried turn inside the workflow. Every unmapped core
        // event vanishes here, and this one used to: a state whose prompt
        // could not even be built left no trace in the chat. Mirrored as the
        // chat's own execution-error event so it lands where it happened.
        const message = typeof event.data === 'string'
          ? event.data
          : String(d.error ?? d.message ?? 'Execution error');
        this.emit({
          type: 'prompt_execution_error',
          data: { error: message, state: d.state, source: emitter },
        });
        return;
      }
      case InstrumentationEventType.ExecutorNotice:
        // Why nothing happens yet: the run waits for its connection.
        if (d.kind === CONNECTION_QUEUE_NOTICE) this.emit({ type: 'notice', data: { level: 'info', message: d.message } });
        return;
      case InstrumentationEventType.AgentProgress:
        // Only real state transitions carry a `toState`; other AgentProgress
        // events (context management, stuck-recovery) are skipped — except
        // the Foreach dispatch's structured progress, which drives the
        // chat's tabbed foreach box (X of Y meter).
        if (d.event === 'foreach_progress') {
          this.emit({
            type: 'subworkflow_foreach',
            data: {
              state: d.state,
              gateway: d.gateway,
              completed: d.completed,
              total: d.total,
            },
          });
          return;
        }
        if (typeof d.toState === 'string') {
          this.emit({
            type: 'subworkflow_transition',
            data: { fromState: d.fromState, toState: d.toState, name: d.transition },
          });
        }
        return;
      default:
        return;
    }
  }

  /** Best-effort extraction of a textual report from a workflow result. */
  private extractResultText(result: unknown): string {
    if (!result) return '';
    if (typeof result === 'string') return result.trim();
    const r: any = result;
    // Well-known report-carrying output params, most specific first.
    for (const key of ['report', 'content', '__result', 'summary']) {
      if (typeof r[key] === 'string' && r[key].trim()) return r[key];
    }
    try {
      const json = JSON.stringify(r);
      return json === '{}' || json === '[]' ? '' : json;
    } catch {
      return '';
    }
  }

  /**
   * Poll `pred` until it returns true. No timeout — attached workflows (the
   * coding council) can legitimately run for a long time; the turn is bounded
   * only by the user stopping it (which cancels the execution).
   */
  private async waitUntil(pred: () => boolean): Promise<void> {
    while (!pred()) {
      await new Promise((r) => setTimeout(r, 200));
    }
  }
}

function optionalString(value: unknown): string | undefined {
  return typeof value === 'string' && value.trim() ? value : undefined;
}
