import type { NativePlugin, NativePluginContext } from '../../types.js';

import { resolveWebAccessConfig, type WebAccessConfig } from './config.js';
import { createFetchContentTool } from './fetch_content.js';
import { createWebSearchTool } from './web_search.js';

export function createWebAccessPlugin(): NativePlugin {
  let resolved: WebAccessConfig | undefined;
  const getConfig = (): WebAccessConfig => {
    if (!resolved) {
      throw new Error("web-access plugin used before initialize() ran.");
    }
    return resolved;
  };

  const tools = [createWebSearchTool(getConfig), createFetchContentTool(getConfig)];

  return {
    name: 'web-access',
    version: '0.1.0',
    description: 'Native web search and content extraction (Exa / Perplexity / Jina).',
    abilities: {
      'internet:search': ['web_search'],
      'internet:fetch': ['fetch_content'],
    },
    tools,
    initialize(ctx: NativePluginContext): void {
      resolved = resolveWebAccessConfig(ctx.config, ctx.env);
    },
  };
}
