/**
 * Choosing what an external coding agent runs on: `run_coding_agent` carries
 * the model and effort a user asked for ("an Astra xHigh session"), and
 * `list_coding_models` says what there is to choose from.
 */
import { describe, expect, it } from 'vitest';

import { runWithSubagentHost, type SubagentHost } from '../../src/lib/subagent-host.js';
import { createSubagentsPlugin } from '../../src/plugins/builtin/subagents/index.js';

const run = (host: SubagentHost, name: string, args: Record<string, unknown>) => {
  const tool = createSubagentsPlugin().tools.find((t) => t.name === name)!;
  return runWithSubagentHost(host, () => tool.executor(args)).then((s) => JSON.parse(String(s)));
};

describe('run_coding_agent model and effort', () => {
  it('passes them to the host and reports what actually ran', async () => {
    let seen: Record<string, unknown> | undefined;
    const host: SubagentHost = {
      emit: () => {},
      runCodingAgent: async (req) => { seen = req; return { ok: true, report: 'done', model: 'gpt-6-astra', effort: 'xhigh' }; },
    };
    const out = await run(host, 'run_coding_agent', { provider: 'codex', instruction: 'find a fix', model: 'astra', effort: 'xHigh' });
    expect(seen).toMatchObject({ model: 'astra', effort: 'xHigh' });
    expect(out).toMatchObject({ ok: true, model: 'gpt-6-astra', effort: 'xhigh' });
  });
});

describe('run_coding_agent remote assignments', () => {
  it('explains escalation to the caller without promising unconditional approval', () => {
    const tool = createSubagentsPlugin().tools.find((t) => t.name === 'run_coding_agent')!;
    expect(tool.description).toContain('Do not add a stop-on-sandbox-failure gate');
    expect(tool.parameters.find((p) => p.name === 'instruction')!.description).toContain('name the authorized host');
    const access = tool.parameters.find((p) => p.name === 'access')!;
    expect(access.enum).toEqual(['read-only', 'workspace-write']);
    expect(access.description).toContain('automatic review, which can deny them');
    expect(access.description).not.toContain('auto-approved');
  });

  it.each(['read-only', 'workspace-write'])('preserves remote authorization and restrictions with %s access', async (access) => {
    let seen: Record<string, unknown> | undefined;
    const host: SubagentHost = {
      emit: () => {},
      runCodingAgent: async (req) => { seen = req; return { ok: true }; },
    };
    const instruction = 'Use SSH to read hostname on 192.0.2.10. No remote writes. Stop if escalation is denied.';
    const result = await run(host, 'run_coding_agent', { provider: 'codex', instruction, access });
    expect(result.ok).toBe(true);
    expect(seen).toMatchObject({ provider: 'codex', access });
    expect(String(seen!.instruction)).toContain(instruction);
    expect(String(seen!.instruction)).not.toContain('FALLBACK');
  });
});

describe('list_coding_models', () => {
  const catalog = { defaultModel: 'gpt-6-sol', models: [{ id: 'gpt-6-astra', name: 'GPT-6-Astra', efforts: ['high', 'xhigh'] }] };

  it('lists one executor or both', async () => {
    const asked: string[] = [];
    const host: SubagentHost = { emit: () => {}, codingModels: async (p) => { asked.push(p); return catalog; } };
    expect(await run(host, 'list_coding_models', { provider: 'codex' })).toMatchObject({ ok: true, codex: catalog });
    expect(asked).toEqual(['codex']);
    const both = await run(host, 'list_coding_models', {});
    expect(Object.keys(both)).toEqual(expect.arrayContaining(['codex', 'claude-code', 'antigravity', 'mistral-agents']));
  });

  it('asks for Antigravity and Mistral Agents too, one at a time or with the rest', async () => {
    const asked: string[] = [];
    const host: SubagentHost = { emit: () => {}, codingModels: async (p) => { asked.push(p); return { models: [{ id: `${p}-model` }] }; } };
    expect(await run(host, 'list_coding_models', { provider: 'antigravity' })).toMatchObject({ ok: true, antigravity: { models: [{ id: 'antigravity-model' }] } });
    expect(await run(host, 'list_coding_models', { provider: 'mistral-agents' })).toMatchObject({ ok: true, 'mistral-agents': { models: [{ id: 'mistral-agents-model' }] } });
    asked.length = 0;
    await run(host, 'list_coding_models', {});
    expect(asked).toEqual(['codex', 'claude-code', 'antigravity', 'mistral-agents']);
  });

  it('is a clean failure where coding agents cannot run, or for an unknown executor', async () => {
    expect(await run({ emit: () => {} }, 'list_coding_models', {})).toMatchObject({ ok: false });
    const host: SubagentHost = { emit: () => {}, codingModels: async () => catalog };
    expect(await run(host, 'list_coding_models', { provider: 'gpt' })).toMatchObject({ ok: false, error: expect.stringContaining('antigravity') });
  });
});

describe('list_subagents', () => {
  it('names the external coding agents and their models, so a model the user names is found', async () => {
    const host: SubagentHost = {
      emit: () => {},
      runCodingAgent: async () => ({ ok: true }),
      codingModels: async (p) => (p === 'codex'
        ? { defaultModel: 'gpt-6-sol', models: [{ id: 'gpt-6-astra', name: 'GPT-6-Astra' }, { id: 'gpt-6-sol', name: 'GPT-6-Sol' }] }
        : p === 'claude-code' ? { models: [{ id: 'opus[1m]', name: 'Opus' }] }
        : p === 'antigravity' ? { models: [{ id: 'gemini-4-neon', name: 'Gemini 4 Neon' }] }
        : { defaultModel: 'mistral-large-4', models: [{ id: 'mistral-large-4' }] }),
      listPersonas: async () => [],
    } as SubagentHost;
    const tool = createSubagentsPlugin().tools.find((t) => t.name === 'list_subagents')!;
    const text = String(await runWithSubagentHost(host, () => tool.executor({})));
    expect(text).toContain('External coding agents');
    expect(text).toContain('gpt-6-astra (GPT-6-Astra)');
    expect(text).toContain('gpt-6-sol (GPT-6-Sol) [default]');
    expect(text).toContain('opus[1m] (Opus)');
    expect(text).toContain('- antigravity (Antigravity) — models: gemini-4-neon (Gemini 4 Neon)');
    expect(text).toContain('- mistral-agents (Mistral Agents) — models: mistral-large-4 [default]');
  });

  it('adds nothing where coding agents cannot run', async () => {
    const tool = createSubagentsPlugin().tools.find((t) => t.name === 'list_subagents')!;
    const text = String(await runWithSubagentHost({ emit: () => {} }, () => tool.executor({})));
    expect(text).not.toContain('External coding agents');
  });
});
