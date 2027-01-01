import type { WorkspaceScope } from '@syndatis-agent/core/services';

import type { SSEStreamInstrumentation } from '../instrumentation/SSEStreamInstrumentation.js';
import type { WorkflowManager } from '../services/WorkflowManager.js';

import { Session, type ShutdownOptions } from './Session.js';
import type { SessionAttachment, SessionSnapshot, SessionStatus } from './types.js';

interface WorkflowSessionOptions {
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
  private title?: string;
  /** When the run was first found finished: an idle unload counts from then, not from its start. */
  private finishedSeenAt?: Date;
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

  /**
   * A run that has finished (completed, failed, stopped, or no longer
   * loaded) with nobody watching its own stream may leave memory: its row
   * has what a revived run needs. Notes when it was first found so.
   */
  override isQuiescent(): boolean {
    const finished = ['completed', 'error', 'interrupted', 'idle'].includes(this.status);
    if (!finished || this.sseInstrumentation.clientCount(this.executionId) > 0) {
      this.finishedSeenAt = undefined;
      return false;
    }
    this.finishedSeenAt ??= new Date();
    return true;
  }

  override get lastActivityAt(): Date {
    return this.finishedSeenAt && this.finishedSeenAt > this._updatedAt ? this.finishedSeenAt : this._updatedAt;
  }

  /** Rename the run: the title shown here, and its stored row. */
  async setTitle(title: string): Promise<void> {
    await this.manager.renameExecution(this.executionId, title);
    this.title = title;
    this.emit({ type: 'title_updated', data: { title } });
  }

  /** File the run under another project and task: its row, and while it is loaded its execution and agent. */
  async setScope(scope: WorkspaceScope): Promise<void> {
    await this.manager.refileExecution(this.executionId, scope);
  }

  /** The run's events are stored as they happen; this writes any still pending, and throws when it cannot. */
  override async flush(): Promise<void> {
    await this.manager.flushRunEvents(this.executionId);
  }

  async shutdown(options: ShutdownOptions = {}): Promise<void> {
    // The SSE stream is the WorkflowManager's, and so is closing it. An
    // unload also drops the execution (its agent, event buffer and MCP
    // clients); its row and stored events bring it back when it is next
    // opened. Its last events are written first: one that fails keeps it loaded.
    if (!options.unloading) return;
    await this.manager.flushRunEvents(this.executionId);
    await this.manager.forgetExecution(this.executionId);
  }

  getSnapshot(): SessionSnapshot {
    const exec = this.manager.getExecutionStatus(this.executionId);
    const awaitingInput = this.manager.isAwaitingInput(this.executionId);
    return {
      id: this.id,
      type: this.type,
      status: this.mapExecutionStatus(exec?.status, awaitingInput),
      // The run's own start: this object is built anew when a run is revived.
      createdAt: (exec?.startTime ?? this.createdAt).toISOString(),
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
        ...(exec?.connection?.id ? { connectionId: exec.connection.id } : {}),
        ...(exec?.connection?.model ? { model: exec.connection.model } : {}),
        ...(exec?.connection?.reasoningEffort ? { effort: exec.connection.reasoningEffort } : {}),
        // Waits for a run on the same connection to finish (its maxParallel).
        ...(exec?.slot?.waiting ? { queued: true } : {}),
        // Where the run is filed: without it a running workflow was listed under General.
        ...(exec?.workspaceScope?.projectId ? { projectId: exec.workspaceScope.projectId } : {}),
        ...(exec?.workspaceScope?.taskId ? { taskId: exec.workspaceScope.taskId } : {}),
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
