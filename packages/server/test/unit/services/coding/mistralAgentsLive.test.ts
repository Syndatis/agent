/**
 * The Mistral Agents runner against the real Mistral API: the real bridge, the real SDK and a real model.
 * It spends a few model calls on the key's account, so it is off unless asked for:
 *   SYNDATIS_LIVE_MISTRAL=1 MISTRAL_API_KEY=<key> pnpm vitest run test/unit/services/coding/mistralAgentsLive.test.ts
 * `uv` must be on PATH (it fetches the SDK on first use). The model is SYNDATIS_LIVE_MISTRAL_MODEL, else mistral-large-4.
 */
import { appendFileSync, existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import type { Server as HttpServer } from 'node:http';
import { tmpdir } from 'node:os';
import { join } from 'node:path';

import { WorkspaceRegistry, setWorkspaceRegistry } from '@syndatis-agent/core/services/workspace/index';
import type { SessionEvent } from '@syndatis-agent/session-view';
import express from 'express';

import { runMistralAgents } from '../../../../src/services/coding/mistral-agents-run.js';
import { CodingInput, type CodingRun, type PermissionRequest } from '../../../../src/services/coding/runner.js';
import { KnowledgeMcpBridge, KNOWLEDGE_MCP_PATH } from '../../../../src/services/KnowledgeMcpBridge.js';

const key = process.env.MISTRAL_API_KEY;
const live = process.env.SYNDATIS_LIVE_MISTRAL === '1' && !!key ? describe : describe.skip;
const model = process.env.SYNDATIS_LIVE_MISTRAL_MODEL || 'mistral-large-4';

live('the Mistral Agents runner against the real Mistral API', () => {
  let dir: string;
  let project: string;
  let server: HttpServer;
  let endpoint: string;
  let knowledge: KnowledgeMcpBridge;

  beforeEach(async () => {
    dir = mkdtempSync(join(tmpdir(), 'mistral-live-'));
    project = join(dir, 'project');
    mkdirSync(project);
    writeFileSync(join(project, 'note.txt'), 'The secret word is PELICAN.\n');
    vi.stubEnv('SYNDATIS_MISTRAL_AGENTS_DIR', join(dir, 'home'));
    vi.stubEnv('SYNDATIS_MISTRAL_AGENTS_CMD', '');
    // The run ends shortly after its turn instead of waiting for a next message.
    vi.stubEnv('SYNDATIS_MISTRAL_AGENTS_GRACE_MS', '200');
    vi.stubEnv('SYNDATIS_MISTRAL_AGENTS_IDLE_MS', '200');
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
    vi.unstubAllEnvs();
    await knowledge.close();
    await new Promise<void>((resolve) => server.close(() => resolve()));
    rmSync(dir, { recursive: true, force: true });
  });

  function start(prompt: string, extra: Partial<CodingRun> = {}, permission: PermissionRequest = async () => true) {
    const lease = knowledge.issue({ sessionId: 'live', provider: 'mistral-agents', projectDirectory: project, projectId: 'general', taskId: 'general:default', readOnly: extra.access !== 'workspace-write' });
    const input = new CodingInput();
    input.push(prompt);
    const events: SessionEvent[] = [];
    const began = Date.now();
    const run = runMistralAgents({ provider: 'mistral-agents', projectDirectory: project, prompt, input, access: 'workspace-write', model, ...extra } as CodingRun,
      (event) => {
        events.push(event);
        // SYNDATIS_LIVE_MISTRAL_DEBUG=<file> appends each event with its time, cut short, to read the transcript and see where a run spends its time.
        const dump = process.env.SYNDATIS_LIVE_MISTRAL_DEBUG;
        if (dump) appendFileSync(dump, `+${((Date.now() - began) / 1000).toFixed(1)}s ${event.type} ${JSON.stringify(event.data).slice(0, 220)}\n`);
      }, permission, new AbortController().signal, { ...lease, instructions: '' }).finally(() => {
      lease.close();
      const dump = process.env.SYNDATIS_LIVE_MISTRAL_DEBUG;
      if (dump) appendFileSync(dump, `+${((Date.now() - began) / 1000).toFixed(1)}s run settled\n`);
    });
    return { events, run };
  }
  const typed = (events: SessionEvent[], type: string) => events.filter((e) => e.type === type).map((e) => e.data as Record<string, any>);
  const finalText = (events: SessionEvent[]) => typed(events, 'message_assistant').map((m) => String(m.content)).join('\n');

  it('a read-only run reads a project file with no approval and answers from it', async () => {
    const asked: string[] = [];
    const { events, run } = start('Read note.txt in the project and tell me the secret word. Use your file tool.', { access: 'read-only' }, async (tool) => { asked.push(tool); return true; });
    await run;
    expect(typed(events, 'notice').filter((n) => n.level === 'error')).toEqual([]);
    expect(typed(events, 'coding_result').at(-1)?.failed).toBeUndefined();
    expect(typed(events, 'tool_call').map((c) => c.name)).toContain('fs_read');
    expect(asked).toEqual([]);
    expect(finalText(events)).toContain('PELICAN');
  }, 180_000);

  it('a write asks the gate, runs once allowed, and lands in the project', async () => {
    const asked: string[] = [];
    const { events, run } = start('Create a file named out.txt in the project containing exactly the text LIVE-OK and nothing else. Then say done.', {}, async (tool) => { asked.push(tool); return true; });
    await run;
    expect(typed(events, 'coding_result').at(-1)?.failed).toBeUndefined();
    expect(asked.length).toBeGreaterThan(0);
    expect(asked.every((tool) => tool === 'fs_write' || tool === 'fs_edit' || tool === 'shell_exec')).toBe(true);
    expect(existsSync(join(project, 'out.txt'))).toBe(true);
    expect(readFileSync(join(project, 'out.txt'), 'utf8')).toContain('LIVE-OK');
  }, 180_000);

  it('a refused write leaves the project alone and the run ends cleanly', async () => {
    const asked: string[] = [];
    const { events, run } = start('Create a file named denied.txt in the project containing the text NO. Then say what happened.', {}, async (tool) => { asked.push(tool); return false; });
    await run;
    expect(asked.length).toBeGreaterThan(0);
    expect(existsSync(join(project, 'denied.txt'))).toBe(false);
    expect(typed(events, 'coding_result').at(-1)?.failed).toBeUndefined();
  }, 180_000);

  it('a resumed run is given the earlier conversation, tool calls included, and the API accepts it', async () => {
    const first = start('Read note.txt in the project with your file tool and tell me the secret word.', { access: 'read-only' });
    await first.run;
    expect(finalText(first.events)).toContain('PELICAN');
    const id = typed(first.events, 'provider_session')[0].id as string;
    // The file is gone: only the replayed conversation can still hold the word.
    rmSync(join(project, 'note.txt'));
    const second = start('Without using any tool: what was the secret word in the file you read earlier? Answer with the word only.', { access: 'read-only', providerSessionId: id });
    await second.run;
    expect(typed(second.events, 'coding_result').at(-1)?.failed).toBeUndefined();
    expect(typed(second.events, 'tool_call')).toEqual([]);
    expect(finalText(second.events)).toContain('PELICAN');
  }, 240_000);

  it('reaches the knowledge bridge as a tool', async () => {
    const { events, run } = start('Call the deliverable_list tool once, then tell me in one sentence what it returned.', { access: 'read-only' });
    await run;
    expect(typed(events, 'coding_result').at(-1)?.failed).toBeUndefined();
    expect(typed(events, 'tool_call').map((c) => c.name)).toContain('deliverable_list');
    expect(typed(events, 'tool_result').filter((r) => r.name === 'deliverable_list')[0]?.error).toBeUndefined();
  }, 180_000);
});
