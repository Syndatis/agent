import type { Tool } from '@syndatis-agent/core/classes/LLMExecutor';
import OpenAILLMExecutor from '@syndatis-agent/core/classes/OpenAILLMExecutor';
import { InstrumentationEventType } from '@syndatis-agent/core/lib/instrumentation';

import { applyCodingToolProfile, CODING_GUIDANCE, compactFileRead, enableParallelToolCalls, PARALLEL_READ_GUIDANCE } from '../../../src/sessions/coding-profile.js';

const read = (data: Record<string, unknown>): Tool => ({
  name: 'fs_read', readOnly: true, parameters: [], executor: async () => JSON.stringify(data),
});

test('compact reads retain coordinates and continuation metadata outside model content', async () => {
  const tool = compactFileRead(read({ ok: true, path: '/work/src/a.ts', size: 900,
    mode: 'line_range', start_line: 21, end_line: 22, next_start_line: 23,
    content: 'const x = 1;\nreturn x;' }), '/work');
  const executor = new OpenAILLMExecutor('unused'); const events: any[] = [];
  executor.setInstrumentation({ emit: (event) => events.push(event) });
  executor.addTool(tool);
  const result = await executor.executeTool({ name: 'fs_read', arguments: {} });
  expect(result).toMatchObject({ content: 'src/a.ts:21-22; next_start_line=23\n21|const x = 1;\n22|return x;',
    metadata: { path: '/work/src/a.ts', size: 900, next_start_line: 23 } });
  expect(events.find((event) => event.type === InstrumentationEventType.ToolCallFinished).data.metadata).toMatchObject({ size: 900 });
  expect((result as { content: string }).content).not.toContain('"size"');
});

test.each([
  { ok: false, error: 'too large', total_lines: 10000 },
  { ok: true, mode: 'char_window', start_char: 10, end_char: 12, content: 'ab' },
  { ok: true, mode: 'full', encoding: 'base64', content: 'YWI=' },
])('preserves failures, character offsets and encoded content: %j', async (data) => {
  const result = await compactFileRead(read(data)).executor({});
  expect(result).toBe(JSON.stringify(data));
});

test('discovery exposes only configured tools, keeps executors intact and does not run them', async () => {
  const executor = new OpenAILLMExecutor('unused');
  const run = vi.fn(async () => 'report'); const cleanup = vi.fn(async () => {});
  const report: Tool = { name: 'deliverable_publish', description: 'Publish a report', parameters: [], executor: run, cleanup };
  executor.addTool(read({ ok: true, mode: 'full', content: 'hello\n' }));
  executor.addTool(report);
  executor.addTool({ name: 'hardware_queue', parameters: [], executor: async () => 'queued' });
  applyCodingToolProfile(executor);
  expect(executor.listTools().map((tool) => tool.name)).toEqual(['fs_read', 'hardware_queue', 'tools_discover']);
  const discovery = executor.getTool('tools_discover')!;
  const catalog = JSON.parse(String(await discovery.executor({ query: 'report' })));
  expect(catalog.tools).toEqual([expect.objectContaining({ name: 'deliverable_publish', enabled: false })]);
  const invalid = JSON.parse(String(await discovery.executor({ names: ['deliverable_publish', 'not_configured'] })));
  expect(invalid.ok).toBe(false); expect(executor.getTool('deliverable_publish')).toBeUndefined();
  await discovery.executor({ names: ['deliverable_publish'] });
  await discovery.executor({ names: ['deliverable_publish'] });
  expect(executor.listTools().filter((tool) => tool.name === report.name)).toHaveLength(1);
  expect(executor.getTool(report.name)).toBe(report); expect(run).not.toHaveBeenCalled();
  await discovery.cleanup?.(); expect(cleanup).not.toHaveBeenCalled();
});

test('discovery cleans up tools that remain hidden', async () => {
  const executor = new OpenAILLMExecutor('unused'); const cleanup = vi.fn(async () => {});
  executor.addTool({ name: 'hidden', parameters: [], executor: async () => '', cleanup });
  applyCodingToolProfile(executor); await executor.getTool('tools_discover')!.cleanup?.();
  expect(cleanup).toHaveBeenCalledOnce();
});


test('parallel wire selection preserves an explicit connection setting', () => {
  const executor = new OpenAILLMExecutor('unused');
  executor.setParams({ model: 'local', parallel_tool_calls: false });
  enableParallelToolCalls(executor);
  expect(executor.getParams()).toMatchObject({ model: 'local', parallel_tool_calls: false });
  const defaultExecutor = new OpenAILLMExecutor('unused');
  defaultExecutor.setParams({ model: 'local' }); enableParallelToolCalls(defaultExecutor);
  expect(defaultExecutor.getParams()).toMatchObject({ model: 'local', parallel_tool_calls: true });
});

test('coding guidance asks for every entry point, boundary inputs and consistent state, in general terms', () => {
  expect(CODING_GUIDANCE.startsWith(PARALLEL_READ_GUIDANCE)).toBe(true);
  expect(CODING_GUIDANCE).toContain('public entry points that reach it');
  expect(CODING_GUIDANCE).toContain('other methods that apply the same rule or update the same state');
  expect(CODING_GUIDANCE).toContain('check all of it against the stated contract');
  expect(CODING_GUIDANCE).toContain('empty, zero, one and several inputs and at each boundary');
  expect(CODING_GUIDANCE).toContain('counters, totals and statuses');
  expect(CODING_GUIDANCE).not.toMatch(/wildcard|settle|scheduler|router|record\(|summary\(|SACB|fixture|hidden test/i);
});
