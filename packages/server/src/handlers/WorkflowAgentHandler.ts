import crypto from 'crypto';

import { AgentConfig } from '@syndatis-agent/core/types/agent';
import { NextFunction, Request, Response } from 'express';

import { AgentBackendType } from '../core/AgentHandler.js';
import { initSSE, writeSSE } from '../server/sse.js';
import type { SessionStore } from '../services/SessionStore.js';
import { WorkflowManager, ConnectionConfig } from '../services/WorkflowManager.js';
import {
  HandoffContext,
  SummaryResult,
} from '../types/external-agent.js';

import { AgentHandlerBase } from './AgentHandlerBase.js';

/**
 * AgentHandler that exposes the native workflow runner through the same
 * createAgent / executeCommand / handoff surface used by Claude Code and
 * OpenCode. Each "agent instance" maps to a workflow execution.
 *
 * Configuration (agent-handlers.json `extras`):
 * ```json
 * {
 *   "workflowPath": "my-workflow.json",
 *   "connectionConfig": { "provider": "...", ... }
 * }
 * ```
 *
 * If `connectionConfig` is omitted here, the shared manager injected by
 * main.ts via setManager() is used; its runs resolve the server's default
 * native text connection (`ConnectionService.getDefaultExecutorConnectionId`).
 */
export class WorkflowAgentHandler extends AgentHandlerBase {
  public agentId = 'workflowAgent';
  public readonly name = 'Workflow Agent';
  public readonly description =
    'Runs native Syndatis workflows (state-machine driven). Each agent instance corresponds to one workflow execution.';
  public readonly agentType: AgentBackendType = 'workflow';

  private extras: { workflowPath?: string; connectionConfig?: ConnectionConfig } | undefined;
  private manager: WorkflowManager | undefined;

  /** Maps our agent instanceId → the WorkflowManager's executionId. */
  private instanceToExecution: Map<string, string> = new Map();
  /** Maps our agent instanceId → the workflow path it should run. */
  private instanceToWorkflow: Map<string, string> = new Map();
  /** Pending handoff prompts (injected into workflow params as `handoffContext`). */
  private pendingHandoffs: Map<string, HandoffContext> = new Map();

  public async initialize(_config: AgentConfig, extras: Record<string, unknown> | undefined): Promise<void> {
    this.extras = extras as { workflowPath?: string; connectionConfig?: ConnectionConfig } | undefined;
    // WorkflowManager is provided externally via setManager(); if the
    // handler's own connectionConfig is present, create a dedicated one.
    if (this.extras?.connectionConfig) {
      this.manager = new WorkflowManager(this.extras.connectionConfig);
    }
  }

  /**
   * Inject a pre-constructed WorkflowManager. Called by main.ts so the
   * handler shares the same manager and SessionStore as session-driven workflows.
   */
  public setManager(manager: WorkflowManager): void {
    this.manager = manager;
  }

  public setSessionStore(store: SessionStore): void {
    super.setSessionStore(store);
    if (this.manager) this.manager.setSessionStore(store);
  }

  public async restorePersistedSessions(): Promise<void> {
    if (!this.manager) return;
    await this.manager.restorePersistedExecutions();
  }

  /**
   * Create an agent instance. No workflow actually runs yet — the
   * execution starts on the first executeCommand, because workflows
   * need their parameters which come from the client at run time.
   */
  public async createAgent(req: Request, res: Response, next: NextFunction): Promise<void> {
    try {
      const { workflowPath: requestedPath } = (req.body ?? {}) as { workflowPath?: string };
      const workflowPath = requestedPath ?? this.extras?.workflowPath;
      if (!workflowPath) {
        res.status(400).json({
          error:
            'No workflowPath provided. Pass `workflowPath` in the request body or configure it in the handler extras.',
        });
        return;
      }

      const instanceId = crypto.randomUUID();
      this.instanceToWorkflow.set(instanceId, workflowPath);

      const handoff = this.extractHandoff(req.body);
      if (handoff) this.pendingHandoffs.set(instanceId, handoff);

      if (req.session) {
        req.session.activeAgent = {
          agentId: this.agentId,
          instanceId,
        };
      }

      res.status(201).json({
        message: `Workflow Agent instance ${instanceId} created.`,
        agentInstanceId: instanceId,
        agentId: this.agentId,
        agentType: this.agentType,
        workflowPath,
        hasHandoff: !!handoff,
      });
    } catch (error) {
      next(error);
    }
  }

