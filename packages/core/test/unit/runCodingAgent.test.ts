/**
 * `run_coding_agent`: delegate a self-contained assignment to an external
 * coding agent (Claude Code / Codex) via the host-injected capability, and
 * get its report. The tool itself only validates and forwards; the actual
 * CodingSession lifecycle lives on the server (SessionManager.runCodingDelegate)
 * and is exercised end-to-end there.
 */
import { describe, expect, it } from 'vitest';

import { runWithSubagentHost, type SubagentHost } from '../../src/lib/subagent-host.js';
import { createSubagentsPlugin } from '../../src/plugins/builtin/subagents/index.js';

const tool = () => createSubagentsPlugin().tools.find((t) => t.name === 'run_coding_agent')!;
const run = (host: SubagentHost, args: Record<string, unknown>) =>
  runWithSubagentHost(host, () => tool().executor(args)).then((s) => JSON.parse(String(s)));

describe('run_coding_agent', () => {
  it('forwards to the host delegate (default read-only) and returns its report', async () => {
    const calls: Array<Record<string, unknown>> = [];
    const host: SubagentHost = {
      emit: () => {},
      runCodingAgent: async (req) => {
        calls.push(req);
        return { ok: true, report: 'The PR is correct.', sessionId: 'sess_x' };
      },
    };
    const out = await run(host, { provider: 'claude-code', instruction: 'review the diff' });
    expect(calls).toHaveLength(1);
    expect(calls[0]).toMatchObject({ provider: 'claude-code', access: 'read-only', title: undefined });
    // The KB-consultation reminder is prepended, then the caller's assignment.
    expect(calls[0].instruction).toContain('kb_query');
    expect(String(calls[0].instruction).endsWith('review the diff')).toBe(true);
    expect(out).toMatchObject({ ok: true, provider: 'claude-code', sessionId: 'sess_x', report: 'The PR is correct.' });
  });

  it('prepends the knowledge-base preface to every delegated assignment', async () => {
    let seen: Record<string, unknown> | undefined;
    const host: SubagentHost = {
      emit: () => {},
      runCodingAgent: async (req) => { seen = req; return { ok: true, report: 'done' }; },
    };
    await run(host, { provider: 'codex', instruction: 'refactor the loader' });
    const sent = String(seen?.instruction);
    expect(sent).toMatch(/knowledge base/i);
    expect(sent).toContain('architectural goals');
    // Not just read it — write findings back.
    expect(sent).toContain('kb_add');
    expect(sent).toContain('kb_update');
    expect(sent).toContain('refactor the loader');
  });

  it('passes workspace-write and a title through', async () => {
    let seen: Record<string, unknown> | undefined;
    const host: SubagentHost = {
      emit: () => {},
      runCodingAgent: async (req) => { seen = req; return { ok: true, report: 'done' }; },
    };
    await run(host, { provider: 'codex', instruction: 'fix it', access: 'workspace-write', title: 'Fix bug' });
    expect(seen).toMatchObject({ provider: 'codex', access: 'workspace-write', title: 'Fix bug' });
  });

  it('passes a directory to run in, and refuses a relative one', async () => {
    let seen: Record<string, unknown> | undefined;
    const host: SubagentHost = {
      emit: () => {},
      runCodingAgent: async (req) => { seen = req; return { ok: true, report: 'done' }; },
    };
    await run(host, { provider: 'codex', instruction: 'bench it', directory: '/home/dev/llama.cpp.glm53-fixes' });
    expect(seen).toMatchObject({ directory: '/home/dev/llama.cpp.glm53-fixes' });
    seen = undefined;
    const out = await run(host, { provider: 'codex', instruction: 'bench it', directory: 'llama.cpp' });
    expect(out).toMatchObject({ ok: false, error: expect.stringContaining('absolute') });
    expect(seen).toBeUndefined();
  });

  it('is a clean failure, not an exception, when the host cannot spawn coding agents', async () => {
    const out = await run({ emit: () => {} }, { provider: 'codex', instruction: 'x' });
    expect(out.ok).toBe(false);
    expect(out.error).toMatch(/isn't available/i);
  });

  it('rejects an unknown provider and a blank instruction', async () => {
    const host: SubagentHost = { emit: () => {}, runCodingAgent: async () => ({ ok: true }) };
    expect((await run(host, { provider: 'gpt', instruction: 'x' })).ok).toBe(false);
    expect((await run(host, { provider: 'codex', instruction: '   ' })).ok).toBe(false);
  });

  it('surfaces a host failure as a tool failure carrying the sessionId', async () => {
    const host: SubagentHost = {
      emit: () => {},
      runCodingAgent: async () => ({ ok: false, error: 'boom', sessionId: 'sess_y' }),
    };
    const out = await run(host, { provider: 'codex', instruction: 'x' });
    expect(out).toMatchObject({ ok: false, error: 'boom', sessionId: 'sess_y', provider: 'codex' });
  });
});
