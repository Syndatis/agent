import { promises as fs } from 'fs';
import * as path from 'path';
import { fileURLToPath } from 'url';

import { FileService } from '@syndatis-agent/core/services';
import { AgentConfig } from '@syndatis-agent/core/types/agent';

import { AgentHandler } from './AgentHandler.js';

const __filename = fileURLToPath(import.meta.url);
const __dirname = path.dirname(__filename);

interface HandlerConfig {
  agentId: string;
  path: string;
  config: AgentConfig;
  extras?: Record<string, unknown>;
}

export class AgentHandlerLoader {
  private handlers: Map<string, AgentHandler> = new Map();

  public async loadHandlers(configFile: string): Promise<void> {
    try {
      const configPath = path.resolve(FileService.getSynagentDir(), configFile);
      const data = await fs.readFile(configPath, 'utf-8');
      const config = JSON.parse(data);

      if (!config.handlers || !Array.isArray(config.handlers)) {
        throw new Error('Invalid handler config: "handlers" array not found.');
      }

      for (const handlerConfig of config.handlers as HandlerConfig[]) {
        try {
          if (!/^[A-Za-z0-9_-]+$/.test(handlerConfig.agentId)) {
            throw new Error(`Invalid configured agentId '${handlerConfig.agentId}'.`);
          }
          let handlerPath = handlerConfig.path;
          // If the path is relative, resolve it against the config file's directory.
          if (handlerPath.startsWith('./') || handlerPath.startsWith('../')) {
            handlerPath = path.resolve(path.dirname(configPath), handlerPath);
          } else if (handlerPath.startsWith("#")) {
            handlerPath = path.resolve(path.resolve(__dirname, "../handlers"), handlerPath.substring(1));
          }
          console.log(`Attempting to load agent handler from path: ${handlerPath}`);
          const module = await import(handlerPath);
          const handlerClass = module.default;

          if (!handlerClass) {
            console.warn(`No default export found for handler at ${handlerPath}. Skipping.`);
            continue;
          }

          const handlerInstance: AgentHandler = new handlerClass();
          // The configuration describes registrations, not merely class
          // defaults. This permits several independently configured instances
          // of one handler class without silently collapsing in the Map.
          handlerInstance.agentId = handlerConfig.agentId;
          await handlerInstance.initialize(handlerConfig.config, handlerConfig.extras);

          if (this.handlers.has(handlerInstance.agentId)) {
            console.warn(`Duplicate agentId found: ${handlerInstance.agentId}. Overwriting.`);
          }

          this.handlers.set(handlerInstance.agentId, handlerInstance);
          console.log(`Loaded agent handler: ${handlerInstance.name}`);
        } catch (err) {
          console.warn(`Failed to load handler with agentId '${handlerConfig.agentId}' from path '${handlerConfig.path}': ${err}. Skipping.`);
          // Continue loading other handlers
        }
      }
    } catch (error) {
      console.error('Failed to load agent handlers config:', error);
      throw error;
    }
  }

  public getHandler(agentId: string): AgentHandler | undefined {
    return this.handlers.get(agentId);
  }

  public listAvailableAgents(): { agentId: string; name: string; description: string; agentType?: string }[] {
    return Array.from(this.handlers.values()).map(h => ({
      agentId: h.agentId,
      name: h.name,
      description: h.description,
      agentType: h.agentType ?? 'core',
    }));
  }

  /**
   * Shut down all handlers that support graceful shutdown.
   */
  public async shutdownAll(): Promise<void> {
    for (const handler of this.handlers.values()) {
      if (handler.shutdown) {
        try {
          await handler.shutdown();
        } catch (err) {
          console.warn(`Error shutting down handler ${handler.agentId}:`, err);
        }
      }
    }
  }
}