  /**
   * Execute (= start) the workflow associated with this instance.
   * Always streams over SSE because workflow execution is inherently
   * event-driven; the non-SSE branch collects the stream and responds
   * with the final result as JSON.
   */
  public async executeCommand(req: Request, res: Response, next: NextFunction): Promise<void> {
    try {
      if (!this.manager) {
        res.status(500).json({ error: 'WorkflowManager not wired up.' });
        return;
      }

      const instanceId = this.resolveInstanceId(req);
      const workflowPath = this.instanceToWorkflow.get(instanceId);
      if (!workflowPath) {
        res.status(404).json({ error: `Agent instance ${instanceId} not found.` });
        return;
      }

      // If this instance has already been started, return its stored state.
      const existingExecId = this.instanceToExecution.get(instanceId);
      if (existingExecId) {
        const status = this.manager.getExecutionStatus(existingExecId);
        if (status) {
          res.status(200).json({
            executionId: existingExecId,
            status: status.status,
            currentState: status.currentState,
            result: status.result,
            error: status.error,
          });
        } else {
          const persisted = await this.manager.getPersistedExecution(existingExecId);
          if (persisted) {
            res.status(200).json({
              executionId: existingExecId,
              status: persisted.status,
              currentState: persisted.currentState,
              result: persisted.result ? safeParse(persisted.result) : null,
              error: persisted.error,
            });
          } else {
            res.status(404).json({ error: 'Execution no longer available.' });
          }
        }
        return;
      }

      const { parameters, stream: streamFlag } = req.body ?? {};
      const params: Record<string, unknown> = { ...(parameters ?? {}) };
      const handoff = this.pendingHandoffs.get(instanceId);
      if (handoff) {
        params.handoffContext = handoff;
        this.pendingHandoffs.delete(instanceId);
      }

      const wantsSSE = streamFlag === true || req.accepts('text/event-stream');
      if (wantsSSE) {
        initSSE(res);
        const executionId = await this.manager.startWorkflow(workflowPath, params);
        this.instanceToExecution.set(instanceId, executionId);
        const execution = this.manager.getExecutionStatus(executionId);
        if (execution) {
          execution.sseInstrumentation.registerClient(executionId, res);
          res.on('close', () => execution.sseInstrumentation.unregisterClient(executionId, res));
        }
      } else {
        // Non-streaming: buffer SSE events, resolve once workflow completes.
        await this.executeBuffered(instanceId, workflowPath, params, res);
      }
    } catch (error) {
      next(error);
    }
  }

  public async executeCommandStreaming(req: Request, res: Response, next: NextFunction): Promise<void> {
    try {
      if (!this.manager) {
        res.status(500).json({ error: 'WorkflowManager not wired up.' });
        return;
      }
      const instanceId = this.resolveInstanceId(req);
      const workflowPath = this.instanceToWorkflow.get(instanceId);
      if (!workflowPath) {
        res.status(404).json({ error: `Agent instance ${instanceId} not found.` });
        return;
      }
      const existingExecId = this.instanceToExecution.get(instanceId);
      if (existingExecId) {
        initSSE(res);
        const status = this.manager.getExecutionStatus(existingExecId);
        writeSSE(res, 'existing_execution', {
          executionId: existingExecId,
          status: status?.status,
          currentState: status?.currentState,
        });
        res.end();
        return;
      }

      const { parameters } = req.body ?? {};
      const params: Record<string, unknown> = { ...(parameters ?? {}) };
      const handoff = this.pendingHandoffs.get(instanceId);
      if (handoff) {
        params.handoffContext = handoff;
        this.pendingHandoffs.delete(instanceId);
      }

      initSSE(res);
      const executionId = await this.manager.startWorkflow(workflowPath, params);
      this.instanceToExecution.set(instanceId, executionId);
      const execution = this.manager.getExecutionStatus(executionId);
      if (execution) {
        execution.sseInstrumentation.registerClient(executionId, res);
        res.on('close', () => execution.sseInstrumentation.unregisterClient(executionId, res));
      }
    } catch (error) {
      next(error);
    }
  }

