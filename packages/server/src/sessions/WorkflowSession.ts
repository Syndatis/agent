import type { SSEStreamInstrumentation } from '../instrumentation/SSEStreamInstrumentation.js';
import type { WorkflowManager } from '../services/WorkflowManager.js';

import { Session } from './Session.js';
import type { SessionAttachment, SessionSnapshot, SessionStatus } from './types.js';

export interface WorkflowSessionOptions {
  title?: string;
  /**
   * Iterative workflow: accept free-text chat messages via sendMessage and
   * translate each into the awaited HumanInTheLoop answer (each message is
   * one iteration). Non-iterative workflows keep rejecting sendMessage.
   */
  iterative?: boolean;
  /** The session that launched this run (via workspace_launch), when any. */
  parentSessionId?: string;
}

/**
 * Adapter over an existing WorkflowManager execution. The underlying
 * WorkflowManager owns the StateMachineAgent, SSE stream, and human-
 * input handler — WorkflowSession just exposes them through the
 * unified Session contract.
 */
export class WorkflowSession extends Session {
  private readonly manager: WorkflowManager;
  public readonly executionId: string;
  private readonly workflowPath: string;
  private readonly title?: string;
  public readonly iterative: boolean;
  private readonly parentSessionId?: string;

  constructor(
    id: string,
    manager: WorkflowManager,
    executionId: string,
    workflowPath: string,
    sseInstrumentation: SSEStreamInstrumentation,
    options: WorkflowSessionOptions = {},
  ) {
    super(id, 'workflow', sseInstrumentation);
    this.manager = manager;
    this.executionId = executionId;
    this.workflowPath = workflowPath;
    this.title = options.title;
    this.iterative = options.iterative === true;
    this.parentSessionId = options.parentSessionId;
    this.touch('running');
  }

  /**
   * What the run is doing now, read from the workflow manager as the
   * snapshot reads it. The status set when the session was built (running)
   * never followed the run, so a finished run, or one revived from its row
   * after it ended, read as running in `replay_complete`, the dashboard, goal
   * reminders and the message route.
   */
  override get status(): SessionStatus {
    const exec = this.manager.getExecutionStatus(this.executionId);
    return this.mapExecutionStatus(exec?.status, this.manager.isAwaitingInput(this.executionId));
  }

  /**
   * An iterative run takes a message as the answer it is waiting for, and
   * only then; any other run takes answers through `provideInput`. The base
   * rule refused an iterative run exactly when it was waiting for one.
   */
  override messageRefusal(): string | null {
    if (!this.iterative) return 'A workflow run takes no messages: answer its questions through /input.';
    if (this.status === 'waiting-input' && (this.manager.getPendingInputOptions(this.executionId)?.length ?? 0) > 0) return null;
    return 'The workflow is not waiting for a message right now: wait for the current iteration to finish.';
  }

  async sendMessage(content: string, attachments?: SessionAttachment[]): Promise<void> {
    if (attachments && attachments.length > 0) {
      // An iterative workflow delivers the message as a HumanInTheLoop
      // PARAMETER — there is no channel for image/audio bytes on that path.
      throw new Error(
        'Workflow sessions cannot accept attachments: an iterative workflow delivers each message as a human-input parameter, which carries text only.',
      );
    }
    if (!this.iterative) {
      throw new Error(
        'WorkflowSession does not accept free-form messages. Use POST /api/agent-sessions/:id/input with { option, params? }.',
      );
    }
    // Iterative workflow: deliver the message as the awaited HumanInTheLoop
    // answer. Route to the currently-pending option and its first required
    // param (falling back to the 'ask'/'query' convention used by iterative
    // workflows like the coding council).
    const options = this.manager.getPendingInputOptions(this.executionId);
    if (!options || options.length === 0) {
      throw new Error('Iterative workflow is not awaiting input right now — please wait for the current turn to finish.');
    }
    const option = options[0];
    const paramName = option.requiredParams?.[0]?.name ?? 'query';
    const ok = this.manager.provideHumanInput(this.executionId, option.name, { [paramName]: content });
    if (!ok) {
      throw new Error('Failed to deliver message to the iterative workflow.');
    }
    this.touch('running');
  }

  provideInput(option: string, params?: Record<string, unknown>): boolean {
    const ok = this.manager.provideHumanInput(this.executionId, option, params);
    if (ok) this.touch('running');
    return ok;
  }

  interrupt(reason?: string): void {
    this.manager.cancelWorkflow(this.executionId, reason);
    this.touch('interrupted');
  }

  async shutdown(): Promise<void> {
    // Do not close the SSE stream owned by WorkflowManager — it handles
    // its own lifecycle. Just stop tracking on our side.
  }

  getSnapshot(): SessionSnapshot {
    const exec = this.manager.getExecutionStatus(this.executionId);
    const awaitingInput = this.manager.isAwaitingInput(this.executionId);
    return {
      id: this.id,
      type: this.type,
      status: this.mapExecutionStatus(exec?.status, awaitingInput),
      createdAt: this.createdAt.toISOString(),
      updatedAt: this._updatedAt.toISOString(),
      title: this.title,
      currentState: exec?.currentState,
      awaitingInput,
      result: exec?.result,
      error: exec?.error,
      metadata: {
        executionId: this.executionId,
        workflowPath: this.workflowPath,
        // Lets the UI show the chat composer (each message = one iteration)
        // for iterative workflows, and route sends to sendMessage.
        iterative: this.iterative,
        // Ship the full workflow definition back to the UI so
        // WorkflowGraphView has nodes + edges to render. Without this
        // the desktop side panel showed an empty graph because it reads
        // `session.metadata.workflowConfig`.
        workflowConfig: (exec as { workflowConfig?: unknown } | null)?.workflowConfig ?? null,
        ...(this.parentSessionId ? { parentSessionId: this.parentSessionId } : {}),
      },
    };
  }

  private mapExecutionStatus(
    status: string | undefined,
    awaiting: boolean,
  ): SessionStatus {
    // Interrupt wins over awaiting-input: a cancelled workflow that
    // was sitting at a HITL prompt should show 'interrupted', not
    // 'waiting-input' (otherwise the UI keeps offering the input
    // form for a session that's no longer running).
    if (status === 'interrupted') return 'interrupted';
    if (awaiting) return 'waiting-input';
    switch (status) {
      case 'running':
        return 'running';
      case 'paused':
        return 'waiting-input';
      case 'completed':
        return 'completed';
      case 'error':
        return 'error';
      default:
        return 'idle';
    }
  }
}
