import crypto from 'crypto';

import { query as claudeQuery } from '@anthropic-ai/claude-agent-sdk';
import type { Options, SDKMessage, SDKResultMessage, SDKAssistantMessage } from '@anthropic-ai/claude-agent-sdk';
import { getWorkspaceRegistry, type WorkspaceScope } from '@syndatis-agent/core/services';
import { AgentConfig } from '@syndatis-agent/core/types/agent';
import { NextFunction, Request, Response } from 'express';

import { AgentBackendType } from '../core/AgentHandler.js';
import { initSSE, writeSSE } from '../server/sse.js';
import { DEFAULT_CODING_MODELS } from '../services/coding/defaults.js';
import { withClaudeKnowledge } from '../services/coding/knowledge.js';
import { knowledgeMcpBridge } from '../services/KnowledgeMcpBridge.js';
import {
  ClaudeCodeExtras,
  ClaudeCodeSession,
  SummaryResult,
} from '../types/external-agent.js';

import { AgentHandlerBase } from './AgentHandlerBase.js';

/**
 * Agent handler that wraps the Claude Code Agent SDK.
 *
 * Each "agent instance" maps to a persistent Claude Code session.
 * The first `executeCommand` call creates the SDK session; subsequent calls
 * resume it (via `resume`) so that full context is preserved across turns.
 *
 * Configuration is provided through `extras` in the handler config:
 *
 * ```json
 * {
 *   "agentId": "claudeCodeAgent",
 *   "path": "#ClaudeCodeAgentHandler",
 *   "config": { "provider": "anthropic" },
 *   "extras": {
 *     "allowedTools": ["Read", "Edit", "Bash", "Glob", "Grep"],
 *     "permissionMode": "auto",
 *     "systemPrompt": "You are a coding assistant.",
 *     "cwd": "/path/to/project",
 *     "model": "claude-sonnet-4-20250514",
 *     "maxTurns": 50,
 *     "persistSession": true
 *   }
 * }
 * ```
 */
export class ClaudeCodeAgentHandler extends AgentHandlerBase {
  public agentId = 'claudeCodeAgent';
  public readonly name = 'Claude Code Agent';
  public readonly description = 'An agent backed by the Claude Code Agent SDK with built-in file, shell, and search tools.';
  public readonly agentType: AgentBackendType = 'claude-code';

  private config: AgentConfig | undefined;
  private extras: ClaudeCodeExtras | undefined;
  private sessions: Map<string, ClaudeCodeSession> = new Map();

  // -----------------------------------------------------------------------
  // AgentHandler interface
  // -----------------------------------------------------------------------

  public async initialize(config: AgentConfig, extras: Record<string, unknown> | undefined): Promise<void> {
    this.config = config;
    this.extras = extras as ClaudeCodeExtras | undefined;
    console.log(`[ClaudeCodeAgentHandler] Initialized with model=${this.extras?.model ?? 'default'}, cwd=${this.extras?.cwd ?? process.cwd()}`);
  }

  public async createAgent(req: Request, res: Response, next: NextFunction): Promise<void> {
    try {
      const instanceId = crypto.randomUUID();
      const baseOptions = this.buildBaseOptions();
      baseOptions.workspaceScope = getWorkspaceRegistry().resolveScope({
        projectId: typeof req.body?.projectId === 'string' ? req.body.projectId : undefined,
        taskId: typeof req.body?.taskId === 'string' ? req.body.taskId : undefined,
      });

      const handoff = this.extractHandoff(req.body);
      if (handoff) {
        baseOptions.pendingHandoffPrompt = this.formatHandoffPrompt(handoff);
      }

      const session: ClaudeCodeSession = {
        instanceId,
        baseOptions,
      };

      this.sessions.set(instanceId, session);
      await this.persistSession(session);

      // Associate with Express session
      if (req.session) {
        req.session.activeAgent = {
          agentId: this.agentId,
          instanceId,
        };
      }

      console.log(`[ClaudeCodeAgentHandler] Created agent instance ${instanceId}${handoff ? ' (with handoff context)' : ''}`);
      res.status(201).json({
        message: `Claude Code Agent instance ${instanceId} created.`,
        agentInstanceId: instanceId,
        agentId: this.agentId,
        agentType: this.agentType,
        hasHandoff: !!handoff,
      });
    } catch (error) {
      next(error);
    }
  }

  private async persistSession(session: ClaudeCodeSession): Promise<void> {
    if (!this.sessionStore) return;
    const now = new Date().toISOString();
    try {
      await this.sessionStore.upsertExternalSession({
        instanceId: session.instanceId,
        agentId: this.agentId,
        agentType: 'claude-code',
        sdkSessionId: session.sdkSessionId ?? null,
        baseOptions: JSON.stringify(session.baseOptions),
        createdAt: now,
        lastActivity: now,
      });
    } catch (err) {
      console.warn('[ClaudeCodeAgentHandler] Failed to persist session:', err);
    }
  }

