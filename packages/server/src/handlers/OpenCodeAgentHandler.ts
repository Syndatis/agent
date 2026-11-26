import crypto from 'crypto';

import { createOpencode, createOpencodeClient } from '@opencode-ai/sdk';
import type { OpencodeClient } from '@opencode-ai/sdk/client';
import { AgentConfig } from '@syndatis-agent/core/types/agent';
import { NextFunction, Request, Response } from 'express';

import { AgentBackendType } from '../core/AgentHandler.js';
import { initSSE, writeSSE } from '../server/sse.js';
import {
  OpenCodeExtras,
  OpenCodeSession,
  SummaryResult,
} from '../types/external-agent.js';

import { AgentHandlerBase } from './AgentHandlerBase.js';

/**
 * Agent handler that wraps the OpenCode SDK.
 *
 * Each "agent instance" maps to an OpenCode session. The handler connects
 * to an existing OpenCode server or can optionally start one.
 *
 * Configuration is provided through `extras` in the handler config:
 *
 * ```json
 * {
 *   "agentId": "openCodeAgent",
 *   "path": "#OpenCodeAgentHandler",
 *   "config": { "provider": "anthropic" },
 *   "extras": {
 *     "serverUrl": "http://localhost:4096",
 *     "providerId": "anthropic",
 *     "modelId": "claude-3-5-sonnet-20241022"
 *   }
 * }
 * ```
 */
export class OpenCodeAgentHandler extends AgentHandlerBase {
  public agentId = 'openCodeAgent';
  public readonly name = 'OpenCode Agent';
  public readonly description = 'An agent backed by the OpenCode SDK, connecting to an OpenCode server for AI-powered coding tasks.';
  public readonly agentType: AgentBackendType = 'opencode';

  private config: AgentConfig | undefined;
  private extras: OpenCodeExtras | undefined;
  private sessions: Map<string, OpenCodeSession> = new Map();
  private client: OpencodeClient | undefined;
  private managedServer: any | undefined;
  private providers: Array<{ id: string; models: Record<string, any> }> | undefined;

  // -----------------------------------------------------------------------
  // AgentHandler interface
  // -----------------------------------------------------------------------

  public async initialize(config: AgentConfig, extras: Record<string, unknown> | undefined): Promise<void> {
    this.config = config;
    this.extras = extras as OpenCodeExtras | undefined;

    // Establish the OpenCode client connection
    await this.ensureClient();

    console.log(`[OpenCodeAgentHandler] Initialized, server=${this.extras?.serverUrl ?? 'auto'}, provider=${this.extras?.providerId ?? 'default'}`);
  }

