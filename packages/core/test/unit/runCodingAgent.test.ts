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
    expect(calls[0].instruction).toBe('review the diff');
    expect(out).toMatchObject({ ok: true, provider: 'claude-code', sessionId: 'sess_x', report: 'The PR is correct.' });
  });

  it('sends the assignment as written: the protocol reaches the agent through its runner', async () => {
    // A preface here was the third copy of the knowledge protocol a coding
    // delegate read (system prompt, MCP instructions, this). The server's
    // runner gives it once, with the run's project and task.
    let seen: Record<string, unknown> | undefined;
    const host: SubagentHost = {
      emit: () => {},
      runCodingAgent: async (req) => { seen = req; return { ok: true, report: 'done' }; },
    };
    await run(host, { provider: 'codex', instruction: 'refactor the loader' });
    expect(seen?.instruction).toBe('refactor the loader');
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
    await run(host, { provider: 'codex', instruction: 'bench it', directory: '/work/repo-worktree' });
    expect(seen).toMatchObject({ directory: '/work/repo-worktree' });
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

  it.each(['antigravity', 'mistral-agents'])('delegates to %s like to the other two, with its model and effort', async (provider) => {
    let seen: Record<string, unknown> | undefined;
    const host: SubagentHost = { emit: () => {}, runCodingAgent: async (req) => { seen = req; return { ok: true, report: 'done', model: 'm1', effort: 'high' }; } };
    const out = await run(host, { provider, instruction: 'review the diff', model: 'm1', effort: 'high' });
    expect(seen).toMatchObject({ provider, access: 'read-only', model: 'm1', effort: 'high' });
    expect(out).toMatchObject({ ok: true, provider, model: 'm1', effort: 'high' });
  });

  it('names all four agents in the provider choice, and in the refusal of another', async () => {
    const providers = tool().parameters.find((p) => p.name === 'provider');
    expect(providers?.enum).toEqual(['claude-code', 'codex', 'antigravity', 'mistral-agents']);
    const host: SubagentHost = { emit: () => {}, runCodingAgent: async () => ({ ok: true }) };
    expect(await run(host, { provider: 'gpt', instruction: 'x' })).toMatchObject({ ok: false, error: expect.stringMatching(/antigravity.*mistral-agents/) });
  });

  it('tells the caller what a read-only Mistral Agents or Antigravity run could not do, and nothing for a writer', async () => {
    const host: SubagentHost = { emit: () => {}, runCodingAgent: async () => ({ ok: true, report: 'done' }) };
    const mistral = await run(host, { provider: 'mistral-agents', instruction: 'run the tests' });
    expect(mistral.accessNote).toContain('Mistral Agents');
    expect(mistral.accessNote).toContain('no shell');
    const agy = await run(host, { provider: 'antigravity', instruction: 'run the tests' });
    expect(agy.accessNote).toContain('Antigravity');
    expect(agy.accessNote).toContain('refused');
    const writer = await run(host, { provider: 'mistral-agents', instruction: 'fix it', access: 'workspace-write' });
    expect(writer.accessNote).toBeUndefined();
  });

  it('says what access the run had, and that read-only Claude Code had no shell', async () => {
    const host: SubagentHost = { emit: () => {}, runCodingAgent: async () => ({ ok: true, report: 'done' }) };
    const claude = await run(host, { provider: 'claude-code', instruction: 'run the tests' });
    expect(claude).toMatchObject({ ok: true, access: 'read-only', accessNote: expect.stringContaining('no shell') });
    expect(claude.accessNote).toContain('access="workspace-write"');

    const codex = await run(host, { provider: 'codex', instruction: 'run the tests' });
    expect(codex).toMatchObject({ ok: true, access: 'read-only' });
    expect(codex.accessNote).toBeUndefined();

    const writer = await run(host, { provider: 'claude-code', instruction: 'fix it', access: 'workspace-write' });
    expect(writer).toMatchObject({ ok: true, access: 'workspace-write' });
    expect(writer.accessNote).toBeUndefined();
  });

  it('tells the caller, in the access description, that read-only Claude Code cannot run commands', () => {
    const access = tool().parameters.find((p) => p.name === 'access');
    expect(access?.description).toMatch(/claude-code.*no shell/s);
    expect(access?.description).toMatch(/workspace-write.*run a command/s);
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
