import DelegatingAgent from '@syndatis-agent/core/agents/DelegatingAgent';
import { MCPClientWrapper, PersonaExecutorFactory } from '@syndatis-agent/core/classes';
import BaseLLMExecutor from '@syndatis-agent/core/classes/BaseLLMExecutor';
import { SpeechService } from "@syndatis-agent/core/classes/SpeechService";
import { CompoundInstrumentation, ConsoleInstrumentation, LangfuseInstrumentation } from "@syndatis-agent/core/lib";
import { NextFunction, Request, Response } from "express";

import BaseAgentHandler from "./BaseAgentHandler.js";


export class DelegatingAgentHandler extends BaseAgentHandler {
  public agentId = "delegatingAgent";
  public readonly name = "Delegating Agent";
  public readonly description =
    "Streamlines interactions between user and system.";
  

  public async createAgent(
    req: Request,
    res: Response,
    next: NextFunction
  ): Promise<void> {
    try {
      if (this.config === undefined) {
        throw new Error("Agent configuration is not initialized.");
      }
      const mcpWrapper = new MCPClientWrapper(this.config.selectedServerNames);
      await mcpWrapper.initializeClients();
      const llmExecutor = (await PersonaExecutorFactory.createExecutor(
        this.config,
        mcpWrapper
      )) as BaseLLMExecutor;

      // By default the delegate uses the same model/tool configuration as
      // the supervisor. Deployments that want a distinct delegate can load
      // this handler twice with a different config; the open server never
      // reaches into a proprietary persona by filename.
      const delegateMcpWrapper = new MCPClientWrapper(this.config.selectedServerNames);
      await delegateMcpWrapper.initializeClients();
      const delegateExecutor = (await PersonaExecutorFactory.createExecutor(
        this.config,
        delegateMcpWrapper
      )) as BaseLLMExecutor;

      llmExecutor.setAutoPerformTool(true);
      delegateExecutor.setAutoPerformTool(true);

      let guidelines = `As a supervisor agent, your responsibilities are:
1. Handle incomplete user instructions by ensuring the executor agent exhausts all avenues of querying tools and interpreting responses
2. When the executor asks for permission/confirmation on simple/obvious queries, encourage it to proceed independently
3. Always strip technical details (query contents, tool call parameters, JSON values) from user communications
4. Present obtained results and required data to the user using clear, human-friendly language
5. Batch backend operations efficiently to minimize user interruptions`;
      if (this.extras && typeof(this.extras.guidelines) === "string") {
        guidelines = this.extras.guidelines as string;
      }

      const agentInstance = new DelegatingAgent(
        llmExecutor,
        delegateExecutor,
        guidelines
      );

      const consoleInstr = new ConsoleInstrumentation();
      const langfuseInstr = new LangfuseInstrumentation();
      const compoundInstr = new CompoundInstrumentation([consoleInstr, langfuseInstr]);
      agentInstance.setInstrumentation(compoundInstr);

      this.createAndRegisterAgent(agentInstance, req, res);
      
      // Initialize speech service for audio processing
      this.speechService = new SpeechService();
      await this.speechService.initializeSTT({
        id: 'local-whisper-stt',
        name: 'Local Faster Whisper STT',
        provider: 'faster-whisper',
        metadata: {
          modelPath: process.env.WHISPER_MODEL_PATH || '/home/dev/whisper.cpp/models/ggml-large-v3-turbo-q5_0.bin',
          defaultLanguage: 'auto'
        }
      });
    } catch (error) {
      next(error);
    }
  }

  public async executeCommand(
    req: Request,
    res: Response,
    next: NextFunction
  ): Promise<void> {
    try {
      const { agentInstanceId } = req.params;
      const { parameters, attachments } = req.body;
      const agent = this.getAgentInstance(typeof agentInstanceId === 'string' ? agentInstanceId : agentInstanceId[0]);

      if (!agent) {
        res.status(404).json({ error: "Agent instance not found." });
        return;
      }

      // Process parameters into input text
      let inputText = this.processParameters(parameters || {});

      // Handle audio file if present in parameters or attachments
      try {
        const audioText = await this.processAudioData(parameters, attachments, this.speechService);
        if (audioText) {
          inputText = audioText;
        }
      } catch (error) {
        console.error("[DelegatingAgentHandler] Error during audio processing:", error);
        throw error;
      }

      const agentResponse = await agent.execute({
        instruction: inputText,
        language: this.linguisticProcessor ? await this.linguisticProcessor.identifyLanguage(inputText) : "??",
      });

      const languageResult = await this.processLanguage(inputText, agentResponse, this.linguisticProcessor);

      res.status(200).json({
        resultText: languageResult.resultText,
        originalQueryLanguage: languageResult.originalQueryLanguage,
        responseLanguage: languageResult.responseLanguage,
      });
    } catch (error) {
      next(error);
    }
  }

}

export default DelegatingAgentHandler;
