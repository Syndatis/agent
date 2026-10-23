/**
 * A spawned MCP server may answer with more than 10 MiB. From 1.32 the SDK
 * caps a stdio message at 10 MiB by default and kills the server past it;
 * after the upgrade the knowledge engine, whose queries answer ~34 MiB, died
 * on every start ("MCP error -32000: Connection closed"). Both stdio clients
 * set their own, larger bound.
 */
import path from 'node:path';
import { fileURLToPath } from 'node:url';

import { afterEach, describe, expect, it } from 'vitest';

import { MCPClientWrapper } from '../../src/classes/MCPClientWrapper.js';
import { GrizabellaClient } from '../../src/services/knowledge/GrizabellaClient.js';

const server = path.join(path.dirname(fileURLToPath(import.meta.url)), '../fixtures/big-answer-mcp-server.mjs');
/** The SDK's default cap: each answer here is past it. */
const TEN_MIB = 10 * 1024 * 1024;
const closers: Array<() => Promise<unknown>> = [];
afterEach(async () => {
  await Promise.all(closers.splice(0).map((close) => close().catch(() => {})));
});

describe('a stdio MCP answer over 10 MiB', () => {
  it('reaches a configured MCP server tool', async () => {
    const w = new MCPClientWrapper();
    closers.push(() => w.close());
    await w.initializeClientsFromConfig({ servers: [{ name: 'big', command: process.execPath, args: [server] }] } as never);
    expect(w.getConnectionError('big')).toBeUndefined();
    const result = (await w.executeTool('big', 'big', {})) as { content: Array<{ text: string }> };
    expect(result.content[0].text.length).toBeGreaterThan(TEN_MIB);
  }, 60_000);

  it('reaches the knowledge engine', async () => {
    const client = new GrizabellaClient({ command: process.execPath, args: [server], dbPath: 'unused' });
    closers.push(() => client.close());
    const types = await client.listObjectTypes();
    // Every one of the answer's 12,288 entries arrived (12 MiB in all).
    expect(types).toHaveLength(12 * 1024);
  }, 60_000);
});
