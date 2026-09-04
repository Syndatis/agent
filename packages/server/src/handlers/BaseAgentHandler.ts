import crypto from 'crypto';
import { promises as fsPromises } from "fs";
import os from "os";
import path from 'path';

import { MCPClientWrapper, PersonaExecutorFactory } from '@syndatis-agent/core/classes';
import { LLMAgent } from '@syndatis-agent/core/classes/LLMAgent';
import { LLMExecutor } from '@syndatis-agent/core/classes/LLMExecutor';
import { SpeechService } from "@syndatis-agent/core/classes/SpeechService";
import { ConsoleInstrumentation, FileInstrumentation, CompoundInstrumentation } from '@syndatis-agent/core/lib';
import { FileService } from '@syndatis-agent/core/services';
import { AgentConfig } from '@syndatis-agent/core/types/agent';
import "express-session";
import { NextFunction , Request, Response } from 'express';

import type { LinguisticProcessor } from '../server/LinguisticProcessor.js';
import type { SummaryResult } from '../types/external-agent.js';

import { AgentHandlerBase } from './AgentHandlerBase.js';

declare module "express-session" {
  interface SessionData {
    activeAgent?: {
      agentId: string,
      instanceId: string
    }
  }
}

export abstract class BaseAgentHandler extends AgentHandlerBase {
  abstract agentId: string;
  abstract readonly name: string;
  abstract readonly description: string;
  readonly agentType = 'core' as const;

  protected config: AgentConfig | undefined;
  protected mcpWrapper: MCPClientWrapper | undefined;
  protected executor: LLMExecutor | undefined;
  protected agentInstances: Map<string, LLMAgent> = new Map();
  protected extras: Record<string, unknown> | undefined;
  protected speechService: SpeechService | null = null;
  /** Pending handoff prompts, keyed by instance ID, consumed on first executeCommand. */
  protected pendingHandoffs: Map<string, string> = new Map();

  public async initialize(config: AgentConfig, extras : Record<string, unknown> | undefined): Promise<void> {
    this.config = config;
    this.mcpWrapper = new MCPClientWrapper(config.selectedServerNames);
    this.executor = await PersonaExecutorFactory.createExecutor(config, this.mcpWrapper);
    this.extras = extras;
  }

  public abstract createAgent(req: Request, res: Response, next: NextFunction): Promise<void>;
  public abstract executeCommand(req: Request, res: Response, next: NextFunction): Promise<void>;

  public getAgentInstance(instanceId: string): LLMAgent | undefined {
    return this.agentInstances.get(instanceId);
  }

  protected createAndRegisterAgent(agent: LLMAgent, req: Request, res: Response): void {
    const instanceId = crypto.randomUUID();
    agent.setInstrumentation(new CompoundInstrumentation([
      new ConsoleInstrumentation(),
      new FileInstrumentation(path.resolve(FileService.getSynagentDir(), "logs"))
    ]));
    this.agentInstances.set(instanceId, agent);

    // If the request carries a handoff context, stash the prompt so the
    // subclass's next executeCommand can fold it in via consumePendingHandoff.
    const handoff = this.extractHandoff(req.body);
    if (handoff) {
      this.pendingHandoffs.set(instanceId, this.formatHandoffPrompt(handoff));
    }

    if (req.session) {
      req.session.activeAgent = {
        agentId: this.agentId,
        instanceId: instanceId,
      };
    }

    // Non-workflow core agents hold in-memory conversation state that
    // can't be meaningfully reconstructed from a few columns. The server
    // persists full state only for workflows (see WorkflowAgentHandler).

    res.status(201).json({
      message: `Agent '${this.name}' (instance ${instanceId}) created and associated with session.`,
      agentInstanceId: instanceId,
      agentId: this.agentId,
      hasHandoff: !!handoff,
    });
  }

  /**
   * Produce a summary of a running core agent's conversation. Uses the
   * agent's executor to self-summarize via a one-shot prompt that does
   * NOT get appended to the persistent message history.
   */
  public async getSummary(instanceId: string): Promise<SummaryResult | null> {
    const agent = this.agentInstances.get(instanceId);
    if (!agent) return null;

    const executor = agent.getExecutor();
    const summaryPrompt = `Please provide a BRIEF summary (2-3 sentences max) of:
1. What we've been working on
2. Key context the next agent should know
3. Any open tasks or next steps

Be concise but include important details like file paths, goals, and decisions made.`;

    // Snapshot/restore the message history so this probe doesn't pollute
    // the running conversation. With chat-completions semantics every turn
    // is appended to `messages` — there is no "save off" switch any more.
    const snapshot = [...executor.getMessages()];
    try {
      const response = await executor.execute(summaryPrompt);
      const text = typeof response === 'string' ? response : (response as any)?.content ?? '';
      const trimmed = text.length > 600 ? text.substring(0, 597) + '...' : text;
      return {
        summary: trimmed || 'Session produced no summary text.',
        agentId: this.agentId,
        agentType: 'core',
        instanceId,
      };
    } catch (err: any) {
      return {
        summary: `Summary unavailable: ${err?.message ?? String(err)}`,
        agentId: this.agentId,
        agentType: 'core',
        instanceId,
      };
    } finally {
      executor.clearMessages();
      for (const msg of snapshot) executor.addMessage(msg);
    }
  }

