/**
 * Guidelines: standing instructions for delegated work, kept in the knowledge
 * base and appended to every delegation they fit. The delegating model
 * extracts keywords, they search the guidelines the session can see, the
 * model picks the ones that apply, and the run's log says so.
 */
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';

import { fallbackKeywords, parseChoice, parseKeywords, withGuidelines } from '../../src/agents/delegation-guidelines.js';
import { runWithSubagentHost, type SubagentHost } from '../../src/lib/subagent-host.js';
import { findGuidelines, visibleGuidelines } from '../../src/plugins/builtin/knowledge-base/guidelines.js';
import { createKnowledgeBasePlugin, resetKnowledgeIndexCache } from '../../src/plugins/builtin/knowledge-base/index.js';
import { createSubagentsPlugin } from '../../src/plugins/builtin/subagents/index.js';
import {
  closeKnowledgeBase,
  configureKnowledgeBase,
  openKnowledgeBase,
  resolveKnowledgeConfig,
  setKnowledgeStoreForTests,
} from '../../src/services/knowledge/index.js';
import { runWithWorkspaceScope } from '../../src/services/workspace/scope-context.js';

import { InMemoryKnowledgeStore } from './knowledgeStoreFake.js';

async function run(name: string, args: Record<string, unknown>): Promise<Record<string, any>> {
  const tool = createKnowledgeBasePlugin().tools.find((t) => t.name === name)!;
  const result = await tool.executor(args);
  return JSON.parse(typeof result === 'string' ? result : result.content);
}

const llama = { projectId: 'llama-cpp', taskId: 'llama-cpp:mtp' };
const lemonade = { projectId: 'lemonade', taskId: 'lemonade:default' };
const inLlama = <T>(fn: () => Promise<T>) => runWithWorkspaceScope(llama, fn);

beforeEach(() => {
  configureKnowledgeBase(resolveKnowledgeConfig({}, {}));
  setKnowledgeStoreForTests(new InMemoryKnowledgeStore());
  resetKnowledgeIndexCache();
});

afterEach(async () => {
  await closeKnowledgeBase();
  setKnowledgeStoreForTests(null);
});

const ONE_SAMPLE = {
  title: 'One correctness sample while iterating',
  guideline: 'While iterating on a candidate, check correctness with one sample, not four; run the full set on the final version only.',
  applies_to: 'optimization, profiling, benchmark, kernel',
  area: 'optimization',
  scope: 'global',
};
const FILTER_OPS = {
  title: 'Filter test-backend-ops to the ops you changed',
  guideline: 'Run test-backend-ops with -o for the ops the change touches; the full suite only before the final commit.',
  applies_to: 'test-backend-ops, kernel, optimization',
  area: 'optimization',
  scope: 'global',
};
const GIT = {
  title: 'Never push from a delegation',
  guideline: 'Commit locally; never push.',
  applies_to: 'git, commit',
  area: 'git',
  scope: 'global',
};

describe('guideline tools', () => {
  it('adds guidelines in each scope, and a session sees global, its project and its task only', async () => {
    expect(await inLlama(() => run('guideline_add', ONE_SAMPLE))).toEqual({ ok: true, id: expect.any(String), path: 'guideline/optimization', scope: 'global' });
    await inLlama(() => run('guideline_add', { ...FILTER_OPS, scope: 'project' }));
    await inLlama(() => run('guideline_add', { ...GIT, scope: 'task' }));
    await runWithWorkspaceScope(lemonade, () => run('guideline_add', { ...GIT, title: 'Lemonade only', scope: 'project' }));

    const mine = await inLlama(() => run('guideline_search', {}));
    expect(mine.guidelines.map((g: any) => g.title).sort()).toEqual([FILTER_OPS.title, GIT.title, ONE_SAMPLE.title].sort());
    const theirs = await runWithWorkspaceScope(lemonade, () => run('guideline_search', {}));
    expect(theirs.guidelines.map((g: any) => g.title).sort()).toEqual(['Lemonade only', ONE_SAMPLE.title].sort());
  });

  it('needs keywords, and a project scope needs a project', async () => {
    expect(await inLlama(() => run('guideline_add', { ...ONE_SAMPLE, applies_to: '' }))).toMatchObject({ ok: false });
    expect(await run('guideline_add', { ...ONE_SAMPLE, scope: 'project' })).toMatchObject({ ok: false, error: expect.stringMatching(/make it global/) });
  });

  it('ranks by the keywords given', async () => {
    await inLlama(() => run('guideline_add', ONE_SAMPLE));
    await inLlama(() => run('guideline_add', GIT));
    const found = await inLlama(() => run('guideline_search', { keywords: 'git, commit' }));
    expect(found.guidelines[0].title).toBe(GIT.title);
  });

  it('are instructions, not claims: an untyped kb_query leaves them out', async () => {
    await inLlama(() => run('guideline_add', ONE_SAMPLE));
    await inLlama(() => run('kb_add', { type: 'tool', subtype: 'build', topic: 'llama.cpp', title: 'A claim', content: 'A fact.' }));
    const claims = await inLlama(() => run('kb_query', {}));
    expect(claims.entries.map((e: any) => e.title)).toEqual(['A claim']);
  });
});