  /**
   * Produce a handoff summary from a completed (or in-progress) workflow.
   * Uses the workflow's final result as the basis; no LLM call required.
   */
  public async getSummary(instanceId: string): Promise<SummaryResult | null> {
    if (!this.manager) return null;
    const executionId = this.instanceToExecution.get(instanceId);
    if (!executionId) return null;

    const inMem = this.manager.getExecutionStatus(executionId);
    let status: string;
    let result: unknown;
    let error: string | undefined;
    let currentState: string | undefined;
    if (inMem) {
      status = inMem.status;
      result = inMem.result;
      error = inMem.error;
      currentState = inMem.currentState;
    } else {
      const persisted = await this.manager.getPersistedExecution(executionId);
      if (!persisted) return null;
      status = persisted.status;
      result = persisted.result ? safeParse(persisted.result) : null;
      error = persisted.error ?? undefined;
      currentState = persisted.currentState ?? undefined;
    }

    const resultText = typeof result === 'string' ? result : JSON.stringify(result, null, 2);
    const head = resultText ? (resultText.length > 600 ? resultText.substring(0, 597) + '...' : resultText) : '';
    const summary = error
      ? `Workflow ended in error (state: ${currentState ?? '?'}): ${error}`
      : status === 'completed'
        ? `Workflow completed. Result: ${head}`
        : `Workflow ${status} at state ${currentState ?? '?'}${head ? `. Latest: ${head}` : ''}`;

    return {
      summary,
      agentId: this.agentId,
      agentType: 'workflow',
      instanceId,
      result,
    };
  }

  public async shutdown(): Promise<void> {
    // The shared WorkflowManager is shut down by main.ts. Local maps are
    // dropped with the handler instance.
    this.instanceToExecution.clear();
    this.instanceToWorkflow.clear();
    this.pendingHandoffs.clear();
  }

  // -------------------------------------------------------------------------
  // Internals
  // -------------------------------------------------------------------------

  /**
   * Run a workflow while buffering the SSE stream into memory, then
   * return a JSON summary. We plug a fake response into startWorkflow
   * that captures writes without touching the real client.
   */
  private async executeBuffered(
    instanceId: string,
    workflowPath: string,
    params: Record<string, unknown>,
    res: Response,
  ): Promise<void> {
    const buffered: string[] = [];
    const fakeRes: any = {
      setHeader() { /* noop */ },
      flushHeaders() { /* noop */ },
      write(chunk: string) { buffered.push(chunk); return true; },
      end() { /* noop */ },
      headersSent: false,
    };

    const executionId = await this.manager!.startWorkflow(workflowPath, params);
    this.instanceToExecution.set(instanceId, executionId);
    const execution = this.manager!.getExecutionStatus(executionId);
    if (execution) {
      execution.sseInstrumentation.registerClient(executionId, fakeRes);
    }

    // Poll briefly for completion. startWorkflow has returned the
    // executionId but execution continues asynchronously.
    const deadline = Date.now() + 10 * 60 * 1000; // 10 min cap
    while (Date.now() < deadline) {
      const st = this.manager!.getExecutionStatus(executionId);
      if (!st) break;
      if (st.status === 'completed' || st.status === 'error') {
        res.status(200).json({
          executionId,
          status: st.status,
          currentState: st.currentState,
          result: st.result,
          error: st.error,
        });
        return;
      }
      await new Promise(r => setTimeout(r, 250));
    }

    res.status(202).json({
      executionId,
      status: 'running',
      message: 'Workflow did not complete within the buffered-wait window; repeat this agent command to retrieve its stored status.',
    });
  }
}

function safeParse(s: string): unknown {
  try { return JSON.parse(s); } catch { return s; }
}

export default WorkflowAgentHandler;
