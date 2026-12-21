import { describe, expect, it } from 'vitest';

import BaseLLMExecutor from '../../src/classes/BaseLLMExecutor.js';
import type { Response, Tool } from '../../src/classes/LLMExecutor.js';

/** Only the tool path is exercised; a prompt answers with a plain word. */
class ToolOnlyExecutor extends BaseLLMExecutor {
  protected async performExecute(): Promise<Response> {
    return { content: 'ok' };
  }
}

function tool(name: string, result: string): Tool {
  return { name, description: name, parameters: [], executor: async () => result };
}

function executorWith(...tools: Tool[]): ToolOnlyExecutor {
  const executor = new ToolOnlyExecutor();
  for (const t of tools) executor.addTool(t);
  return executor;
}

/** Call `name` with fresh arguments each time, as the looping model did. */
async function call(executor: ToolOnlyExecutor, name: string, i: number): Promise<string> {
  const result = await executor.executeTool({ id: `c${i}`, name, arguments: { key: `m${i}` } });
  return typeof result === 'string' ? result : result.content;
}

describe('same-tool streak guard', () => {
  it('nudges on the tenth consecutive short-result call, naming the tools that exist', async () => {
    // 253 `memory_set("m1".."m246")` calls in a row, each answered with
    // `{"ok":true}`, is what a model does when the call it THINKS it is making
    // never produces a result. The exact-repeat guard cannot see it — the
    // arguments differ every time.
    const executor = executorWith(tool('memory_set', '{"ok":true}'), tool('next', 'moved'));
    const results: string[] = [];
    for (let i = 1; i <= 10; i++) results.push(await call(executor, 'memory_set', i));

    expect(results[8]).not.toContain('[loop guard]');
    expect(results[9]).toContain('[loop guard]');
    expect(results[9]).toContain('`memory_set` 10 times in a row');
    expect(results[9]).toContain('the only tools that exist right now are `memory_set`, `next`');
  });

  it('repeats the nudge every ten calls, not on every call', async () => {
    const executor = executorWith(tool('memory_set', '{"ok":true}'));
    const nudged: number[] = [];
    for (let i = 1; i <= 30; i++) {
      if ((await call(executor, 'memory_set', i)).includes('[loop guard]')) nudged.push(i);
    }
    expect(nudged).toEqual([10, 20, 30]);
  });

  it('is reset by a call that returned real content', async () => {
    // A long result is information flowing, not an acknowledgement: it
    // breaks the streak.
    const executor = executorWith(tool('memory_set', '{"ok":true}'), tool('fs_write', 'x'.repeat(2000)));
    for (let i = 1; i <= 9; i++) await call(executor, 'memory_set', i);
    await call(executor, 'fs_write', 10);
    expect(await call(executor, 'memory_set', 11)).not.toContain('[loop guard]');
  });

  it('leaves tools that read alone, however short their answers', async () => {
    // Forty file slices or twenty search patterns in a row is work. The
    // exact-repeat guard's own test pins the same expectation for fs_read.
    for (const name of ['fs_read', 'fs_search', 'fs_grep', 'fs_glob', 'git_status', 'git_diff', 'git_log', 'list_symbols', 'notes_read']) {
      const executor = executorWith(tool(name, 'lines 900-909'));
      let nudged = false;
      for (let i = 1; i <= 25; i++) {
        if ((await call(executor, name, i)).includes('[loop guard]')) nudged = true;
      }
      expect(nudged, name).toBe(false);
    }
  });

  it('is reset by a different tool in between', async () => {
    const executor = executorWith(tool('memory_set', '{"ok":true}'), tool('task_set_status', 'done'));
    for (let i = 1; i <= 9; i++) await call(executor, 'memory_set', i);
    await call(executor, 'task_set_status', 10);
    expect(await call(executor, 'memory_set', 11)).not.toContain('[loop guard]');
  });

  it('is reset by a new prompt', async () => {
    const executor = executorWith(tool('memory_set', '{"ok":true}'));
    for (let i = 1; i <= 9; i++) await call(executor, 'memory_set', i);
    await executor.execute('next turn');
    expect(await call(executor, 'memory_set', 10)).not.toContain('[loop guard]');
  });

  it('leaves polling tools alone', async () => {
    const executor = executorWith(tool('job_status', 'running'));
    let nudged = false;
    for (let i = 1; i <= 25; i++) {
      if ((await call(executor, 'job_status', i)).includes('[loop guard]')) nudged = true;
    }
    expect(nudged).toBe(false);
  });
});