  /**
   * Subclasses call this right before invoking agent.execute() to
   * prepend any pending handoff prompt to the user's first input.
   * One-shot: consumed after use.
   */
  protected consumePendingHandoff(instanceId: string, userInput: string): string {
    const pending = this.pendingHandoffs.get(instanceId);
    if (!pending) return userInput;
    this.pendingHandoffs.delete(instanceId);
    return `${pending}\n\n---\n\n${userInput}`;
  }

  /**
   * Process key-value parameters into structured input text
   */
  protected processParameters(parameters: Record<string, any>): string {
    if (!parameters || Object.keys(parameters).length === 0) {
      return "";
    }

    const parts: string[] = [];
    
    // Process each parameter
    for (const [key, value] of Object.entries(parameters)) {
      if (key && value !== undefined && value !== null && value !== "") {
        // Skip file data URLs as they're handled separately
        if (typeof value === 'string' && value.startsWith('data:')) {
          continue;
        }
        
        // Format the parameter based on its type
        if (typeof value === 'boolean') {
          parts.push(`${key}: ${value ? 'yes' : 'no'}`);
        } else if (typeof value === 'number') {
          parts.push(`${key}: ${value}`);
        } else if (typeof value === 'string') {
          parts.push(`${key}: ${value}`);
        } else if (typeof value === 'object') {
          parts.push(`${key}: ${JSON.stringify(value)}`);
        } else {
          parts.push(`${key}: ${String(value)}`);
        }
      }
    }

    return parts.join('\n');
  }

  /**
   * Extract audio data from parameters or attachments
   */
  protected extractAudioData(parameters: Record<string, any>, attachments?: any[]): string | null {
    for (const [_key, value] of Object.entries(parameters)) {
      if (typeof value === 'string' && value.startsWith('data:audio/wav')) {
        const audioData = value.split(',')[1];
        return audioData;
      }
    }

    // Check for audio data in attachments
    if (attachments && Array.isArray(attachments)) {
      console.log("[DelegatingAgentHandler] extractAudioData - Attachments array length:", attachments.length);
      for (let i = 0; i < attachments.length; i++) {
        const attachment = attachments[i];
        if (attachment.fileName && attachment.fileName.toLowerCase().endsWith('.wav')) {
          return attachment.content;
        }
      }
    }
    return null;
  }

  /**
   * Process audio data from parameters or attachments
   */
  protected async processAudioData(
    parameters: Record<string, any>,
    attachments: any[] | undefined,
    speechService: SpeechService | null
  ): Promise<string> {
    let inputText = "";
    let tempWavDir: string | undefined;
    
    try {
      const audioData = this.extractAudioData(parameters, attachments);
      
      if (audioData) {
        const audioBuffer = Buffer.from(audioData, "base64");
        tempWavDir = await fsPromises.mkdtemp(path.join(os.tmpdir(), "session-wav-"));
        const tempWavFilePath = path.join(tempWavDir, "input.wav");
        await fsPromises.writeFile(tempWavFilePath, audioBuffer);
        console.log("[BaseAgentHandler] Written audio file to:", tempWavFilePath);
        
        if (!speechService || !speechService.isSTTInitialized()) {
          throw new Error("Speech-to-text service not initialized");
        }
        
        // Try using transcribeBuffer first (more efficient), fallback to file-based transcription
        let transcriptionResult;
        try {
          transcriptionResult = await speechService.transcribeBuffer(audioBuffer, 'audio/wav');
        } catch {
          transcriptionResult = await speechService.transcribe(tempWavFilePath);
        }
        
        if (!transcriptionResult) {
          throw new Error("Transcription returned null/undefined");
        } else if (!transcriptionResult.text) {
          throw new Error("Transcription result missing 'text' property, available properties:" + Object.keys(transcriptionResult));
        } else {
          inputText = transcriptionResult.text;
        }
      }
    } finally {
      if (tempWavDir) {
        await fsPromises.rm(tempWavDir, { recursive: true, force: true });
      }
    }
    
    return inputText;
  }

  /**
   * Process language identification and translation
   */
  protected async processLanguage(
    inputText: string,
    agentResponse: any,
    linguisticProcessor: LinguisticProcessor | undefined
  ): Promise<{ resultText: string; originalQueryLanguage: string; responseLanguage: string }> {
    const queryLanguage = linguisticProcessor ? await linguisticProcessor.identifyLanguage(inputText) : "??";
    
    let agentResponseText = "";
    if (typeof agentResponse === "string") {
      agentResponseText = agentResponse;
    } else if (agentResponse && typeof (agentResponse as any).result === "string") {
      agentResponseText = (agentResponse as any).result;
    } else if (agentResponse && typeof (agentResponse as any).content === "string") {
      agentResponseText = (agentResponse as any).content;
    }
    
    let finalResultText = agentResponseText;
    let responseLanguage = queryLanguage;
    
    if (linguisticProcessor) {
      responseLanguage = await linguisticProcessor.identifyLanguage(agentResponseText);
      
      if (queryLanguage !== responseLanguage && agentResponseText.trim() !== "") {
        finalResultText = await linguisticProcessor.translate(agentResponseText, queryLanguage);
      }
    }
    
    return {
      resultText: finalResultText,
      originalQueryLanguage: queryLanguage,
      responseLanguage: responseLanguage
    };
  }
}

export default BaseAgentHandler;
