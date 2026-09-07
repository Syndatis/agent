import { describe, expect, it, vi } from 'vitest';

import { wrapToolForDescriptive } from '../../src/agents/descriptive-tool.js';
import type { Tool } from '../../src/classes/LLMExecutor.js';

function tool(overrides: Partial<Tool> = {}): Tool {
  return {
    name: 'fs_read',
    description: 'read a file',
    parameters: [{ name: 'path', type: 'string', description: 'file', required: true }],
    executor: vi.fn(async () => 'contents'),
    ...overrides,
  };
}

describe('wrapToolForDescriptive', () => {
  it('prepends a required wfDescription parameter and keeps the rest', () => {
    const wrapped = wrapToolForDescriptive(tool());
    expect(wrapped.parameters[0]).toMatchObject({ name: 'wfDescription', required: true });
    expect(wrapped.parameters.slice(1).map((p) => p.name)).toEqual(['path']);
    expect(wrapped.name).toBe('fs_read');
    expect(wrapped.description).toBe('read a file');
  });

  it('strips wfDescription before the real handler runs', async () => {
    const inner = tool();
    const wrapped = wrapToolForDescriptive(inner);
    await wrapped.executor({ wfDescription: 'Read the config', path: 'a.ts' });
    // The handler must never see the narration — it is not part of the call.
    expect(inner.executor).toHaveBeenCalledWith({ path: 'a.ts' });
  });

  it('works for a tool with no parameters of its own', () => {
    const wrapped = wrapToolForDescriptive(tool({ name: 'list_subagents', parameters: [] }));
    expect(wrapped.parameters.map((p) => p.name)).toEqual(['wfDescription']);
  });

  it('is idempotent — wrapping twice does not demand the parameter twice', () => {
    const once = wrapToolForDescriptive(tool());
    const twice = wrapToolForDescriptive(once);
    expect(twice).toBe(once);
    expect(twice.parameters.filter((p) => p.name === 'wfDescription')).toHaveLength(1);
  });

  it('preserves cleanup', () => {
    const cleanup = vi.fn();
    const wrapped = wrapToolForDescriptive(tool({ cleanup }));
    expect(wrapped.cleanup).toBe(cleanup);
  });
});