/** A host whose model answers the keyword question, then the relevance question. */
function hostAnswering(keywords: string, choice: string | Error): SubagentHost & { asked: Array<{ system: string; user: string }> } {
  const asked: Array<{ system: string; user: string }> = [];
  return {
    emit: () => {},
    asked,
    askModel: vi.fn(async (system: string, user: string) => {
      asked.push({ system, user });
      if (asked.length === 1) return keywords;
      if (choice instanceof Error) throw choice;
      return choice;
    }),
  };
}

const PROFILE = 'Profile the Q8_0 matvec on gfx1151 with rocprof and optimize the short-row kernel; benchmark it against the baseline.';

describe('withGuidelines', () => {
  it('appends what the delegating model picks, and says so', async () => {
    await inLlama(() => run('guideline_add', ONE_SAMPLE));
    await inLlama(() => run('guideline_add', FILTER_OPS));
    await inLlama(() => run('guideline_add', GIT));
    const host = hostAnswering('profiling, optimization, kernel, rocprof, benchmark', '<think>both perf ones</think>1, 2');

    const guided = await inLlama(() => withGuidelines(PROFILE, host));

    expect(host.asked[0].user).toContain(PROFILE);
    expect(host.asked[1].user).toMatch(/Assignment:\n[\s\S]*Guidelines:\n1\. .+\[area: \w+; applies to: /);
    expect(host.asked[1].system).toMatch(/only when the assignment IS the kind of work/);
    expect(guided.keywords).toEqual(['profiling', 'optimization', 'kernel', 'rocprof', 'benchmark']);
    expect(guided.applied).toHaveLength(2);
    expect(guided.applied.map((g) => g.title)).not.toContain(GIT.title);
    expect(guided.instruction.startsWith(PROFILE)).toBe(true);
    expect(guided.instruction).toContain('## Guidelines for this assignment');
    for (const g of guided.applied) expect(guided.instruction).toContain(g.title);
    expect(guided.note).toMatch(/^Added 2 guidelines from the knowledge base to this assignment \(chosen by the delegating model; keywords: profiling/);
  });

  it("leaves the instruction as it was when the model says none apply, and notes it", async () => {
    await inLlama(() => run('guideline_add', ONE_SAMPLE));
    const guided = await inLlama(() => withGuidelines(PROFILE, hostAnswering('profiling, optimization', 'none')));
    expect(guided.instruction).toBe(PROFILE);
    expect(guided.applied).toEqual([]);
    expect(guided.note).toMatch(/^No guidelines apply to this assignment \(1 considered/);
  });

  it('asks no model when no guideline comes close to the assignment\'s own words', async () => {
    await inLlama(() => run('guideline_add', GIT));
    const host = hostAnswering('git, commit', '1');
    const guided = await inLlama(() => withGuidelines(PROFILE, host));
    expect(host.askModel).not.toHaveBeenCalled();
    expect(guided.instruction).toBe(PROFILE);
    expect(guided.note).toMatch(/^No guidelines considered: .*\(best keyword score \d, 4 needed; 1 on file\)\.$/);
  });

  it('counts the applies-to keywords an assignment names, not only its most frequent words', async () => {
    await inLlama(() => run('guideline_add', ONE_SAMPLE));
    // "benchmark" and "kernel" come once, after eleven words said twice: the
    // frequency list misses them, the named-keyword check does not.
    const instruction = `${'Rewrite the loader: stream tensors, mmap pages, pool buffers, pin threads, drain queues. '.repeat(2)}Then benchmark the new kernel.`;
    expect(fallbackKeywords(instruction)).not.toContain('benchmark');
    const host = hostAnswering('benchmark, kernel', 'none');
    await inLlama(() => withGuidelines(instruction, host));
    expect(host.askModel).toHaveBeenCalled();
  });

  it('puts at most six guidelines before the model', async () => {
    for (let i = 1; i <= 8; i++) {
      await inLlama(() => run('guideline_add', { ...ONE_SAMPLE, title: `Kernel rule ${i}`, guideline: `Kernel benchmark rule number ${i}.` }));
    }
    const host = hostAnswering('kernel, benchmark, profiling', 'none');
    await inLlama(() => withGuidelines(PROFILE, host));
    const listed = host.asked[1].user.match(/^\d+\. /gm) ?? [];
    expect(listed).toHaveLength(6);
  });

  it('decides once per assignment in a run, and again in another run', async () => {
    await inLlama(() => run('guideline_add', ONE_SAMPLE));
    const host = hostAnswering('profiling, optimization, kernel', '1');
    const first = await inLlama(() => withGuidelines(PROFILE, host));
    const again = await inLlama(() => withGuidelines(PROFILE, host));
    expect(host.askModel).toHaveBeenCalledTimes(2);
    expect(again.applied).toEqual(first.applied);
    expect(again.instruction).toBe(first.instruction);
    expect(again.note).toBe(`${first.note} (Decided earlier in this run for the same assignment.)`);

    // A different assignment, or the same one in another run, is a new decision.
    await inLlama(() => withGuidelines(`${PROFILE} Then report.`, host));
    expect(host.askModel).toHaveBeenCalledTimes(4);
    const other = hostAnswering('profiling, optimization, kernel', '1');
    await inLlama(() => withGuidelines(PROFILE, other));
    expect(other.askModel).toHaveBeenCalledTimes(2);
  });

  it('asks again when the model failed the first time', async () => {
    await inLlama(() => run('guideline_add', FILTER_OPS));
    const instruction = 'Optimize the kernel and check it with test-backend-ops.';
    const host = hostAnswering('kernel, test-backend-ops, optimization', new Error('down'));
    await inLlama(() => withGuidelines(instruction, host));
    await inLlama(() => withGuidelines(instruction, host));
    expect(host.askModel).toHaveBeenCalledTimes(4);
  });

  it('asks no model when there are no guidelines to choose from', async () => {
    const host = hostAnswering('x', 'y');
    const guided = await inLlama(() => withGuidelines(PROFILE, host));
    expect(guided).toEqual({ instruction: PROFILE, applied: [], keywords: [] });
    expect(host.askModel).not.toHaveBeenCalled();
  });

  it('matches by keywords without a model, or when the model fails', async () => {
    await inLlama(() => run('guideline_add', FILTER_OPS));
    await inLlama(() => run('guideline_add', GIT));
    const instruction = 'Optimize the kernel and check it with test-backend-ops.';
    const noModel = await inLlama(() => withGuidelines(instruction, { emit: () => {} }));
    expect(noModel.applied.map((g) => g.title)).toEqual([FILTER_OPS.title]);
    expect(noModel.note).toMatch(/matched by keywords \(no model available\)/);

    const failing = await inLlama(() => withGuidelines(instruction, hostAnswering('kernel, test-backend-ops, optimization', new Error('down'))));
    expect(failing.applied.map((g) => g.title)).toEqual([FILTER_OPS.title]);
  });

  it('never stops a delegation: a base that is off leaves the instruction alone, silently', async () => {
    const guided = await withGuidelines(PROFILE, hostAnswering('a', 'b'), async () => ({ error: 'The knowledge base is disabled.' }));
    expect(guided).toEqual({ instruction: PROFILE, applied: [], keywords: [] });
    const broken = await withGuidelines(PROFILE, undefined, async () => { throw new Error('boom'); });
    expect(broken).toMatchObject({ instruction: PROFILE, applied: [], note: 'Guidelines not checked: boom' });
    expect((await openKnowledgeBase()).kb).toBeDefined();
  });
});

describe('findGuidelines', () => {
  it('sees every guideline in scope, past the 50 an agent\'s query stops at', async () => {
    await inLlama(async () => {
      for (let i = 0; i < 52; i++) await run('guideline_add', { ...GIT, title: `Rule ${i}`, guideline: `Rule ${i}.` });
    });
    await runWithWorkspaceScope(lemonade, () => run('guideline_add', { ...GIT, title: 'Lemonade only', scope: 'project' }));
    const { kb } = await openKnowledgeBase();
    const seen = await inLlama(() => visibleGuidelines(kb!, llama));
    expect(seen).toHaveLength(52);
    expect(seen.map((g) => g.title)).not.toContain('Lemonade only');
  });

  it('floors the semantic half: a faint resemblance is not a candidate', async () => {
    // Matched by meaning only ("backend" is inside the hyphenated words, which
    // the keyword ranking keeps whole), once strongly and once faintly.
    const near = { title: 'Pin each test-backend-ops run', guideline: 'test-backend-ops cpu-backend gpu-backend npu-backend.', applies_to: 'testing', area: 'testing', scope: 'global' };
    const faint = { title: 'Quiet machine for timing', guideline: 'Close the browser, stop the indexer and pin the clocks before timing anything; test-backend-ops perf included.', applies_to: 'timing', area: 'testing', scope: 'global' };
    await inLlama(() => run('guideline_add', near));
    await inLlama(() => run('guideline_add', faint));
    const { kb } = await openKnowledgeBase();
    const found = await inLlama(() => findGuidelines(kb!, ['backend'], { visibleTo: llama }));
    expect(found.map((g) => g.title)).toEqual([near.title]);
  });
});

describe('parsing the model', () => {
  it('reads keywords from a list, numbered or not', () => {
    expect(parseKeywords('1. Profiling\n2. "test-backend-ops"\n- kernel, kernel')).toEqual(['profiling', 'test-backend-ops', 'kernel']);
  });

  it('reads the chosen numbers, ignoring reasoning and out-of-range ones', () => {
    expect(parseChoice('<think>maybe 7</think> 2, 3, 9', 4)).toEqual([2, 3]);
    expect(parseChoice('None of them.', 4)).toEqual([]);
  });

  it('falls back to the most frequent content words', () => {
    expect(fallbackKeywords('kernel kernel profile the kernel with rocprof profile')[0]).toBe('kernel');
  });
});

describe('run_coding_agent', () => {
  it('hands the coding agent its assignment with the guidelines that fit, and reports them', async () => {
    await inLlama(() => run('guideline_add', ONE_SAMPLE));
    const sent: string[] = [];
    const host: SubagentHost = {
      ...hostAnswering('optimization, kernel, profiling', '1'),
      runCodingAgent: async (req) => { sent.push(req.instruction); return { ok: true, report: 'done', sessionId: 'sess_c' }; },
    };
    const tool = createSubagentsPlugin().tools.find((t) => t.name === 'run_coding_agent')!;
    const out = JSON.parse(String(await inLlama(() => runWithSubagentHost(host, () =>
      tool.executor({ provider: 'codex', instruction: PROFILE, directory: '/devel/x' })))));

    // The assignment itself, then its guidelines: the knowledge protocol reaches
    // the coding agent through its runner, not a preface here.
    expect(sent[0].startsWith(PROFILE)).toBe(true);
    expect(sent[0]).toMatch(/## Guidelines for this assignment[\s\S]*One correctness sample while iterating/);
    expect(out).toMatchObject({ ok: true, guidelinesAdded: [ONE_SAMPLE.title], guidelines: expect.stringMatching(/^Added 1 guideline /) });
  });
});
