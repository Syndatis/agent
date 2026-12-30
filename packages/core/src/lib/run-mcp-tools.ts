/**
 * The MCP servers the current run has open.
 *
 * The ability registry is process-wide and holds one tool per name, so two
 * runs that each start Playwright would both resolve to whichever client
 * registered last, and lose it when that other run ends. A run carries its
 * own clients here instead: its states take a server's tools from them first,
 * and a workflow it spawns starts only the servers they lack.
 */
import { AsyncLocalStorage } from 'node:async_hooks';

import type { Tool } from '../classes/LLMExecutor.js';

/** Open MCP servers, by name (an `MCPClientWrapper` is one). */
export interface McpToolSource {
  /** The server's tools; undefined when this source does not have it open. */
  getToolsForServer(serverName: string): Tool[] | undefined;
}

const store = new AsyncLocalStorage<readonly McpToolSource[]>();

/** Run `fn` with exactly `sources` as its open MCP servers, whatever the caller had. */
export function runWithMcpTools<T>(sources: readonly McpToolSource[], fn: () => T): T {
  return store.run(sources, fn);
}

/** The current run's open MCP servers. */
export function getRunMcpTools(): readonly McpToolSource[] {
  return store.getStore() ?? [];
}

/** Whether the current run has `serverName` open. */
export function runHasMcpServer(serverName: string): boolean {
  return getRunMcpTools().some((source) => source.getToolsForServer(serverName) !== undefined);
}

/** The current run's own `toolName` of `serverName`, if it has that server open. */
export function findRunMcpTool(serverName: string, toolName: string): Tool | undefined {
  for (const source of getRunMcpTools()) {
    const tool = source.getToolsForServer(serverName)?.find((t) => t.name === toolName);
    if (tool) return tool;
  }
  return undefined;
}