  public async createAgent(req: Request, res: Response, next: NextFunction): Promise<void> {
    try {
      if (!this.client) {
        await this.ensureClient();
      }

      const instanceId = crypto.randomUUID();

      // Create an OpenCode session
      const sessionResult = await this.client!.session.create({
        body: {
          title: `Syndatis session ${instanceId.substring(0, 8)}`,
        },
      });

      if (!sessionResult.data) {
        throw new Error(`Failed to create OpenCode session: ${JSON.stringify(sessionResult.error)}`);
      }

      const ocSessionId = (sessionResult.data as any).id;
      if (!ocSessionId) {
        throw new Error('OpenCode session creation returned no session ID');
      }

      const handoff = this.extractHandoff(req.body);
      const session: OpenCodeSession = {
        instanceId,
        sdkSessionId: ocSessionId,
        pendingHandoffPrompt: handoff ? this.formatHandoffPrompt(handoff) : undefined,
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

      console.log(`[OpenCodeAgentHandler] Created agent instance ${instanceId} -> OpenCode session ${ocSessionId}${handoff ? ' (with handoff context)' : ''}`);
      res.status(201).json({
        message: `OpenCode Agent instance ${instanceId} created.`,
        agentInstanceId: instanceId,
        agentId: this.agentId,
        agentType: this.agentType,
        openCodeSessionId: ocSessionId,
        hasHandoff: !!handoff,
      });
    } catch (error) {
      next(error);
    }
  }

  private async persistSession(session: OpenCodeSession): Promise<void> {
    if (!this.sessionStore) return;
    const now = new Date().toISOString();
    try {
      await this.sessionStore.upsertExternalSession({
        instanceId: session.instanceId,
        agentId: this.agentId,
        agentType: 'opencode',
        sdkSessionId: session.sdkSessionId,
        baseOptions: null,
        createdAt: now,
        lastActivity: now,
      });
    } catch (err) {
      console.warn('[OpenCodeAgentHandler] Failed to persist session:', err);
    }
  }

  private async touchSession(session: OpenCodeSession): Promise<void> {
    if (!this.sessionStore) return;
    try {
      await this.sessionStore.touchExternalSession(
        session.instanceId,
        session.sdkSessionId,
        new Date().toISOString(),
      );
    } catch (err) {
      console.warn('[OpenCodeAgentHandler] Failed to touch session:', err);
    }
  }

  private consumePendingHandoff(session: OpenCodeSession, userPrompt: string): string {
    if (!session.pendingHandoffPrompt) return userPrompt;
    const combined = `${session.pendingHandoffPrompt}\n\n---\n\n${userPrompt}`;
    session.pendingHandoffPrompt = undefined;
    return combined;
  }

  /**
   * Execute a command on an existing agent instance.
   *
   * Request body:
   * ```json
   * {
   *   "parameters": { "instruction": "Explain the auth module" },
   *   "stream": false
   * }
   * ```
   *
   * If `stream` is true (or the Accept header is text/event-stream), the
   * response is an SSE stream of OpenCode events. Otherwise the final
   * result text is returned as JSON.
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
    console.log(`[OpenCodeAgentHandler] Shutting down, cleaning ${this.sessions.size} sessions`);
    this.sessions.clear();
    if (this.managedServer) {
      try { this.managedServer.close(); } catch { /* ignore */ }
      this.managedServer = undefined;
    }
  }

  // -----------------------------------------------------------------------
  // Internal helpers
  // -----------------------------------------------------------------------

  /**
   * Ensure the OpenCode client is connected.
   *
   * Strategy:
   * - If serverUrl is provided in extras, use createOpencodeClient (pre-authed)
   * - Otherwise, use createOpencode() which starts a managed server
   *   that inherits the environment's API keys
   */
  private async ensureClient(): Promise<void> {
    if (this.client) return;

    if (this.extras?.serverUrl) {
      // Connect to an existing server
      this.client = createOpencodeClient({ baseUrl: this.extras.serverUrl });
      try {
        await this.client.session.list();
        console.log(`[OpenCodeAgentHandler] Connected to OpenCode server at ${this.extras.serverUrl}`);
      } catch (connectError) {
        console.warn(`[OpenCodeAgentHandler] OpenCode server at ${this.extras.serverUrl} is not reachable: ${connectError}`);
      }
    } else {
      // Start a managed server (inherits env vars for auth)
      const port = this.extras?.port ?? 4097;
      try {
        const result = await createOpencode({
          hostname: this.extras?.hostname ?? '127.0.0.1',
          port,
          timeout: 8000,
        });
        this.client = result.client;
        this.managedServer = result.server;
        console.log(`[OpenCodeAgentHandler] Started managed OpenCode server at ${result.server.url}`);
      } catch (e: any) {
        console.warn(`[OpenCodeAgentHandler] Could not start OpenCode server: ${e.message}`);
        console.warn(`[OpenCodeAgentHandler] Falling back to http://127.0.0.1:4096`);
        this.client = createOpencodeClient({ baseUrl: 'http://127.0.0.1:4096' });
      }
    }

    // Load providers for fuzzy matching
    try {
      const providersResult = await this.client!.config.providers();
      if (providersResult.data?.providers) {
        this.providers = providersResult.data.providers.map((p: any) => ({
          id: p.id,
          models: p.models || {},
        }));
        console.log(`[OpenCodeAgentHandler] Loaded ${this.providers.length} providers`);
      }
    } catch {
      // Providers listing failed — fuzzy matching won't work
    }
  }

  /**
   * Build the model specification for OpenCode prompt calls.
   *
   * Resolution order:
   * 1. `model` in "provider/model" format — with fuzzy matching against
   *    the server's provider list (e.g. "chu/glm 5.1" → "chutes/zai-org/GLM-5.1-TEE")
   * 2. Explicit `providerId` + `modelId` from extras
   * 3. `undefined` → let OpenCode use its server-side default
   */
  private buildModelSpec(): { providerID: string; modelID: string } | undefined {
    // Option 1: parse model string in "provider/model" format
    if (this.extras?.model && typeof this.extras.model === 'string' && this.extras.model.includes('/')) {
      const slashIdx = this.extras.model.indexOf('/');
      const providerPart = this.extras.model.substring(0, slashIdx);
      const modelPart = this.extras.model.substring(slashIdx + 1);

      // Try exact match first
      if (this.providers) {
        for (const p of this.providers) {
          if (p.id === providerPart && p.models[modelPart]) {
            return { providerID: providerPart, modelID: modelPart };
          }
        }
        // Fuzzy match
        const fuzzy = this.resolveModelFuzzy(this.extras.model);
        if (fuzzy) return fuzzy;
      }

      // Return as-is if no providers loaded or no fuzzy match
      return { providerID: providerPart, modelID: modelPart };
    }

    // Option 2: explicit providerId + modelId
    if (this.extras?.providerId && this.extras?.modelId) {
      return { providerID: this.extras.providerId, modelID: this.extras.modelId };
    }

    // Option 3: no model specified
    return undefined;
  }

  /**
   * Fuzzy-resolve a "provider/model" string against the loaded providers.
   */
  private resolveModelFuzzy(modelStr: string): { providerID: string; modelID: string } | undefined {
    if (!this.providers?.length) return undefined;

    const slashIdx = modelStr.indexOf('/');
    const inputProvider = modelStr.substring(0, slashIdx).toLowerCase();
    const inputModel = modelStr.substring(slashIdx + 1).toLowerCase();

    // Case-insensitive exact match
    for (const p of this.providers) {
      if (p.id.toLowerCase() === inputProvider) {
        for (const [id] of Object.entries(p.models)) {
          if (id.toLowerCase() === inputModel) {
            return { providerID: p.id, modelID: id };
          }
        }
      }
    }

    // Provider prefix match
    const matchingProviders = this.providers.filter(
      p => p.id.toLowerCase().startsWith(inputProvider),
    );

    if (matchingProviders.length === 1) {
      const provider = matchingProviders[0];

      // Substring match on model
      const matchingModels = Object.entries(provider.models).filter(([id, m]) => {
        return id.toLowerCase().includes(inputModel) || (m.name || '').toLowerCase().includes(inputModel);
      });

      if (matchingModels.length === 1) {
        return { providerID: provider.id, modelID: matchingModels[0][0] };
      }

      // Word-boundary matching for multi-word inputs like "glm 5.1"
      const words = inputModel.split(/[\s\-_.]+/).filter(w => w.length > 0);
      if (words.length > 1) {
        const wordMatches = Object.entries(provider.models).filter(([id, m]) => {
          const idLower = id.toLowerCase();
          const nameLower = (m.name || '').toLowerCase();
          return words.every(w => idLower.includes(w) || nameLower.includes(w));
        });
        if (wordMatches.length === 1) {
          return { providerID: provider.id, modelID: wordMatches[0][0] };
        }
      }
    }

    return undefined;
  }

  /**
   * Execute a prompt and return the final result as JSON.
   */
  private async executeNonStreaming(
    session: OpenCodeSession,
    prompt: string,
    res: Response,
  ): Promise<void> {
    const effectivePrompt = this.consumePendingHandoff(session, prompt);
    const promptBody: Record<string, unknown> = {
      parts: [{ type: 'text' as const, text: effectivePrompt }],
    };

    const model = this.buildModelSpec();
    if (model) {
      promptBody.model = model;
    }

    const result = await this.client!.session.prompt({
      path: { id: session.sdkSessionId },
      body: promptBody as any,
    });

    if (result.error) {
      res.status(500).json({
        error: 'OpenCode prompt failed',
        details: result.error,
      });
      return;
    }

    // Extract text from the response parts
    const response = result.data as any;
    let resultText = '';

    if (response?.parts && Array.isArray(response.parts)) {
      for (const part of response.parts) {
        if (part.type === 'text') {
          resultText += part.text ?? '';
        }
      }
    }

    await this.touchSession(session);
    res.status(200).json({
      resultText,
      sessionId: session.sdkSessionId,
      messageId: response?.info?.id,
    });
  }

  /**
   * Execute a prompt and stream OpenCode events as SSE.
   *
   * SSE event types:
   *  - `event`      – raw OpenCode event
   *  - `text`       – text part delta
   *  - `result`     – final assistant message
   *  - `error`      – error
   *  - `done`       – stream complete
   */
  private async executeStreaming(
    session: OpenCodeSession,
    prompt: string,
    res: Response,
  ): Promise<void> {
    initSSE(res);

    try {
      // Subscribe to events first so we don't miss any
      const eventResult = await this.client!.event.subscribe();

      const effectivePrompt = this.consumePendingHandoff(session, prompt);

      // Send the prompt asynchronously (non-blocking)
      const promptBody: Record<string, unknown> = {
        parts: [{ type: 'text' as const, text: effectivePrompt }],
      };

      const model = this.buildModelSpec();
      if (model) {
        promptBody.model = model;
      }

      // Use promptAsync to not block, then listen to events
      const promptResult = await this.client!.session.prompt({
        path: { id: session.sdkSessionId },
        body: promptBody as any,
      });

      if (promptResult.error) {
        writeSSE(res, 'error', {
          message: 'OpenCode prompt failed',
          details: promptResult.error,
        });
        writeSSE(res, 'done', {});
        res.end();
        return;
      }

      // Send the initial result info
      const response = promptResult.data as any;
      writeSSE(res, 'result', {
        messageId: response?.info?.id,
        sessionId: session.sdkSessionId,
      });

      // Extract and send text parts
      if (response?.parts && Array.isArray(response.parts)) {
        for (const part of response.parts) {
          if (part.type === 'text') {
            writeSSE(res, 'text', { text: part.text ?? '' });
          } else {
            writeSSE(res, 'part', part);
          }
        }
      }

      // Forward live events for a short window to capture streaming updates
      const eventTimeout = setTimeout(() => {
        // Stop listening after events settle
      }, 30000); // 30s event window

      try {
        for await (const rawEvt of eventResult.stream as AsyncIterable<unknown>) {
          const evt = rawEvt as any;

          // Forward all events
          writeSSE(res, 'event', evt);

          // Extract text deltas
          if (evt.type === 'message.part.updated' && evt.properties?.part?.type === 'text') {
            writeSSE(res, 'text', {
              text: evt.properties.delta ?? evt.properties.part.text ?? '',
            });
          }

          // Check for completion
          if (evt.type === 'message.completed' || evt.type === 'session.updated') {
            const msgInfo = evt.properties;
            if (msgInfo?.info?.role === 'assistant' && msgInfo?.info?.time?.completed) {
              break;
            }
          }
        }
      } finally {
        clearTimeout(eventTimeout);
      }

      writeSSE(res, 'done', { sessionId: session.sdkSessionId });
      await this.touchSession(session);
    } catch (error: any) {
      writeSSE(res, 'error', {
        message: error?.message ?? String(error),
      });
    } finally {
      res.end();
    }
  }

  /**
   * Look up a session in memory; if missing, rehydrate from the store.
   * OpenCode itself preserves the conversation history on its own
   * server; we just need the sessionId pointer.
   */
  private async resolveSession(instanceId: string): Promise<OpenCodeSession | undefined> {
    if (!instanceId) return undefined;
    const inMem = this.sessions.get(instanceId);
    if (inMem) return inMem;
    if (!this.sessionStore) return undefined;
    const row = await this.sessionStore.getExternalSession(instanceId);
    if (!row || row.agentType !== 'opencode' || !row.sdkSessionId) return undefined;
    const session: OpenCodeSession = {
      instanceId: row.instanceId,
      sdkSessionId: row.sdkSessionId,
    };
    this.sessions.set(instanceId, session);
    return session;
  }

  public async restorePersistedSessions(): Promise<void> {
    if (!this.sessionStore) return;
    const rows = await this.sessionStore.listExternalSessionsByType('opencode');
    for (const row of rows) {
      if (row.agentId !== this.agentId) continue;
      if (!row.sdkSessionId) continue;
      if (this.sessions.has(row.instanceId)) continue;
      this.sessions.set(row.instanceId, {
        instanceId: row.instanceId,
        sdkSessionId: row.sdkSessionId,
      });
    }
    if (rows.length > 0) {
      console.log(`[OpenCodeAgentHandler] Restored ${rows.length} persisted session(s)`);
    }
  }

  /**
   * Produce a short handoff summary by asking the OpenCode session
   * for a compact summary. Returns null if the session is unknown.
   */
  public async getSummary(instanceId: string): Promise<SummaryResult | null> {
    const session = await this.resolveSession(instanceId);
    if (!session) return null;
    if (!this.client) {
      return {
        summary: 'OpenCode client not available.',
        agentId: this.agentId,
        agentType: 'opencode',
        instanceId,
      };
    }

    const summaryPrompt = `Please provide a BRIEF summary (2-3 sentences max) of:
1. What we've been working on
2. Key context the next agent should know
3. Any open tasks or next steps

Be concise but include important details like file paths, goals, and decisions made.`;

    const promptBody: Record<string, unknown> = {
      parts: [{ type: 'text' as const, text: summaryPrompt }],
    };
    const model = this.buildModelSpec();
    if (model) promptBody.model = model;

    try {
      const result = await this.client.session.prompt({
        path: { id: session.sdkSessionId },
        body: promptBody as any,
      });
      if (result.error) {
        return {
          summary: `Summary unavailable: ${JSON.stringify(result.error)}`,
          agentId: this.agentId,
          agentType: 'opencode',
          instanceId,
        };
      }
      const response = result.data as any;
      let text = '';
      if (response?.parts && Array.isArray(response.parts)) {
        for (const p of response.parts) {
          if (p.type === 'text') text += p.text ?? '';
        }
      }
      const trimmed = text.length > 600 ? text.substring(0, 597) + '...' : text;
      return {
        summary: trimmed || 'Session produced no summary text.',
        agentId: this.agentId,
        agentType: 'opencode',
        instanceId,
      };
    } catch (err: any) {
      return {
        summary: `Summary unavailable: ${err?.message ?? String(err)}`,
        agentId: this.agentId,
        agentType: 'opencode',
        instanceId,
      };
    }
  }

  /**
   * Get a session by instance ID (useful for testing and external inspection).
   */
  public getSession(instanceId: string): OpenCodeSession | undefined {
    return this.sessions.get(instanceId);
  }
}

export default OpenCodeAgentHandler;
