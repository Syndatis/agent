/**
 * A chat attaches an MCP server it was not created with: a profiling chat
 * created with none never had rocprof-studio's tools, though the server was
 * configured and running.
 */

import type { Tool } from '@syndatis-agent/core/classes/LLMExecutor';
import type { MCPServerConfig } from '@syndatis-agent/core/classes/MCPClientWrapper';
import { describe, expect, it, vi } from 'vitest';

import { createMcpAttachTools, type McpConnection } from '../../../src/sessions/mcp-attach.js';

const servers: MCPServerConfig[] = [
  { name: 'rocprof-studio', type: 'http', url: 'http://127.0.0.1:8765/mcp', abilities: { 'profiler:read': ['capture_open'], 'profiler:profile': ['profile_run'] } },
  { name: 'Playwright', command: 'npx', abilities: { 'internet:browse': ['*'] } },
];

const tool = (name: string): Tool => ({ name, description: name, parameters: [], executor: async () => 'ok' });

function setup(connect: (server: string) => Promise<McpConnection>, attachedAtStart: string[] = []) {
  const tools = new Map<string, Tool>();
  const executor = {
    addTool: vi.fn((t: Tool) => tools.set(t.name, t)),
    getTool: (name: string) => tools.get(name),
  };
  const persisted: string[][] = [];
  const connections: McpConnection[] = [];
  const [list, attach] = createMcpAttachTools({
    executor: executor as never,
    attached: new Set(attachedAtStart),
    persist: async (s) => { persisted.push(s); },
    connections,
    readConfig: () => servers,
    connect,
  });
  const call = async (t: Tool, args: Record<string, unknown> = {}) => JSON.parse(String(await t.executor(args)));
  return { list, attach, tools, persisted, connections, call };
}

describe('mcp_attach', () => {
  it('names the servers the chat does not have yet in its description', () => {
    const { attach } = setup(vi.fn(), ['Playwright']);
    expect(attach.description).toContain('rocprof-studio (profiler:read, profiler:profile)');
    expect(attach.description).not.toContain('Playwright');
  });

  it("adds the server's tools, records the server with the chat and keeps the connection to close", async () => {
    const close = vi.fn(async () => {});
    const { list, attach, tools, persisted, connections, call } = setup(async () => ({ tools: [tool('capture_open'), tool('profile_run')], close }));
    expect(await call(attach, { server: 'rocprof-studio' })).toEqual({ ok: true, server: 'rocprof-studio', tools: ['capture_open', 'profile_run'] });
    expect([...tools.keys()]).toEqual(['capture_open', 'profile_run']);
    expect(persisted).toEqual([['rocprof-studio']]);
    expect(connections).toHaveLength(1);
    expect(connections[0].server).toBe('rocprof-studio');
    expect((await call(list)).servers).toEqual([
      expect.objectContaining({ name: 'rocprof-studio', transport: 'http', attached: true }),
      expect.objectContaining({ name: 'Playwright', transport: 'stdio', attached: false }),
    ]);
    // Asked again, it does not connect a second time.
    expect(await call(attach, { server: 'rocprof-studio' })).toMatchObject({ ok: true, note: expect.stringContaining('Already attached') });
    expect(connections).toHaveLength(1);
  });

  it('refuses a server that is not configured, and says why a connection gave no tools', async () => {
    const close = vi.fn(async () => {});
    const { attach, persisted, call } = setup(async () => ({ tools: [], error: 'connect ECONNREFUSED 127.0.0.1:8765', close }));
    expect(await call(attach, { server: 'nvidia-nsight' })).toMatchObject({ ok: false, error: expect.stringContaining('Configured: rocprof-studio, Playwright') });
    expect(await call(attach, { server: 'rocprof-studio' })).toMatchObject({ ok: false, error: expect.stringContaining('ECONNREFUSED') });
    expect(close).toHaveBeenCalled();
    expect(persisted).toEqual([]);
  });
});
