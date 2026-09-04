import StructurizingAgent from '@syndatis-agent/core/agents/StructurizingAgent';
import { NextFunction, Request, Response } from 'express';

import { AgentHandler } from '../core/AgentHandler.js';

import BaseAgentHandler from './BaseAgentHandler.js';

export class StructurizingAgentHandler extends BaseAgentHandler implements AgentHandler {
  public agentId: string = 'neuca';
  public readonly name: string = 'Structurizing Agent';
  public readonly description: string = 'An agent that extracts structured data from a URL or file.';

  public async createAgent(req: Request, res: Response, next: NextFunction): Promise<void> {
    try {
      if (!this.extras || !this.extras.schema) {
        throw new Error('Schema is required for StructurizingAgent');
      }
      if(!this.executor) {
        throw new Error('LLM Executor not initialized');
      }

      const agent = new StructurizingAgent(this.executor, this.extras.schema as { name: string, schema: Record<string, unknown> });
      if (this.extras.prompt) {
        agent.setExecutionPrompt(this.extras.prompt as string);
      }
            
      this.createAndRegisterAgent(agent, req, res);
    } catch (error) {
      next(error);
    }
  }

  public async executeCommand(req: Request, res: Response, next: NextFunction): Promise<void> {
    try {
      const { agentInstanceId } = req.params;
      if (!agentInstanceId) {
        throw new Error('Agent instance ID is required');
      }

      const agent = this.getAgentInstance(typeof agentInstanceId === 'string' ? agentInstanceId : agentInstanceId[0]);
      if (!agent) {
        res.status(404).json({ error: 'Agent instance not found' });
        return;
      }

      const { url, filename, file } = req.body;

      // Validate input
      if (!url && !(filename && file)) {
        res.status(400).json({
          error: 'Invalid input: must provide either "url" or both "filename" and "file"'
        });
        return;
      }

      const input = url ? { url } : { filename, file };
      const result = await agent.execute(input);

      res.status(200).json(JSON.parse(result.content));
    } catch (error) {
      next(error);
    }
  }
}

export default StructurizingAgentHandler;