  private async touchSession(session: ClaudeCodeSession): Promise<void> {
    if (!this.sessionStore) return;
    try {
      await this.sessionStore.touchExternalSession(
        session.instanceId,
        session.sdkSessionId,
        new Date().toISOString(),
      );
    } catch (err) {
      console.warn('[ClaudeCodeAgentHandler] Failed to touch session:', err);
    }
  }

  /**
   * Execute a command on an existing agent instance.
   *
   * Request body:
   * ```json
   * {
   *   "parameters": { "instruction": "Find and fix bugs in utils.py" },
   *   "stream": true
   * }
   * ```
   *
   * If `stream` is true (or the Accept header is text/event-stream), the
   * response is an SSE stream of Claude Code SDK messages. Otherwise the
   * final result text is returned as JSON.
   */
  public async executeCommand(req: Request, res: Response, next: NextFunction): Promise<void> {
    try {
      const agentInstanceId = this.resolveInstanceId(req);
      const session = await this.resolveSession(agentInstanceId);

      if (!session) {
        res.status(404).json({ error: `Agent instance ${agentInstanceId} not found.` });
        return;
      }

      const { parameters, stream: streamFlag } = req.body;
      const wantsSSE = streamFlag === true
        || req.accepts('text/event-stream');

      const prompt = this.extractPrompt(parameters);
      if (!prompt) {
        res.status(400).json({ error: 'No prompt provided. Use "parameters.instruction".' });
        return;
      }

      if (wantsSSE) {
        await this.executeStreaming(session, prompt, res);
      } else {
        await this.executeNonStreaming(session, prompt, res);
      }
    } catch (error) {
      next(error);
    }
  }

  public async executeCommandStreaming(req: Request, res: Response, next: NextFunction): Promise<void> {
    try {
      const agentInstanceId = this.resolveInstanceId(req);
      const session = await this.resolveSession(agentInstanceId);

      if (!session) {
        res.status(404).json({ error: `Agent instance ${agentInstanceId} not found.` });
        return;
      }

      const { parameters } = req.body;
      const prompt = this.extractPrompt(parameters);
      if (!prompt) {
        res.status(400).json({ error: 'No prompt provided. Use "parameters.instruction".' });
        return;
      }

      await this.executeStreaming(session, prompt, res);
    } catch (error) {
      next(error);
    }
  }

  public async shutdown(): Promise<void> {
    console.log(`[ClaudeCodeAgentHandler] Shutting down, cleaning ${this.sessions.size} sessions`);
    for (const [_instanceId, session] of this.sessions) {
      if (session.abortController) {
        session.abortController.abort();
      }
    }
    this.sessions.clear();
  }

  /**
   * Rehydrate session metadata from the store. We do NOT restore
   * abortControllers or replay messages — the SDK's `resume` flag
   * handles re-entering the session from the provider side.
   */
  public async restorePersistedSessions(): Promise<void> {
    if (!this.sessionStore) return;
    const rows = await this.sessionStore.listExternalSessionsByType('claude-code');
    for (const row of rows) {
      if (row.agentId !== this.agentId) continue;
      if (this.sessions.has(row.instanceId)) continue;
      const baseOptions = row.baseOptions ? safeParseJSON(row.baseOptions) ?? this.buildBaseOptions() : this.buildBaseOptions();
      this.sessions.set(row.instanceId, {
        instanceId: row.instanceId,
        sdkSessionId: row.sdkSessionId ?? undefined,
        baseOptions: baseOptions as Record<string, unknown>,
      });
    }
    if (rows.length > 0) {
      console.log(`[ClaudeCodeAgentHandler] Restored ${rows.length} persisted session(s)`);
    }
  }

  /**
   * Produce a short handoff summary for an existing Claude Code session.
   * Runs a one-off summary prompt against the resumed SDK session and
   * returns the text produced. Does not mutate server-visible state.
   */
  public async getSummary(instanceId: string): Promise<SummaryResult | null> {
    const session = await this.resolveSession(instanceId);
    if (!session) return null;

    // If the SDK session hasn't been established yet, we have nothing to summarize.
    if (!session.sdkSessionId) {
      return {
        summary: 'No conversation yet — the Claude Code session has not executed any prompts.',
        agentId: this.agentId,
        agentType: 'claude-code',
        instanceId,
      };
    }

    const summaryPrompt = `Please provide a BRIEF summary (2-3 sentences max) of:
1. What we've been working on
2. Key context the next agent should know
3. Any open tasks or next steps

Be concise but include important details like file paths, goals, and decisions made.`;

    const abortController = new AbortController();
    const options: Record<string, unknown> = {
      ...session.baseOptions,
      resume: session.sdkSessionId,
      abortController,
    };
    delete (options as any).pendingHandoffPrompt;

    try {
      const q = this.queryWithKnowledge(session, summaryPrompt, options as Options);
      let text = '';
      for await (const message of q) {
        const msg = message as SDKMessage;
        if (msg.type === 'result') {
          const r = msg as SDKResultMessage;
          if (r.subtype === 'success') text = r.result;
          break;
        }
      }
      const trimmed = text.length > 600 ? text.substring(0, 597) + '...' : text;
      return {
        summary: trimmed || 'Session produced no summary text.',
        agentId: this.agentId,
        agentType: 'claude-code',
        instanceId,
      };
    } catch (err: any) {
      return {
        summary: `Summary unavailable: ${err?.message ?? String(err)}`,
        agentId: this.agentId,
        agentType: 'claude-code',
        instanceId,
      };
    }
  }

