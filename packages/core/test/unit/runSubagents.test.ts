/** `run_subagents`: several independent assignments at once, read-only. */
import { beforeEach, describe, expect, it, vi } from 'vitest';

const runs: Array<{ personaId: string; instruction: string; readOnly?: boolean; started: number; ended?: number }> = [];
let inFlight = 0;
let maxInFlight = 0;
const connections = new Map<string, { id: string; maxParallel?: number } | null>();

vi.mock('../../src/agents/persona-subagent.js', () => ({
  listSpawnablePersonas: vi.fn(async () => [{ id: 'researcher', name: 'Researcher' }, { id: 'kb', name: 'KB' }]),
  personaConnection: vi.fn(async (id: string) => connections.get(id) ?? { id: 'c', maxParallel: 3 }),
  runPersonaSubagent: vi.fn(async (opts: { personaId: string; instruction: string; readOnly?: boolean }) => {
    const run = { personaId: opts.personaId, instruction: opts.instruction, readOnly: opts.readOnly, started: Date.now() } as (typeof runs)[number];
    runs.push(run);
    inFlight += 1;
    maxInFlight = Math.max(maxInFlight, inFlight);
    // Later tasks finish first, so order of completion differs from input order.
    await new Promise((r) => setTimeout(r, opts.instruction.includes('slow') ? 40 : 10));
    inFlight -= 1;
    run.ended = Date.now();
    if (opts.instruction.includes('fail')) return { ok: false, persona: opts.personaId, error: 'gave up', turns: 1 };
    if (opts.instruction.includes('throw')) throw new Error('persona file no longer parses');
    return { ok: true, persona: opts.personaId, report: `report on ${opts.instruction}`, turns: 2 };
  }),
}));

vi.mock('../../src/lib/report-files.js', () => ({ saveReportFiles: () => ({}) }));

async function runTool(args: Record<string, unknown>): Promise<any> {
  const { createSubagentsPlugin } = await import('../../src/plugins/builtin/subagents/index.js');
  const tool = createSubagentsPlugin().tools.find((t) => t.name === 'run_subagents')!;
  return JSON.parse(String(await tool.executor(args)));
}

const task = (instruction: string, persona = 'researcher') => ({ persona, instruction });

beforeEach(() => {
  runs.length = 0;
  inFlight = 0;
  maxInFlight = 0;
  connections.clear();
});

describe('run_subagents', () => {
  it('runs the assignments three at a time, read-only, and returns the reports in input order', async () => {
    const out = await runTool({ tasks: [task('ggml slow'), task('llama'), task('server'), task('tools'), task('python')] });
    expect(out.ok).toBe(true);
    expect(out.ranAtOnce).toBe(3);
    expect(maxInFlight).toBe(3);
    expect(runs.every((r) => r.readOnly === true)).toBe(true);
    expect(out.results.map((r: { report: string }) => r.report)).toEqual([
      'report on ggml slow',
      'report on llama',
      'report on server',
      'report on tools',
      'report on python',
    ]);
  });

  it('starts the next assignment as soon as a slot frees', async () => {
    await runTool({ tasks: [task('a slow'), task('b'), task('c'), task('d')] });
    const a = runs.find((r) => r.instruction === 'a slow')!;
    const d = runs.find((r) => r.instruction === 'd')!;
    expect(d.started).toBeLessThan(a.ended!);
  });

  it('keeps a failed assignment as a failed result, without losing the others', async () => {
    const out = await runTool({ tasks: [task('fine'), task('fail please')] });
    expect(out.ok).toBe(true);
    expect(out.results[0]).toMatchObject({ ok: true });
    expect(out.results[1]).toMatchObject({ ok: false, error: 'gave up' });
  });

  it('keeps the other reports when one assignment throws', async () => {
    const out = await runTool({ tasks: [task('fine'), task('throw now'), task('also fine')] });
    expect(out.ok).toBe(true);
    expect(out.results[0]).toMatchObject({ ok: true, report: 'report on fine' });
    expect(out.results[1]).toMatchObject({ ok: false, persona: 'researcher', error: 'persona file no longer parses' });
    expect(out.results[2]).toMatchObject({ ok: true, report: 'report on also fine' });
  });

  it('is only as wide as the narrowest connection involved', async () => {
    connections.set('kb', { id: 'slow-gateway', maxParallel: 2 });
    const out = await runTool({ tasks: [task('a'), task('b', 'kb'), task('c'), task('d')] });
    expect(out.ranAtOnce).toBe(2);
    expect(maxInFlight).toBe(2);
  });

  it('runs one at a time on a connection that declares no parallelism', async () => {
    connections.set('researcher', { id: 'plain' });
    const out = await runTool({ tasks: [task('a'), task('b')] });
    expect(out.ranAtOnce).toBe(1);
    expect(maxInFlight).toBe(1);
  });

  it('runs nothing when any assignment names an unknown persona or no instruction', async () => {
    const out = await runTool({ tasks: [task('a'), task('b', 'nobody'), { persona: 'kb', instruction: ' ' }] });
    expect(out.ok).toBe(false);
    expect(out.error).toContain("task 2: unknown persona 'nobody'");
    expect(out.error).toContain('task 3: `instruction` is required');
    expect(runs).toEqual([]);
  });

  it('refuses an empty list and more than eight assignments', async () => {
    expect((await runTool({ tasks: [] })).error).toMatch(/at least one/);
    const nine = Array.from({ length: 9 }, (_, i) => task(`t${i}`));
    expect((await runTool({ tasks: nine })).error).toMatch(/At most 8/);
    expect(runs).toEqual([]);
  });
});
