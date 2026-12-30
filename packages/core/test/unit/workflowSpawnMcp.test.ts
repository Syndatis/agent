/**
 * A workflow spawned in-process (a persona's workflow tool, a delegate, an
 * ad-hoc workflow) gets the MCP servers its abilities call for, its own rather
 * than another run's, and a closed client leaves nothing in the ability
 * registry.
 */
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { fileURLToPath } from 'node:url';

import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';

import { AbilityRegistry, getAbilityRegistry, resetAbilityRegistry } from '../../src/abilities/AbilityRegistry.js';
import { spawnWorkflowOnExecutor } from '../../src/agents/workflow-spawn.js';
import BaseLLMExecutor from '../../src/classes/BaseLLMExecutor.js';
import type { Response, Tool } from '../../src/classes/LLMExecutor.js';
import { MCPClientWrapper } from '../../src/classes/MCPClientWrapper.js';
import { runWithMcpTools } from '../../src/lib/run-mcp-tools.js';
import { FileService } from '../../src/services/FileService.js';
import { formatAbilityCatalogue } from '../../src/services/WorkflowEditorPrompt.js';
import type { StateGraphConfig } from '../../src/types/state-machine.js';

const server = path.join(path.dirname(fileURLToPath(import.meta.url)), '../fixtures/pid-mcp-server.mjs');
const BROWSER = { name: 'Browser', command: process.execPath, args: [server], abilities: { 'internet:browse': ['browser_*'] } };

const GRAPH: StateGraphConfig = {
  name: 'browse', version: '1.0.0', initialState: 'work',
  states: [
    { type: 'SimpleTask', name: 'work', description: 'w', prompt: 'p', abilities: ['internet:browse'], transitions: [{ name: 'finish', target: 'done' }] },
    { type: 'End', name: 'done', description: 'd' },
  ],
};

const registered = () => getAbilityRegistry().getToolsForAbility('internet:browse').map((t) => t.tool);
const pidOf = async (tool: Tool | undefined) => /pid=(\d+)/.exec(JSON.stringify(await tool?.executor({})))?.[1];

/** Calls the browser tool, then waits for `hold`, calls it again, and finishes. */
class Browsing extends BaseLLMExecutor {
  pids: Array<string | undefined> = [];
  constructor(private readonly hold: () => Promise<unknown> = async () => {}) { super(); }
  async execute(): Promise<Response> {
    const tool = this.listTools().find((t) => t.name === 'browser_pid');
    this.pids.push(await pidOf(tool));
    await this.hold();
    this.pids.push(await pidOf(tool));
    await this.listTools().find((t) => t.name === 'finish')?.executor({});
    return { content: '' };
  }
}

let dir: string;
const clients: MCPClientWrapper[] = [];
const configure = (...servers: object[]) => fs.writeFileSync(path.join(dir, 'mcp.json'), JSON.stringify({ servers }));
async function open(): Promise<MCPClientWrapper> {
  const client = new MCPClientWrapper(['Browser']);
  clients.push(client);
  await client.initializeClients();
  return client;
}

beforeEach(() => {
  dir = fs.mkdtempSync(path.join(os.tmpdir(), 'spawn-mcp-'));
  vi.spyOn(FileService, 'getSynagentDir').mockReturnValue(dir);
  resetAbilityRegistry();
  configure(BROWSER);
});
afterEach(async () => {
  await Promise.all(clients.splice(0).map((c) => c.close()));
  vi.restoreAllMocks();
  resetAbilityRegistry();
  fs.rmSync(dir, { recursive: true, force: true });
});