  /**
   * Look up a session in memory; if missing, try loading from the store
   * (this is how resume-after-restart works — external SDK handles the
   * replay via `resume`, we just need the pointer).
   */
  private async resolveSession(instanceId: string): Promise<ClaudeCodeSession | undefined> {
    if (!instanceId) return undefined;
    const inMem = this.sessions.get(instanceId);
    if (inMem) return inMem;
    if (!this.sessionStore) return undefined;
    const row = await this.sessionStore.getExternalSession(instanceId);
    if (!row || row.agentType !== 'claude-code') return undefined;
    const baseOptions = row.baseOptions ? safeParseJSON(row.baseOptions) ?? this.buildBaseOptions() : this.buildBaseOptions();
    const session: ClaudeCodeSession = {
      instanceId: row.instanceId,
      sdkSessionId: row.sdkSessionId ?? undefined,
      baseOptions: baseOptions as Record<string, unknown>,
    };
    this.sessions.set(instanceId, session);
    return session;
  }

  // -----------------------------------------------------------------------
  // Internal helpers
  // -----------------------------------------------------------------------

  /**
   * Build the base Claude Code SDK Options object from the handler extras.
   */
  private buildBaseOptions(): Record<string, unknown> {
    const opts: Record<string, unknown> = { permissionMode: 'auto', model: DEFAULT_CODING_MODELS['claude-code'] };

    if (!this.extras) return opts;

    if (this.extras.allowedTools) opts.allowedTools = this.extras.allowedTools;
    if (this.extras.disallowedTools) opts.disallowedTools = this.extras.disallowedTools;
    if (this.extras.systemPrompt) opts.systemPrompt = this.extras.systemPrompt;
    if (this.extras.cwd) opts.cwd = this.extras.cwd;
    if (this.extras.model) opts.model = this.extras.model;
    if (this.extras.maxTurns) opts.maxTurns = this.extras.maxTurns;
    if (this.extras.maxBudgetUsd) opts.maxBudgetUsd = this.extras.maxBudgetUsd;
    if (this.extras.persistSession !== undefined) opts.persistSession = this.extras.persistSession;
    if (this.extras.mcpServers) opts.mcpServers = this.extras.mcpServers;
    if (this.extras.agents) opts.agents = this.extras.agents;
    if (this.extras.additionalDirectories) opts.additionalDirectories = this.extras.additionalDirectories;
    if (this.extras.debug) opts.debug = this.extras.debug;
    if (this.extras.effort) opts.effort = this.extras.effort;

    return opts;
  }

  /**
   * Run a query and return the final result as JSON.
   */
  private async executeNonStreaming(
    session: ClaudeCodeSession,
    prompt: string,
    res: Response,
  ): Promise<void> {
    const abortController = new AbortController();
    session.abortController = abortController;
    const effectivePrompt = this.consumePendingHandoff(session, prompt);

    try {
      const options = this.buildQueryOptions(session);
      const q = this.queryWithKnowledge(session, effectivePrompt, options as Options);

      let resultText = '';
      let sessionId: string | undefined;
      let totalCost = 0;
      let numTurns = 0;

      for await (const message of q) {
        const msg = message as SDKMessage;

        if (msg.type === 'result') {
          const result = msg as SDKResultMessage;
          if (result.subtype === 'success') {
            resultText = result.result;
          } else {
            resultText = (result as any).errors?.join('; ') ?? 'Unknown error';
          }
          sessionId = result.session_id;
          totalCost = result.total_cost_usd;
          numTurns = result.num_turns;
        } else if (msg.type === 'assistant') {
          // Capture session_id from the first assistant message if not yet known
          if (!sessionId) {
            sessionId = (msg as SDKAssistantMessage).session_id;
          }
        }
      }

      // Persist session ID for resume
      if (sessionId) {
        session.sdkSessionId = sessionId;
      }
      await this.touchSession(session);

      res.status(200).json({
        resultText,
        sessionId,
        totalCostUsd: totalCost,
        numTurns,
      });
    } finally {
      session.abortController = undefined;
    }
  }

