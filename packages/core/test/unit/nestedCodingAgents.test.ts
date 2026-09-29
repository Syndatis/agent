/**
 * Coding agents all the way down the orchestration tree: a persona run as a
 * subagent — an orchestrator under a General chat, a coder under that
 * orchestrator — can start a Codex / Claude Code session like the chat at the
 * top. Before, the capability stopped at the first level.
 */
import { describe, expect, it } from 'vitest';

import { childHost, runWithSubagentHost, type SubagentHost } from '../../src/lib/subagent-host.js';
import { runWithWorkingDirectory } from '../../src/lib/working-directory.js';
import { createSubagentsPlugin } from '../../src/plugins/builtin/subagents/index.js';

type Req = Parameters<NonNullable<SubagentHost['runCodingAgent']>>[0];

function topLevel(calls: Req[]): SubagentHost {
  return {
    emit: () => {},
    runCodingAgent: async (req) => { calls.push(req); return { ok: true, report: 'done', sessionId: 'sess_c' }; },
    codingModels: async () => ({ models: [{ id: 'gpt-6-astra' }] }),
  };
}

describe('coding agents in nested runs', () => {
  it('reach a grandchild, which runs where it works unless it names a directory', async () => {
    const calls: Req[] = [];
    const orchestrator = childHost(topLevel(calls), 'orchestrator', ['coder-plus-plus']);
    const coder = childHost(orchestrator, 'coder-plus-plus', []);
    expect(coder.depth).toBe(2);
    await runWithWorkingDirectory('/home/dev/llama.cpp.glm53-fixes', () =>
      coder.runCodingAgent!({ provider: 'codex', instruction: 'bench it' }));
    await coder.runCodingAgent!({ provider: 'codex', instruction: 'elsewhere', directory: '/home/dev/lemonade' });
    expect(calls.map((c) => c.directory)).toEqual(['/home/dev/llama.cpp.glm53-fixes', '/home/dev/lemonade']);
    expect((await coder.codingModels!('codex')).models[0].id).toBe('gpt-6-astra');
  });

  it('works through the tool from inside a subagent', async () => {
    const calls: Req[] = [];
    const nested = childHost(topLevel(calls), 'orchestrator', []);
    const tool = createSubagentsPlugin().tools.find((t) => t.name === 'run_coding_agent')!;
    const out = JSON.parse(String(await runWithSubagentHost(nested, () =>
      tool.executor({ provider: 'claude-code', instruction: 'review the diff', model: 'opus' }))));
    expect(out).toMatchObject({ ok: true, sessionId: 'sess_c' });
    expect(calls[0]).toMatchObject({ provider: 'claude-code', model: 'opus' });
  });

  it('keeps a read-only run read-only: its coding agents may read, not edit', async () => {
    const calls: Req[] = [];
    const parallel = childHost(topLevel(calls), 'researcher', [], { readOnly: true });
    expect(await parallel.runCodingAgent!({ provider: 'codex', instruction: 'fix it', access: 'workspace-write' }))
      .toMatchObject({ ok: false, error: expect.stringContaining('read-only') });
    expect(calls).toHaveLength(0);
    expect(await parallel.runCodingAgent!({ provider: 'codex', instruction: 'look', access: 'read-only' })).toMatchObject({ ok: true });
    expect(calls).toHaveLength(1);
  });

  it('stays absent where the top level cannot run coding agents', () => {
    const child = childHost({ emit: () => {} }, 'orchestrator', []);
    expect(child.runCodingAgent).toBeUndefined();
    expect(child.codingModels).toBeUndefined();
  });
});