describe('a workflow spawned in-process', () => {
  it('gets the server its abilities call for, and closes it', async () => {
    const executor = new Browsing();
    const result = await spawnWorkflowOnExecutor(executor, GRAPH, {});
    expect(result.ok).toBe(true);
    expect(executor.pids[0]).toMatch(/^\d+$/);
    expect(registered()).toEqual([]);
    expect(() => process.kill(Number(executor.pids[0]), 0)).toThrow();
  });

  it('uses the client its caller has open instead of starting another', async () => {
    const mine = await open();
    const executor = new Browsing();
    await runWithMcpTools([mine], () => spawnWorkflowOnExecutor(executor, GRAPH, {}));
    const pid = await pidOf(mine.getToolsForServer('Browser')?.[0]);
    expect(pid).toMatch(/^\d+$/);
    expect(executor.pids).toEqual([pid, pid]);
  });

  it('keeps its own client while another run opens and closes the same server', async () => {
    let release!: () => void;
    const otherDone = new Promise<void>((resolve) => { release = resolve; });
    let started!: () => void;
    const firstRunning = new Promise<void>((resolve) => { started = resolve; });
    const slow = new Browsing(() => { started(); return otherDone; });
    const quick = new Browsing();
    const first = spawnWorkflowOnExecutor(slow, GRAPH, {});
    await firstRunning;
    await spawnWorkflowOnExecutor(quick, GRAPH, {});
    release();
    expect((await first).ok).toBe(true);
    expect(slow.pids[1]).toBe(slow.pids[0]);
    expect(quick.pids[0]).toMatch(/^\d+$/);
    expect(quick.pids[0]).not.toBe(slow.pids[0]);
  });

  it('takes its own client over one registered later', async () => {
    const mine = await open();
    const other = await open();
    const executor = new Browsing();
    await runWithMcpTools([mine], () => spawnWorkflowOnExecutor(executor, GRAPH, {}));
    expect(executor.pids[0]).toBe(await pidOf(mine.getToolsForServer('Browser')?.[0]));
    expect(executor.pids[0]).not.toBe(await pidOf(other.getToolsForServer('Browser')?.[0]));
  });

  it('says so when a server does not start, and still runs', async () => {
    configure({ ...BROWSER, args: ['-e', 'process.exit(1)'] });
    const notices: string[] = [];
    const executor = new (class extends BaseLLMExecutor {
      async execute(): Promise<Response> {
        await this.listTools().find((t) => t.name === 'finish')?.executor({});
        return { content: '' };
      }
    })();
    const result = await spawnWorkflowOnExecutor(executor, GRAPH, {}, {
      instrumentation: { emit: (event) => {
        const data = event.data as { kind?: string; message?: string } | undefined;
        if (data?.kind === 'mcp_unavailable') notices.push(data.message ?? '');
      } },
    });
    expect(result.ok).toBe(true);
    expect(notices).toHaveLength(1);
    expect(notices[0]).toContain("'Browser' did not start");
  });
});

describe('closing an MCP client', () => {
  it('leaves the tools of another client of the same server', async () => {
    const first = await open();
    const second = await open();
    await second.close();
    expect(registered()).toEqual(first.getToolsForServer('Browser'));
    await first.close();
    expect(registered()).toEqual([]);
    expect(getAbilityRegistry().getSummary()).toEqual({ abilities: 0, tools: 0, servers: 0 });
  });
});

describe('the ability registry', () => {
  it('gives a name back to the tool registered before it', () => {
    const registry = new AbilityRegistry();
    const tool = (description: string): Tool => ({ name: 'fetch', description, parameters: [], executor: async () => '' });
    registry.registerTool(tool('native'), 'web-access', ['internet:fetch']);
    const undo = registry.registerTool(tool('mcp'), 'fetcher', ['internet:fetch']);
    expect(registry.getToolsForAbility('internet:fetch').map((t) => t.tool.description)).toEqual(['mcp']);
    undo();
    undo();
    expect(registry.getToolsForAbility('internet:fetch').map((t) => t.tool.description)).toEqual(['native']);
  });
});

describe('the workflow editor\'s ability catalogue', () => {
  it('names the abilities of a configured server no run has open', () => {
    expect(formatAbilityCatalogue()).toContain("**internet:browse** — from the 'Browser' MCP server");
  });
});
