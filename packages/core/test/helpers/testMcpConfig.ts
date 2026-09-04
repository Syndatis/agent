/**
 * Test-scoped inline MCP server configurations.
 *
 * Tests that depend on a specific MCP server should pass one of these
 * configs to `MCPClientWrapper.initializeClientsFromConfig(...)`
 * instead of relying on the user's global `~/.synagent/mcp.json`.
 *
 * The commands point at the in-repo tool scripts so the tests are
 * self-contained within the monorepo: `npx ts-node` runs the TypeScript
 * server directly without requiring a prior build.
 */

import * as path from 'path';
import { fileURLToPath } from 'url';

import type { MCPConfig, MCPServerConfig } from '../../src/classes/MCPClientWrapper.js';

const __filename = fileURLToPath(import.meta.url);
const __dirname = path.dirname(__filename);

/** Absolute path to `packages/core/src/tools`. */
const TOOLS_DIR = path.resolve(__dirname, '..', '..', 'src', 'tools');

function tsNodeStdioServer(name: string, scriptRelToToolsDir: string, env?: Record<string, string>): MCPServerConfig {
  return {
    name,
    type: 'stdio',
    command: 'npx',
    args: ['ts-node', '--esm', path.join(TOOLS_DIR, scriptRelToToolsDir)],
    ...(env ? { env } : {}),
  };
}

/** WikipediaScraper running from `packages/core/src/tools/wikipedia_scraper_mcp_server.ts`. */
export function wikipediaScraperServer(): MCPServerConfig {
  return tsNodeStdioServer('WikipediaScraper', 'wikipedia_scraper_mcp_server.ts');
}

/** PythonSandbox running from `packages/core/src/tools/python_sandbox_mcp_server.ts`. */
export function pythonSandboxServer(mountDir?: string): MCPServerConfig {
  return tsNodeStdioServer(
    'python-sandbox-server',
    'python_sandbox_mcp_server.ts',
    mountDir ? { PYTHON_SANDBOX_MOUNT_DIR: mountDir } : undefined,
  );
}

/** SearXNG MCP server from the public npm package. */
export function searxngScraperServer(baseUrls?: string[]): MCPServerConfig {
  const defaultUrls = [
    'https://search.inetol.net',
    'https://priv.au',
    'https://searx.be',
    'https://search.hbubli.cc',
  ];
  return {
    name: 'SearXNGScraper',
    type: 'stdio',
    command: 'npx',
    args: ['mcp-searxng-public@latest'],
    env: { SEARXNG_BASE_URL: (baseUrls ?? defaultUrls).join(';') },
  };
}

/** Compose a MCPConfig from a list of server builders. */
export function buildTestMcpConfig(...servers: MCPServerConfig[]): MCPConfig {
  return { servers };
}
