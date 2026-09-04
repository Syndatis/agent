import { LLMAgent } from '@syndatis-agent/core/classes/LLMAgent';
import { LLMExecutor, Message } from '@syndatis-agent/core/classes/LLMExecutor';
import { ContextLimitCheck, ContextCondensationResult, TokenTrackingStatus, TokenUsage } from '@syndatis-agent/core/lib/token-counting/types';
import { Request, Response, NextFunction } from 'express';

import BaseAgentHandler from './BaseAgentHandler.js';

// A mock LLMExecutor for testing purposes
class MockLLMExecutor implements LLMExecutor {
  getCurrentTokenUsage(): TokenUsage | null {
    return null;
  }
  getTokenUsagePercentage(): number {
    return 0;
  }
  estimatePromptTokens(_prompt: string): Promise<number> {
    return Promise.resolve(0);
  }
  estimateTokensForMessages(_messages: Message[]): Promise<number> {
    return Promise.resolve(0);
  }
  setMaxContextSize(_size: number | null): void {}
  getMaxContextSize(): number | null {
    return 0;
  }
  checkContextLimit(_prompt?: string): Promise<ContextLimitCheck> {
    return Promise.resolve({
      availableTokens: 0,
      condensingRequired: false,
      estimatedTokens: 0,
      maxContextSize: 0,
      willExceedLimit: false,
    });
  }
  condenseContextIfNeeded(_prompt: string): Promise<ContextCondensationResult> {
    return Promise.resolve({
      condensedMessageCount: 0,
      condensedTokens: 0,
      condensingApplied: false,
      originalTokens: 0,
      preservedMessageCount: 0,
      strategy: "none",
    });
  }
  setTokenTrackingEnabled(_enabled: boolean): void {}
  getTokenTrackingStatus(): TokenTrackingStatus {
    return {
      currentUsage: {
        inputTokens: 0,
        outputTokens: 0,
        timestamp: new Date(),
        totalTokens: 0,
      },
      enabled: false,
      maxContextSize: 0,
      trackingSince: new Date(),
    };
  }
  public getName = () => "MockExecutor";
  public setName = (_name: string) => {};
  public canUseTools = () => false;
  public addTool = (_tool: any) => {};
  public getTool = (_name: string) => undefined;
  public listTools = () => [];
  public clearTools = () => {};
  public setAutoPerformTool = (_perform: boolean) => {};
  public setToolUseFilter = (_filter: any) => {};
  public setParams = (_params: any) => {};
  public setSystemPrompt = (_prompt: string) => {};
  public setStructuredOutput = (_schema: any) => {};
  public setThinking = (_parameters: any) => {};
  public addMessage = (_message: any) => {};
  public getMessages = () => [];
  public clearMessages = () => {};
  public execute = async (_prompt: string) => ({ content: "Mock response" });
  public registerToolResponse = async (
    _tool_call_id: string,
    _toolResponse: string
  ) => ({ content: "Mock response" });
  public setAlternateToolProvider = (_provider: any) => {};
  public setInstrumentation = (_instrumentation: any) => {};
  public executeStreaming = async (_prompt: string, _chunkHandler: any) => ({
    content: "Mock response",
  });
  public addFile = async (_fileName: string, _content: string | Buffer) => {};
  public removeFile = (_fileName: string) => {};
  public listFiles = () => [];
  public setFiles = (_files: Record<string, string>) => {};
  public clearFiles = () => {};
  public setModel = (_model: string) => {};
  public getModel = () => "mock-model";
  public getParams = () => {
    return { model: "mock-model" };
  };
  public getSystemPrompt = () => "Mock system prompt";

  // Tool response limit
  public setToolResponseLimit = (_tokens: number) => {};

  // Interrupt methods
  private interrupted = false;
  private interruptReason: string | null = null;

  public interrupt = (reason?: string) => {
    this.interrupted = true;
    this.interruptReason = reason || null;
  };

  public clearInterrupt = () => {
    this.interrupted = false;
    this.interruptReason = null;
  };

  public isExecutionInterrupted = () => {
    return this.interrupted;
  };

  public getInterruptReason = () => {
    return this.interruptReason;
  };

  public checkForInterruption = () => {
    if (this.interrupted) {
      throw new Error(
        `Execution interrupted: ${this.interruptReason || "No reason provided"}`
      );
    }
  };

  // Conversation collapse — used by the StateMachineAgent's overflow
  // recovery path. The mock just returns a no-op result so the
  // interface contract holds; nothing in this test handler actually
  // triggers recovery.
  public collapseHistoryToSingleUserMessage = (
    _label?: string,
    _options?: { maxChars?: number },
  ) => {
    return Promise.resolve({
      originalCount: 0,
      collapsedCount: 0,
      originalChars: 0,
      collapsedChars: 0,
    });
  };
}

// A mock LLMAgent for testing purposes
class MockLLMAgent extends LLMAgent {
    constructor() {
        super(new MockLLMExecutor(), "MockAgent");
    }

    async execute(_input: any): Promise<any> {
        return { result: "Test agent executed successfully." };
    }
}

export class TestAgentHandler extends BaseAgentHandler {
  public agentId = 'testAgent';
  public readonly name = 'Test Agent';
  public readonly description = 'A simple agent for testing purposes.';

  public async createAgent(req: Request, res: Response, next: NextFunction): Promise<void> {
    try {
      const agentInstance = new MockLLMAgent();
      this.createAndRegisterAgent(agentInstance, req, res);
    } catch (error) {
      next(error);
    }
  }

  public async executeCommand(req: Request, res: Response, _next: NextFunction): Promise<void> {
    res.status(200).json({ resultText: 'Test agent executed successfully.' });
  }
}

export default TestAgentHandler;
