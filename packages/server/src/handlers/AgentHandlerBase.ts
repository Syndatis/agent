import type { LLMAgent } from '@syndatis-agent/core/classes/LLMAgent';
import type { AgentConfig } from '@syndatis-agent/core/types/agent';
import type { NextFunction, Request, Response } from 'express';

import type { AgentBackendType, AgentHandler } from '../core/AgentHandler.js';
import type { LinguisticProcessor } from '../server/LinguisticProcessor.js';
import type { SessionStore } from '../services/SessionStore.js';
import type { HandoffContext } from '../types/external-agent.js';

/** Shared request/session plumbing for core, workflow, and SDK-backed handlers. */
export abstract class AgentHandlerBase implements AgentHandler {
  public abstract agentId: string;
  public abstract readonly name: string;
  public abstract readonly description: string;
  public abstract readonly agentType: AgentBackendType;

  protected linguisticProcessor: LinguisticProcessor | undefined;
  protected sessionStore: SessionStore | undefined;

  public abstract initialize(
    config: AgentConfig,
    extras: Record<string, unknown> | undefined,
  ): Promise<void>;

  public abstract createAgent(req: Request, res: Response, next: NextFunction): Promise<void>;
  public abstract executeCommand(req: Request, res: Response, next: NextFunction): Promise<void>;

  public getAgentInstance(_instanceId: string): LLMAgent | undefined {
    return undefined;
  }

  public setLinguisticProcessor(processor: LinguisticProcessor): void {
    this.linguisticProcessor = processor;
  }

  public getLinguisticProcessor(): LinguisticProcessor | undefined {
    return this.linguisticProcessor;
  }

  public setSessionStore(store: SessionStore): void {
    this.sessionStore = store;
  }

  protected resolveInstanceId(req: Request): string {
    return (
      (req.params && (req.params as Record<string, string>).agentInstanceId)
      || req.session?.activeAgent?.instanceId
      || ''
    );
  }

  protected extractHandoff(body: unknown): HandoffContext | undefined {
    if (!body || typeof body !== 'object') return undefined;
    const value = (body as Record<string, unknown>).handoffContext;
    if (!value || typeof value !== 'object') return undefined;
    const context = value as Partial<HandoffContext>;
    if (typeof context.summary !== 'string' || !context.summary.trim()) return undefined;
    return context as HandoffContext;
  }

  protected formatHandoffPrompt(context: HandoffContext): string {
    const parts = [
      `[Handoff from previous agent${context.sourceAgentId ? ` (${context.sourceAgentId})` : ''}]`,
      context.summary,
    ];
    if (context.result !== undefined && context.result !== null) {
      const result = typeof context.result === 'string'
        ? context.result
        : JSON.stringify(context.result, null, 2);
      parts.push('', 'Prior result:', result.length > 4000 ? `${result.substring(0, 4000)}...` : result);
    }
    return parts.join('\n');
  }

  protected extractPrompt(parameters: Record<string, unknown> | undefined): string | null {
    if (!parameters) return null;
    for (const key of ['instruction', 'query', 'question']) {
      const value = parameters[key];
      if (typeof value === 'string' && value.trim()) return value.trim();
    }
    const parts = Object.entries(parameters)
      .filter(([, value]) => value !== undefined && value !== null && value !== '')
      .map(([key, value]) => `${key}: ${typeof value === 'object' ? JSON.stringify(value) : String(value)}`);
    return parts.length > 0 ? parts.join('\n') : null;
  }
}
