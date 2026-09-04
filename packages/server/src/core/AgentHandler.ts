import { LLMAgent } from '@syndatis-agent/core/classes/LLMAgent';
import { AgentConfig } from '@syndatis-agent/core/types/agent';
import { Request, Response, NextFunction } from 'express';

import { LinguisticProcessor } from '../server/LinguisticProcessor.js';
import type { SessionStore } from '../services/SessionStore.js';
import type { SummaryResult } from '../types/external-agent.js';

/**
 * Discriminator for the type of agent backend.
 * - 'core': uses the internal LLMExecutor/LLMAgent framework
 * - 'claude-code': uses the Claude Code Agent SDK
 * - 'opencode': uses the OpenCode SDK
 * - 'workflow': native StateMachineAgent workflow executions
 */
export type AgentBackendType = 'core' | 'claude-code' | 'opencode' | 'workflow';

export interface AgentHandler {
  /** Effective registry id. AgentHandlerLoader may override the class default from configuration. */
  agentId: string;
  readonly name: string;
  readonly description: string;

  /**
   * Identifies the backend type of this handler.
   * Defaults to 'core' for handlers that don't explicitly set it.
   */
  readonly agentType?: AgentBackendType;

  /**
   * Initializes the agent handler, loading any necessary resources or configurations.
   * @param config The agent-specific configuration.
   * @param extras The agent-specific extra configuration.
   */
  initialize(config: AgentConfig, extras: Record<string, unknown> | undefined): Promise<void>;

  /**
   * Creates a new agent instance.
   * @param req The Express request object.
   * @param res The Express response object.
   * @param next The Express next function.
   */
  createAgent(req: Request, res: Response, next: NextFunction): Promise<void>;

  /**
   * Executes a command using the agent instance.
   * @param req The Express request object.
   * @param res The Express response object.
   * @param next The Express next function.
   */
  executeCommand(req: Request, res: Response, next: NextFunction): Promise<void>;

  /**
   * Returns the underlying LLMAgent instance if it exists for a given session.
   * Only applicable for 'core' backend handlers.
   * External agent handlers (claude-code, opencode) return undefined.
   * @param instanceId The specific instance ID of the agent.
   */
  getAgentInstance(instanceId: string): LLMAgent | undefined;

  setLinguisticProcessor(proc: LinguisticProcessor): void;
  getLinguisticProcessor(): LinguisticProcessor | undefined;

  /**
   * Optional cleanup/shutdown method.
   * Called when the server is shutting down or the handler is being unloaded.
   * Use this to close SDK connections, abort running queries, etc.
   */
  shutdown?(): Promise<void>;

  /**
   * Optional streaming execution.
   * If implemented, the server may call this instead of executeCommand
   * when the client requests SSE streaming.
   * @param req The Express request object.
   * @param res The Express response object (already configured for SSE).
   * @param next The Express next function.
   */
  executeCommandStreaming?(req: Request, res: Response, next: NextFunction): Promise<void>;

  /**
   * Optional: attach the shared session store so the handler can
   * persist its sessions and recover them on restart. Called once
   * during server initialization, before any createAgent call.
   */
  setSessionStore?(store: SessionStore): void;

  /**
   * Optional: on startup, rehydrate any previously persisted sessions
   * so that subsequent /api/agents/execute calls referencing an old
   * instanceId can resume.
   */
  restorePersistedSessions?(): Promise<void>;

  /**
   * Optional: produce a compact handoff summary for a specific
   * instance so its context can be passed to a different agent.
   * Returns null if the instance is unknown or cannot produce one.
   */
  getSummary?(instanceId: string): Promise<SummaryResult | null>;
}
