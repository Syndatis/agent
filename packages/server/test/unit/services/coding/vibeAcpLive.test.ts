/**
 * The Vibe ACP runner and model discovery against a real `vibe-acp` on a
 * signed-in account. It spends model calls on the user's Vibe allowance, so
 * it is off unless asked for:
 *   SYNDATIS_LIVE_VIBE=1 pnpm vitest run test/unit/services/coding/vibeAcpLive.test.ts
 * `SYNDATIS_LIVE_VIBE_HOME` names the signed-in VIBE_HOME (default ~/.vibe);
 * `SYNDATIS_LIVE_VIBE_MODEL` names a model, else the CLI's own. What the real
 * CLI reports is written to `.synagent/artifacts/mistral-vibe-acp/live/`.
 */
import { mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import type { Server as HttpServer } from 'node:http';
import { homedir, tmpdir } from 'node:os';
import { join } from 'node:path';
import { fileURLToPath } from 'node:url';

import { setWorkspaceRegistry, WorkspaceRegistry } from '@syndatis-agent/core/services';
import type { SessionEvent } from '@syndatis-agent/session-view';
import express from 'express';

import { acpInitializeParams, spawnAcpAgent } from '../../../../src/services/agent/acp-peer.js';
import { vibeBinary, vibeEnv, vibeMissingMessage } from '../../../../src/services/agent/vibe.js';
import { CodingInput, type CodingRun, type PermissionRequest } from '../../../../src/services/coding/runner.js';
import { runVibeAcp } from '../../../../src/services/coding/vibe-acp-run.js';
import { KnowledgeMcpBridge, KNOWLEDGE_MCP_PATH } from '../../../../src/services/KnowledgeMcpBridge.js';
import { changeGoal, goalTools } from '../../../../src/sessions/chat-goal.js';
import { vibeGoalMessage } from '../../../../src/sessions/coding-goal.js';

const live = process.env.SYNDATIS_LIVE_VIBE === '1' ? describe : describe.skip;
const model = process.env.SYNDATIS_LIVE_VIBE_MODEL;
const evidence = fileURLToPath(new URL('../../../../../../.synagent/artifacts/mistral-vibe-acp/live/', import.meta.url));

live('the Mistral Agents runner against the real vibe-acp', () => {
  let dir: string;
  let project: string;
  let server: HttpServer;
  let endpoint: string;
  let knowledge: KnowledgeMcpBridge;
  const saved: Record<string, string | undefined> = {};

  beforeAll(() => {
    for (const key of ['VIBE_HOME', 'VIBE_TOKEN_STORE', 'VIBE_TEST_DISABLE_KEYRING']) saved[key] = process.env[key];
    process.env.VIBE_HOME = process.env.SYNDATIS_LIVE_VIBE_HOME || join(homedir(), '.vibe');
    delete process.env.VIBE_TOKEN_STORE;
    delete process.env.VIBE_TEST_DISABLE_KEYRING;
  });
  afterAll(() => {
    for (const [key, value] of Object.entries(saved)) {
      if (value === undefined) delete process.env[key];
      else process.env[key] = value;
    }
  });

  beforeEach(async () => {
    dir = mkdtempSync(join(tmpdir(), 'vibe-live-'));
    project = join(dir, 'project');
    mkdirSync(project);
    const registry = new WorkspaceRegistry(join(dir, 'workspace.json'));
    registry.ensureDefaults();
    setWorkspaceRegistry(registry);
    knowledge = new KnowledgeMcpBridge(() => endpoint);
    const app = express();
    app.use(express.json());
    app.use(KNOWLEDGE_MCP_PATH, knowledge.router());
    server = await new Promise<HttpServer>((resolve) => { const listening = app.listen(0, '127.0.0.1', () => resolve(listening)); });
    endpoint = `http://127.0.0.1:${(server.address() as { port: number }).port}${KNOWLEDGE_MCP_PATH}`;
  });
  afterEach(async () => {
    await knowledge.close();
    await new Promise<void>((resolve) => server.close(() => resolve()));
    setWorkspaceRegistry(null);
    rmSync(dir, { recursive: true, force: true });
  });

  it('records the config options a real session offers', async () => {
    const agent = spawnAcpAgent({
      command: vibeBinary(), args: [], cwd: project, env: vibeEnv(),
      name: 'Mistral Vibe', missing: vibeMissingMessage(), secrets: [],
    });
    try {
      const init = await agent.peer.request('initialize', acpInitializeParams(), 20_000);
      const opened = await agent.peer.request('session/new', { cwd: project, mcpServers: [] }, 60_000);
      const options = Array.isArray(opened?.configOptions) ? opened.configOptions : [];
      mkdirSync(evidence, { recursive: true });
      writeFileSync(join(evidence, 'config-options.json'), JSON.stringify({
        protocolVersion: init?.protocolVersion,
        configOptions: options.map((option: Record<string, unknown>) => ({
          id: option.id, category: option.category, currentValue: option.currentValue,
        })),
      }, null, 2));
      expect(options.length).toBeGreaterThan(0);
    } finally {
      await agent.stop();
    }
  });

  it('runs a read-only turn and records the tool names the agent reports', async () => {
    const lease = knowledge.issue({ sessionId: 'live-vibe', provider: 'mistral-agents', projectDirectory: project, projectId: 'general', taskId: 'general:default', readOnly: true });
    const input = new CodingInput();
    input.push('Call the kb_query tool once with the question "what is this project", then tell me in one sentence what it returned.');
    const events: SessionEvent[] = [];
    const permission: PermissionRequest = async () => false;
    const prompt = 'Call the kb_query tool once with the question "what is this project", then tell me in one sentence what it returned.';
    await runVibeAcp({ provider: 'mistral-agents', projectDirectory: project, prompt, input, access: 'read-only', ...(model ? { model } : {}) } as CodingRun,
      (event) => events.push(event), permission, new AbortController().signal, { ...lease, instructions: '' }).finally(() => lease.close());
    const typed = (type: string) => events.filter((event) => event.type === type).map((event) => event.data as Record<string, unknown>);
    const toolResults = typed('tool_result').map((result) => ({ name: result.name, failed: result.error !== undefined }));
    mkdirSync(evidence, { recursive: true });
    writeFileSync(join(evidence, 'tool-names.json'), JSON.stringify({
      toolCalls: typed('tool_call').map((call) => call.name),
      toolResults,
      notices: typed('notice').map((notice) => notice.message),
    }, null, 2));
    expect(typed('coding_result').at(-1)?.failed).toBeUndefined();
    expect(typed('error')).toEqual([]);
    expect(toolResults.some((result) => !result.failed)).toBe(true);
  }, 180_000);

  it("works on a goal and ends it with goal_met, not with Vibe's own goal tools", async () => {
    const reports: string[][] = [];
    const lease = knowledge.issue({ sessionId: 'live-vibe-goal', provider: 'mistral-agents', projectDirectory: project, projectId: 'general', taskId: 'general:default',
      goalTools: goalTools(async (state, outcome) => { reports.push([state, outcome]); return null; }) });
    const prompt = vibeGoalMessage(changeGoal(null, { state: 'on', text: 'The file done.txt in the working directory holds the single word ok.' })!, false);
    const input = new CodingInput();
    input.push(prompt);
    const events: SessionEvent[] = [];
    await runVibeAcp({ provider: 'mistral-agents', projectDirectory: project, prompt, input, access: 'workspace-write', ...(model ? { model } : {}) } as CodingRun,
      (event) => events.push(event), async () => true, new AbortController().signal, { ...lease, instructions: '' }).finally(() => lease.close());
    const called = events.filter((event) => event.type === 'tool_call').map((event) => String((event.data as Record<string, unknown>).name));
    mkdirSync(evidence, { recursive: true });
    writeFileSync(join(evidence, 'goal.json'), JSON.stringify({ called, reports }, null, 2));
    expect(readFileSync(join(project, 'done.txt'), 'utf8').trim()).toBe('ok');
    expect(reports.map(([state]) => state)).toEqual(['realized']);
    expect(called.filter((name) => /(create|update)_goal/.test(name))).toEqual([]);
  }, 180_000);
});