  /**
   * Run a query and stream SDK messages as SSE events.
   *
   * SSE event types:
   *  - `message`  – raw SDKMessage JSON
   *  - `text`     – assistant text delta (convenience)
   *  - `result`   – final result
   *  - `error`    – error
   *  - `done`     – stream complete
   */
  private async executeStreaming(
    session: ClaudeCodeSession,
    prompt: string,
    res: Response,
  ): Promise<void> {
    initSSE(res);

    const abortController = new AbortController();
    session.abortController = abortController;
    const effectivePrompt = this.consumePendingHandoff(session, prompt);

    try {
      const options = this.buildQueryOptions(session);
      const q = this.queryWithKnowledge(session, effectivePrompt, options as Options);

      for await (const message of q) {
        const msg = message as SDKMessage;

        // Forward every message
        writeSSE(res, 'message', msg);

        // Convenience: extract text from assistant messages
        if (msg.type === 'assistant') {
          const assistant = msg as SDKAssistantMessage;
          for (const block of assistant.message?.content ?? []) {
            if (block.type === 'text') {
              writeSSE(res, 'text', { text: block.text });
            }
          }
        }

        // Capture session ID for resume
        if (msg.type === 'system' && (msg as any).session_id) {
          session.sdkSessionId = (msg as any).session_id;
        }
        if (msg.type === 'assistant' && (msg as SDKAssistantMessage).session_id) {
          session.sdkSessionId = (msg as SDKAssistantMessage).session_id;
        }

        // Final result
        if (msg.type === 'result') {
          const result = msg as SDKResultMessage;
          writeSSE(res, 'result', result);
          if (result.session_id) {
            session.sdkSessionId = result.session_id;
          }
        }
      }

      writeSSE(res, 'done', { sessionId: session.sdkSessionId });
      await this.touchSession(session);
    } catch (error: any) {
      writeSSE(res, 'error', {
        message: error?.message ?? String(error),
      });
    } finally {
      session.abortController = undefined;
      res.end();
    }
  }

  /**
   * If a handoff prompt was attached at createAgent time, fold it into
   * the first real prompt so Claude Code sees the context on its very
   * first turn. One-shot: consumed after use.
   */
  private consumePendingHandoff(session: ClaudeCodeSession, userPrompt: string): string {
    const pending = (session.baseOptions as Record<string, unknown>).pendingHandoffPrompt;
    if (typeof pending !== 'string' || !pending) return userPrompt;
    delete (session.baseOptions as Record<string, unknown>).pendingHandoffPrompt;
    return `${pending}\n\n---\n\n${userPrompt}`;
  }

  /**
   * Build the full Options object for a query call, incorporating session
   * state such as resumption.
   */
  private buildQueryOptions(session: ClaudeCodeSession): Record<string, unknown> {
    const opts: Record<string, unknown> = {
      ...session.baseOptions,
      abortController: session.abortController,
    };
    // Internal marker — must not reach the SDK.
    delete opts.pendingHandoffPrompt;
    delete opts.workspaceScope;

    // If we have a previous session ID, resume it
    if (session.sdkSessionId) {
      opts.resume = session.sdkSessionId;
    }

    return opts;
  }

  private async *queryWithKnowledge(session: ClaudeCodeSession, prompt: string, options: Options): AsyncGenerator<SDKMessage> {
    const scope = getWorkspaceRegistry().resolveScope(session.baseOptions.workspaceScope as WorkspaceScope | undefined);
    const lease = knowledgeMcpBridge.issue({
      ...scope, provider: 'claude-code', sessionId: session.instanceId,
      projectDirectory: typeof options.cwd === 'string' ? options.cwd : process.cwd(),
    }, options.abortController?.signal);
    const cleanOptions = { ...options, model: options.model ?? DEFAULT_CODING_MODELS['claude-code'], permissionMode: 'auto' } as Options & { workspaceScope?: unknown };
    delete cleanOptions.workspaceScope;
    delete cleanOptions.allowDangerouslySkipPermissions;
    let stream: ReturnType<typeof claudeQuery> | undefined;
    try {
      stream = claudeQuery({ prompt, options: withClaudeKnowledge(cleanOptions, lease) });
      yield* stream;
    } finally {
      try { stream?.close(); } finally { await lease.close(); }
    }
  }

  /**
   * Get a session by instance ID (useful for testing and external inspection).
   */
  public getSession(instanceId: string): ClaudeCodeSession | undefined {
    return this.sessions.get(instanceId);
  }
}

function safeParseJSON(s: string): unknown | null {
  try {
    return JSON.parse(s);
  } catch {
    return null;
  }
}

export default ClaudeCodeAgentHandler;
