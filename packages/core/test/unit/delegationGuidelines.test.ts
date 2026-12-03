/**
 * Guidelines: standing instructions for delegated work, kept in the knowledge
 * base and appended to every delegation they fit. The delegating model
 * extracts keywords, they search the guidelines the session can see, the
 * model picks the ones that apply, and the run's log says so.
 */
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';

import {
  ASSIGNMENT_CHECKLIST,
  fallbackChoice,
  fallbackKeywords,
  FALLBACK_MAX,
  KNOWLEDGE_BRIEFING_CHARS,
  parseChoice,
  parseKeywords,
  pruneKeywords,
  suitsProvider,
  withGuidelines,
  type GuidedInstruction,
} from '../../src/agents/delegation-guidelines.js';
import { runWithSubagentHost, type SubagentHost } from '../../src/lib/subagent-host.js';
import { findGuidelines, visibleGuidelines, type Guideline } from '../../src/plugins/builtin/knowledge-base/guidelines.js';
import { createKnowledgeBasePlugin, resetKnowledgeIndexCache } from '../../src/plugins/builtin/knowledge-base/index.js';
import { createSubagentsPlugin } from '../../src/plugins/builtin/subagents/index.js';
import {
  closeKnowledgeBase,
  configureKnowledgeBase,
  openKnowledgeBase,
  resolveKnowledgeConfig,
  setKnowledgeStoreForTests,
  type NewKnowledgeEntry,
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
  configureKnowledgeBase(resolveKnowledgeConfig({}, process.env));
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
    // Keywords, the choice, the choice once more; and all of it again, as the failed decision was not kept.
    expect(host.askModel).toHaveBeenCalledTimes(6);
  });

  it('asks no model when there are no guidelines to choose from', async () => {
    const host = hostAnswering('x', 'y');
    const guided = await inLlama(() => withGuidelines(PROFILE, host));
    expect(guided).toEqual({ instruction: PROFILE, applied: [], keywords: fallbackKeywords(PROFILE) });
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

  it('puts a task\'s and a project\'s guideline before a global one of equal score', async () => {
    // The global one is filed first and reads closer by meaning: before, it ranked first.
    await inLlama(() => run('guideline_add', { ...GIT, title: 'Global push rule', guideline: 'Commit commit commit; git git.' }));
    await inLlama(() => run('guideline_add', { ...GIT, title: 'Project push rule', scope: 'project' }));
    await inLlama(() => run('guideline_add', { ...GIT, title: 'Task push rule', scope: 'task' }));
    const { kb } = await openKnowledgeBase();
    const all = await inLlama(() => visibleGuidelines(kb!, llama));
    const titles = (found: Guideline[]) => found.map((g) => g.title);
    const [global] = await kb!.query({ type: 'guideline', includeAllScopes: true }).then((entries) =>
      entries.filter((entry) => entry.scope === 'global'));
    const spy = vi.spyOn(kb!, 'query').mockResolvedValue([{ ...global, relevance: 0.99 }]);
    try {
      expect(titles(await findGuidelines(kb!, ['git', 'commit'], { visibleTo: llama, guidelines: all, limit: 3 })))
        .toEqual(['Task push rule', 'Project push rule', 'Global push rule']);
      // A higher score still wins over scope.
      const better = all.map((g) => (g.title === 'Global push rule' ? { ...g, appliesTo: [...g.appliesTo, 'push'] } : g));
      expect(titles(await findGuidelines(kb!, ['git', 'commit', 'push'], { visibleTo: llama, guidelines: better, limit: 1 })))
        .toEqual(['Global push rule']);
    } finally {
      spy.mockRestore();
    }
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

  it('takes a word that ends a sentence without its full stop', () => {
    expect(fallbackKeywords('Check it with test-backend-ops. Then llama.cpp.')).toEqual(['check', 'test-backend-ops', 'llama.cpp']);
  });

  it('takes no keywords from markup, code or prose, so word matching decides', () => {
    // Built from parts: the full tag spelled out would be read as markup on its way here.
    const ns = ['ant', 'ml'].join('');
    for (const answer of [
      '<｜｜dsml｜｜ calls>, <｜｜dsml｜｜ invoke name=bash>',
      `<${ns}:function_calls><${ns}:invoke name="bash">ls</${ns}:invoke>`,
      '<function_calls>bash</function_calls>',
      '<invoke name="bash">ls</invoke>',
      '```\nprofiling, kernel\n```',
      '{"keywords": ["profiling", "kernel"]}',
      'ill start by reading the required artifacts.',
      'Let me check.',
      'profiling, git status --short | head -40',
      'Sure! Here are the keywords:\nprofiling, kernel',
      '<think>reasoning that never closed, about kernels',
    ]) {
      expect(parseKeywords(answer), answer).toEqual([]);
    }
  });

  it('still reads a list that ends with a full stop or opens with a label', () => {
    expect(parseKeywords('profiling, optimization, kernel.')).toEqual(['profiling', 'optimization', 'kernel']);
    expect(parseKeywords('Keywords: profiling, rocprof, cuda kernel tuning')).toEqual(['profiling', 'rocprof', 'cuda kernel tuning']);
  });

  it('reads a choice only from a leading list of numbers', () => {
    expect(parseChoice('1, 3\nBoth are about kernels.', 4)).toEqual([1, 3]);
    expect(parseChoice('[2, 4].', 4)).toEqual([2, 4]);
    expect(parseChoice('1 and 3', 4)).toEqual([1, 3]);
    expect(parseChoice('1, 2, and 3', 4)).toEqual([1, 2, 3]);
    expect(parseChoice('none', 4)).toEqual([]);
    // Prose, markup, or numbers that name no candidate: unusable, not "none".
    expect(parseChoice('I would pick guideline 2, since it mentions 3 kernels.', 4)).toBeUndefined();
    expect(parseChoice('Numbers: 1, 3', 4)).toBeUndefined();
    expect(parseChoice('<｜｜dsml｜｜ calls> 1', 4)).toBeUndefined();
    expect(parseChoice('7', 4)).toBeUndefined();
  });
});

describe('an unusable model answer', () => {
  it('for keywords: word matching supplies them, and the decision is not kept', async () => {
    await inLlama(() => run('guideline_add', ONE_SAMPLE));
    const host = hostAnswering('<｜｜dsml｜｜ calls>, <｜｜dsml｜｜ invoke name=bash>', '1');
    const guided = await inLlama(() => withGuidelines(PROFILE, host));
    expect(guided.keywords).toEqual(fallbackKeywords(PROFILE));
    expect(guided.applied.map((g) => g.title)).toEqual([ONE_SAMPLE.title]);
    expect(guided.note).toContain('(chosen by the delegating model; its keyword answer was unusable; keywords: ');
    // Not reused as the model's own decision: the next delegation asks again.
    await inLlama(() => withGuidelines(PROFILE, host));
    expect(host.askModel).toHaveBeenCalledTimes(4);
  });

  it('for the choice: keyword matching decides, exactly as when the model answers nothing', async () => {
    await inLlama(() => run('guideline_add', FILTER_OPS));
    await inLlama(() => run('guideline_add', GIT));
    const instruction = 'Optimize the kernel and check it with test-backend-ops.';
    const host = hostAnswering('kernel, test-backend-ops, optimization', 'I would pick guideline 2, since it mentions 1 kernel.');
    const guided = await inLlama(() => withGuidelines(instruction, host));
    const silent = await inLlama(() => withGuidelines(instruction, hostAnswering('kernel, test-backend-ops, optimization', new Error('down'))));
    expect(guided.applied).toEqual(silent.applied);
    expect(guided.applied.map((g) => g.title)).toEqual([FILTER_OPS.title]);
    expect(guided.note).toContain('(matched by keywords; its choice was unusable; keywords: ');
    await inLlama(() => withGuidelines(instruction, host));
    expect(host.askModel).toHaveBeenCalledTimes(4);
  });
});

/** A guideline as `visibleGuidelines` returns it, for the pure helpers. */
function guideline(id: string, appliesTo: string[], text = '', scope: Guideline['scope'] = 'global'): Guideline {
  return { id, title: `Rule ${id}`, guideline: text || `Rule ${id}.`, appliesTo, area: 'general', scope };
}

/** A failure named as the coding runner's bounded model names a timeout. */
function timeout(): Error {
  const err = new Error('no answer within 30 s');
  err.name = 'TimeoutError';
  return err;
}

describe('without a usable choice', () => {
  // All four share "kernel" and "benchmark" with the assignment; two name them among their own keywords.
  const NAMES_BOTH = { title: 'Kernel benchmark rule', guideline: 'Pin clocks before a kernel benchmark.', applies_to: 'kernel, benchmark', area: 'testing', scope: 'global' };
  const NAMES_THREE = { title: 'Kernel profiling rule', guideline: 'Profile the kernel before any benchmark.', applies_to: 'kernel, profiling, benchmark', area: 'testing', scope: 'global' };
  const SHARES_ONLY = { title: 'Report rule', guideline: 'A kernel benchmark report lists the commit.', applies_to: 'report', area: 'writing', scope: 'global' };
  const SHARES_TOO = { title: 'Docs rule', guideline: 'Document each kernel benchmark flag.', applies_to: 'documentation', area: 'writing', scope: 'global' };
  const INSTRUCTION = 'Profile the kernel, then benchmark the kernel against the baseline and report the benchmark.';

  async function fileAll(): Promise<void> {
    for (const g of [SHARES_ONLY, NAMES_BOTH, SHARES_TOO, NAMES_THREE]) await inLlama(() => run('guideline_add', g));
  }

  it('asks the choice once more, then takes at most two that name two of the keywords among their own', async () => {
    await fileAll();
    const host = hostAnswering('kernel, benchmark, profiling', new Error('upstream 502'));
    const guided = await inLlama(() => withGuidelines(INSTRUCTION, host));
    expect(host.askModel).toHaveBeenCalledTimes(3);
    expect(host.asked[2]).toEqual(host.asked[1]);
    expect(guided.applied.map((g) => g.title)).toEqual([NAMES_THREE.title, NAMES_BOTH.title]);
    expect(guided.applied.length).toBeLessThanOrEqual(FALLBACK_MAX);
    expect(guided.fallback).toBe(true);
    expect(guided.note).toContain('(matched by keywords; its choice failed (upstream 502) (asked 2 times); keywords: ');
  });

  it('takes the answer of the second asking when the first came back empty', async () => {
    await fileAll();
    let choices = 0;
    const host: SubagentHost = {
      emit: () => {},
      askModel: vi.fn(async (system: string) => {
        if (system.includes('search keywords')) return 'kernel, benchmark, profiling';
        return ++choices === 1 ? '' : 'none';
      }),
    };
    const guided = await inLlama(() => withGuidelines(INSTRUCTION, host));
    expect(host.askModel).toHaveBeenCalledTimes(3);
    expect(guided.applied).toEqual([]);
    expect(guided).not.toHaveProperty('fallback');
    expect(guided.note).toMatch(/^No guidelines apply to this assignment \(4 considered, best keyword score \d+/);
  });

  it('does not ask again after a timeout, and says the choice timed out', async () => {
    await fileAll();
    const host = hostAnswering('kernel, benchmark, profiling', timeout());
    const guided = await inLlama(() => withGuidelines(INSTRUCTION, host));
    expect(host.askModel).toHaveBeenCalledTimes(2);
    expect(guided.applied.map((g) => g.title)).toEqual([NAMES_THREE.title, NAMES_BOTH.title]);
    expect(guided.note).toContain('its choice timed out;');
    expect(guided.note).not.toContain('missing');
  });

  it('takes none when both questions fail, even with two named keywords', async () => {
    const PHRASE = { title: 'Tuning rule', guideline: 'Sweep one kernel tuning knob at a time.', applies_to: 'kernel tuning, sweep tuning', area: 'optimization', scope: 'global' };
    await inLlama(() => run('guideline_add', PHRASE));
    const instruction = 'Kernel tuning: sweep tuning knobs for the kernel, tuning each kernel.';
    const host: SubagentHost = { emit: () => {}, askModel: vi.fn(async () => { throw new Error('down'); }) };
    const guided = await inLlama(() => withGuidelines(instruction, host));
    expect(host.askModel).toHaveBeenCalledTimes(3);
    expect(guided.applied).toEqual([]);
    expect(guided.instruction).toBe(instruction);
    expect(guided.note).toMatch(/^No guidelines apply to this assignment \(1 considered, .*its keyword answer failed \(down\); its choice failed \(down\) \(asked 2 times\); both model questions lacked a usable answer/);
    expect((await inLlama(() => withGuidelines(instruction, undefined))).applied.map((g) => g.title)).toEqual([PHRASE.title]);
  });

  it('shares 30 seconds between the first choice and its retry and aborts the pending request', async () => {
    await fileAll();
    vi.useFakeTimers();
    try {
      let choice = 0;
      let signal: AbortSignal | undefined;
      const host: SubagentHost = {
        emit: () => {},
        askModel: vi.fn<NonNullable<SubagentHost['askModel']>>(async (system, _user, _tokens, requestSignal) => {
          if (system.includes('search keywords')) return 'kernel, benchmark, profiling';
          if (++choice === 1) return new Promise((resolve) => setTimeout(() => resolve(''), 28_000));
          signal = requestSignal;
          return new Promise<string>(() => {});
        }),
      };
      let settled = false;
      const result = inLlama(() => withGuidelines(INSTRUCTION, host)).finally(() => { settled = true; });
      await vi.advanceTimersByTimeAsync(29_999);
      expect(host.askModel).toHaveBeenCalledTimes(3);
      expect(settled).toBe(false);
      await vi.advanceTimersByTimeAsync(1);
      expect(signal?.aborted).toBe(true);
      expect((await result).note).toContain('its choice timed out (asked 2 times)');
    } finally {
      vi.useRealTimers();
    }
  });

  it('ranks the qualifying ones by how many keywords they name, and keeps to the cap', () => {
    const candidates = [
      guideline('a', ['report']), guideline('b', ['kernel']), guideline('c', ['kernel', 'benchmark']),
      guideline('d', ['kernel', 'benchmark', 'profiling']), guideline('e', ['benchmark', 'profiling']),
    ];
    expect(fallbackChoice(candidates, ['kernel', 'benchmark', 'profiling']).map((g) => g.id)).toEqual(['d', 'c']);
    // One named keyword is not enough: it is often the subject of every guideline on file.
    expect(fallbackChoice(candidates, ['kernel', 'report'])).toEqual([]);
    expect(fallbackChoice(candidates, ['gpu'])).toEqual([]);
  });
});

describe('when no candidate is close', () => {
  it('does not ask for a choice: one model call, not two', async () => {
    await inLlama(() => run('guideline_add', ONE_SAMPLE));
    // The assignment names two of its keywords (past the prefilter); the model's own keywords share one word.
    const host = hostAnswering('sample size, gfx1151', '1');
    const guided = await inLlama(() => withGuidelines(PROFILE, host));
    expect(host.askModel).toHaveBeenCalledTimes(1);
    expect(guided.applied).toEqual([]);
    expect(guided.note).toMatch(/^No guidelines close enough to ask the model about \(1 candidates; best keyword score 1/);
  });

  it('still asks when the model\'s keywords name one of a guideline\'s own', async () => {
    await inLlama(() => run('guideline_add', ONE_SAMPLE));
    const host = hostAnswering('profiling, gfx1151', '1');
    const guided = await inLlama(() => withGuidelines(PROFILE, host));
    expect(host.askModel).toHaveBeenCalledTimes(2);
    expect(guided.applied.map((g) => g.title)).toEqual([ONE_SAMPLE.title]);
    expect(guided.note).toContain('best keyword score 2');
  });

  it('still asks when the semantic search found one close by meaning', async () => {
    await inLlama(() => run('guideline_add', ONE_SAMPLE));
    const { kb } = await openKnowledgeBase();
    const query = kb!.query.bind(kb!);
    const spy = vi.spyOn(kb!, 'query').mockImplementation(async (q) =>
      (q.text && q.type === 'guideline' ? (await query({ type: 'guideline', includeAllScopes: true })).map((e) => ({ ...e, relevance: 0.8 })) : query(q)));
    try {
      const host = hostAnswering('sample size, gfx1151', 'none');
      await inLlama(() => withGuidelines(PROFILE, host, async () => ({ kb: kb! })));
      expect(host.askModel).toHaveBeenCalledTimes(2);
    } finally {
      spy.mockRestore();
    }
  });
});

describe('keywords too common to rank by', () => {
  // "report" is in eight of ten guidelines, "kernel" in one.
  const visible = [
    ...Array.from({ length: 8 }, (_, i) => guideline(`r${i}`, ['report'], `Write the report section ${i}.`)),
    guideline('k', ['kernel'], 'Time the kernel.'),
    guideline('g', ['git'], 'Commit locally.'),
  ];

  it('drops a keyword matching more than 40% of the guidelines, keeps one matching few', () => {
    expect(pruneKeywords(['report', 'kernel', 'git', 'commit'], visible)).toEqual({ kept: ['kernel', 'git', 'commit'], dropped: ['report'] });
  });

  it('never leaves fewer than three, putting back the least common first', () => {
    const common = [...visible, guideline('w', ['write'], 'Write it.')];
    // "write" matches 9 of 11, "report" 8 of 11: "report" goes back first, then "write".
    expect(pruneKeywords(['write', 'report', 'kernel'], common).kept).toEqual(['write', 'report', 'kernel']);
    expect(pruneKeywords(['write', 'report', 'kernel', 'docs'], common)).toEqual({ kept: ['report', 'kernel', 'docs'], dropped: ['write'] });
  });

  it('prunes a term found in five of six visible guidelines', () => {
    expect(pruneKeywords(['report', 'kernel', 'git', 'commit'], [...visible.slice(0, 5), visible[8]])).toEqual({
      kept: ['kernel', 'git', 'commit'], dropped: ['report'],
    });
  });

  it('ranks the candidates without them, and the note names them', async () => {
    for (let i = 0; i < 8; i++) {
      await inLlama(() => run('guideline_add', { title: `Report rule ${i}`, guideline: `Write the report section ${i} first.`, applies_to: 'report', area: 'writing', scope: 'global' }));
    }
    await inLlama(() => run('guideline_add', FILTER_OPS));
    await inLlama(() => run('guideline_add', GIT));
    const host = hostAnswering('report, kernel, test-backend-ops, optimization', '1');
    const guided = await inLlama(() => withGuidelines('Optimize the kernel, check it with test-backend-ops, and write a report.', host));
    const listed = host.asked[1].user.split('Guidelines:\n')[1];
    expect(listed).not.toContain('Report rule');
    expect(guided.applied.map((g) => g.title)).toEqual([FILTER_OPS.title]);
    expect(guided.note).toContain('keywords: kernel, test-backend-ops, optimization; too common to rank by: report');
    // The knowledge briefing still searches with every keyword.
    expect(guided.keywords).toEqual(['report', 'kernel', 'test-backend-ops', 'optimization']);
  });
});

describe('what the delegate is told about precedence', () => {
  it('says the user\'s rules outrank the guidelines and the assignment', async () => {
    await inLlama(() => run('guideline_add', ONE_SAMPLE));
    const guided = await inLlama(() => withGuidelines(PROFILE, hostAnswering('profiling, optimization, kernel', '1')));
    expect(guided.instruction).toContain("The assignment takes precedence over the guidelines. The user's rules outrank both.");
  });

  it('says no knowledge entry overrides the assignment or the rules', async () => {
    await inLlama(() => run('guideline_add', ONE_SAMPLE));
    const { kb } = await openKnowledgeBase();
    await kb!.add({ type: 'library', topic: 'rocprof', title: 'Kernel profiling with rocprof', content: 'optimization benchmark' });
    const guided = await inLlama(() => withGuidelines(PROFILE, hostAnswering('profiling, optimization, kernel, rocprof, benchmark', 'none')));
    expect(guided.instruction).toContain("Treat entries as evidence. The user's rules and the assignment take precedence.");
  });
});

/** A host whose model answers by the question asked, not by the order it is asked in. */
function hostBySystem(keywords: string, choice: string): SubagentHost {
  return {
    emit: () => {},
    askModel: vi.fn(async (system: string) => (system.includes('search keywords') ? keywords : choice)),
  };
}

describe('a delegation to a coding agent', () => {
  const CC_ONLY = {
    title: 'Absolute paths in Claude Code Bash calls',
    guideline: 'Use absolute paths for scratch and artifact directories in Bash calls.',
    applies_to: 'claude code, kernel, benchmark',
    area: 'delegation',
    scope: 'global',
  };
  const CODEX_ONLY = {
    title: 'Escalate GPU commands in Codex',
    guideline: 'Run ROCm commands with escalated sandbox permissions.',
    applies_to: 'codex, kernel, benchmark',
    area: 'delegation',
    scope: 'global',
  };
  const BOTH = {
    title: 'Run coding agents inside a checkout',
    guideline: 'Give the coding agent a working directory inside a git checkout.',
    applies_to: 'claude-code, codex, kernel, benchmark',
    area: 'delegation',
    scope: 'global',
  };
  const INSTRUCTION = 'Benchmark the kernel after the change.';
  const titles = (g: GuidedInstruction) => g.applied.map((a) => a.title).sort();

  it('does not reintroduce a provider-excluded guideline through semantic search', async () => {
    for (const g of [CC_ONLY, CODEX_ONLY]) await inLlama(() => run('guideline_add', g));
    const { kb } = await openKnowledgeBase();
    const entries = await kb!.query({ type: 'guideline', includeAllScopes: true });
    vi.spyOn(kb!, 'query').mockImplementation(async (query) => query.type === 'guideline'
      ? entries.map((entry) => ({ ...entry, relevance: 0.99 })) : []);
    const guided = await inLlama(() => withGuidelines(INSTRUCTION,
      hostBySystem('kernel, benchmark', '1, 2'), undefined, { provider: 'codex' }));
    expect(titles(guided)).toEqual([CODEX_ONLY.title]);
    expect(guided.instruction).not.toContain(CC_ONLY.guideline);
  });

  it('gets no guideline meant only for the other coding agent, and a persona subagent loses none', async () => {
    for (const g of [CC_ONLY, CODEX_ONLY, BOTH]) await inLlama(() => run('guideline_add', g));
    // No model: keyword matching picks the guidelines naming the kernel and the benchmark.
    const codex = await inLlama(() => withGuidelines(INSTRUCTION, { emit: () => {} }, undefined, { provider: 'codex' }));
    expect(titles(codex)).toEqual([BOTH.title, CODEX_ONLY.title].sort());
    const claude = await inLlama(() => withGuidelines(INSTRUCTION, { emit: () => {} }, undefined, { provider: 'claude-code' }));
    expect(titles(claude)).toEqual([BOTH.title, CC_ONLY.title].sort());
    // A model choosing every candidate: nothing is held back from a persona subagent.
    const persona = await inLlama(() => withGuidelines(INSTRUCTION, hostBySystem('kernel, benchmark', '1, 2, 3')));
    expect(titles(persona)).toEqual([BOTH.title, CC_ONLY.title, CODEX_ONLY.title].sort());
    // Keyword matching alone takes two at most.
    const unjudged = await inLlama(() => withGuidelines(INSTRUCTION, { emit: () => {} }));
    expect(unjudged.applied).toHaveLength(2);
  });

  it('is decided again for the other provider, even when the guidelines on file are the same for both', async () => {
    await inLlama(() => run('guideline_add', ONE_SAMPLE));
    const host = hostBySystem('profiling, optimization, kernel', '1');
    await inLlama(() => withGuidelines(PROFILE, host, undefined, { provider: 'codex' }));
    await inLlama(() => withGuidelines(PROFILE, host, undefined, { provider: 'codex' }));
    expect(host.askModel).toHaveBeenCalledTimes(2);
    await inLlama(() => withGuidelines(PROFILE, host, undefined, { provider: 'claude-code' }));
    expect(host.askModel).toHaveBeenCalledTimes(4);
  });

  it('is told apart by run_coding_agent, from the provider it runs on', async () => {
    for (const g of [CC_ONLY, CODEX_ONLY]) await inLlama(() => run('guideline_add', g));
    const host: SubagentHost = { emit: () => {}, runCodingAgent: async () => ({ ok: true, report: 'done' }) };
    const tool = createSubagentsPlugin().tools.find((t) => t.name === 'run_coding_agent')!;
    const call = async (provider: string) => JSON.parse(String(await inLlama(() => runWithSubagentHost(host, () =>
      tool.executor({ provider, instruction: INSTRUCTION, directory: '/work/x' })))));
    expect((await call('codex')).guidelinesAdded).toEqual([CODEX_ONLY.title]);
    expect((await call('claude-code')).guidelinesAdded).toEqual([CC_ONLY.title]);
  });

  it('reads a provider from a guideline\'s keywords however it is spelled', () => {
    expect(suitsProvider({ appliesTo: ['claude code'] }, 'codex')).toBe(false);
    expect(suitsProvider({ appliesTo: ['claude-code', 'bash'] }, 'claude-code')).toBe(true);
    expect(suitsProvider({ appliesTo: ['codex-cli'] }, 'claude-code')).toBe(false);
    expect(suitsProvider({ appliesTo: ['codex', 'claude_code'] }, 'codex')).toBe(true);
    expect(suitsProvider({ appliesTo: ['delegation', 'coding-agent'] }, 'codex')).toBe(true);
    expect(suitsProvider({ appliesTo: ['claude code'] }, undefined)).toBe(true);
  });

  it('keeps a guideline written for one agent from the other three, Antigravity and Mistral Agents included', () => {
    expect(suitsProvider({ appliesTo: ['agy'] }, 'antigravity')).toBe(true);
    expect(suitsProvider({ appliesTo: ['antigravity', 'sandbox'] }, 'codex')).toBe(false);
    expect(suitsProvider({ appliesTo: ['mistral agents'] }, 'mistral-agents')).toBe(true);
    expect(suitsProvider({ appliesTo: ['mistral-agent'] }, 'claude-code')).toBe(false);
    expect(suitsProvider({ appliesTo: ['codex', 'antigravity'] }, 'antigravity')).toBe(true);
    expect(suitsProvider({ appliesTo: ['mistral', 'api'] }, 'antigravity')).toBe(true);
  });
});

describe('the knowledge briefing', () => {
  const KEYWORDS = 'profiling, optimization, kernel, rocprof, benchmark';
  // The fake embeds a bag of words: these read as the keywords plus one word (relevance 0.91).
  const STRONG = [
    ['Kernel profiling with rocprof', 'optimization benchmark'],
    ['Benchmark kernel optimization', 'rocprof profiling counters'],
    ['Rocprof kernel benchmark', 'optimization profiling traces'],
    ['Kernel optimization benchmark', 'rocprof profiling timeline'],
  ].map(([title, content]) => ({ type: 'library', topic: 'rocprof', title, content }));
  const WEAK = { type: 'library', topic: 'rocprof', title: 'Kernel launch', content: 'profiling notes about something else entirely here' };

  async function file(...entries: NewKnowledgeEntry[]): Promise<string[]> {
    const { kb } = await openKnowledgeBase();
    const ids: string[] = [];
    for (const e of entries) ids.push((await kb!.add(e)).id);
    return ids;
  }

  it('can brief a claim when no guidelines are visible, without asking a model', async () => {
    const [id] = await file({ type: 'project', topic: 'rocprof', title: 'Kernel profiling', content: 'rocprof benchmark optimization' });
    const host = hostAnswering('unused', 'unused');
    const guided = await withGuidelines('kernel profiling rocprof benchmark optimization', host);
    expect(guided.knowledge?.map((entry) => entry.id)).toEqual([id]);
    expect(guided.applied).toEqual([]);
    expect(host.askModel).not.toHaveBeenCalled();
  });

  it('lists up to three strong matches after the guidelines, within its cap, at no extra model call', async () => {
    await inLlama(() => run('guideline_add', ONE_SAMPLE));
    const before = hostAnswering(KEYWORDS, '1');
    const plain = await inLlama(() => withGuidelines(PROFILE, before));
    expect(plain.instruction).not.toContain('## Relevant knowledge');
    expect(plain).not.toHaveProperty('knowledge');

    await file(...STRONG, WEAK);
    const host = hostAnswering(KEYWORDS, '1');
    const guided = await inLlama(() => withGuidelines(PROFILE, host));
    expect(host.askModel).toHaveBeenCalledTimes(2);
    expect(before.askModel).toHaveBeenCalledTimes(2);
    // The guidelines exactly as before, then the briefing.
    expect(guided.instruction.startsWith(plain.instruction)).toBe(true);
    const section = guided.instruction.slice(plain.instruction.length);
    expect(section.startsWith('\n\n---\n## Relevant knowledge\n')).toBe(true);
    expect(section.length).toBeLessThanOrEqual(KNOWLEDGE_BRIEFING_CHARS);
    expect(section).toContain('Read the full entry with `kb_get` before relying on it');
    expect(section).toContain('`syndatis_knowledge` MCP server');
    expect(section.split('\n').filter((line) => line.startsWith('- `'))).toHaveLength(3);
    expect(section).not.toContain(WEAK.title);
    expect(guided.knowledge).toHaveLength(3);
    for (const k of guided.knowledge!) {
      expect(k.relevance).toBeGreaterThanOrEqual(0.8);
      expect(section).toContain(`- \`${k.id}\` ${k.title} (library/rocprof): `);
    }
  });

  it('leaves the instruction exactly as it was when nothing on file is a strong match', async () => {
    await inLlama(() => run('guideline_add', ONE_SAMPLE));
    await file(WEAK);
    const guided = await inLlama(() => withGuidelines(PROFILE, hostAnswering(KEYWORDS, 'none')));
    expect(guided.instruction).toBe(PROFILE);
    expect(guided).not.toHaveProperty('knowledge');
  });

  it('never lists an entry the guidelines section already holds', async () => {
    await inLlama(() => run('guideline_add', ONE_SAMPLE));
    await file(STRONG[0]);
    const [chosen] = (await inLlama(() => withGuidelines(PROFILE, hostAnswering(KEYWORDS, '1')))).applied;
    const { kb } = await openKnowledgeBase();
    const guideline = (await kb!.get(chosen.id))!;
    const query = kb!.query.bind(kb!);
    // A search that returned the guideline too, and as the closest match.
    const spy = vi.spyOn(kb!, 'query').mockImplementation(async (q) =>
      (q.includeRecords ? [{ ...guideline, relevance: 0.99 }, ...(await query(q))] : query(q)));
    try {
      const guided = await inLlama(() => withGuidelines(PROFILE, hostAnswering(KEYWORDS, '1'), async () => ({ kb: kb! })));
      expect(guided.applied.map((g) => g.id)).toEqual([chosen.id]);
      expect(guided.knowledge!.map((k) => k.title)).toEqual([STRONG[0].title]);
    } finally {
      spy.mockRestore();
    }
  });

  it('keeps to its cap with long entries, every id whole', async () => {
    await inLlama(() => run('guideline_add', ONE_SAMPLE));
    // Two-letter words are not in the fake's embedding: long entries that still match strongly.
    const ids = await file(...['one', 'two', 'six'].map((word) => ({
      type: 'library', topic: 'rocprof', title: `Kernel profiling rocprof ${'ab '.repeat(100)}${word}`, content: `optimization benchmark ${'xy '.repeat(200)}`,
    })));
    const guided = await inLlama(() => withGuidelines(PROFILE, hostAnswering(KEYWORDS, 'none')));
    const section = guided.instruction.slice(PROFILE.length);
    expect(section.length).toBeLessThanOrEqual(KNOWLEDGE_BRIEFING_CHARS);
    for (const id of ids) expect(section).toContain(`- \`${id}\` Kernel profiling rocprof`);
  });

  it('names a record as one, with the day it was filed', async () => {
    await inLlama(() => run('guideline_add', ONE_SAMPLE));
    const { kb } = await openKnowledgeBase();
    await kb!.add({ type: 'record', topic: 'rocprof', title: 'Kernel profiling sweep', content: 'optimization benchmark rocprof', scope: 'task', scopeId: llama.taskId });
    const guided = await inLlama(() => withGuidelines(PROFILE, hostAnswering(KEYWORDS, 'none')));
    expect(guided.instruction).toContain(`Kernel profiling sweep (record/rocprof, a record of ${new Date().toISOString().slice(0, 10)}): `);
  });

  it('is built from the assignment\'s own words when no guideline is close enough to ask the model', async () => {
    await inLlama(() => run('guideline_add', GIT));
    await file({ type: 'library', topic: 'rocprof', title: 'Profile matvec rocprof optimize', content: 'q8_0 gfx1151 short-row kernel benchmark against' });
    const host = hostAnswering('x', 'y');
    const guided = await inLlama(() => withGuidelines(PROFILE, host));
    expect(host.askModel).not.toHaveBeenCalled();
    expect(guided.note).toMatch(/^No guidelines considered/);
    expect(guided.knowledge!.map((k) => k.title)).toEqual(['Profile matvec rocprof optimize']);
  });

  it('keeps the relevance floor when no guidelines are visible', async () => {
    await file(...STRONG);
    const host = hostAnswering(KEYWORDS, '1');
    expect(await inLlama(() => withGuidelines(PROFILE, host))).toEqual({ instruction: PROFILE, applied: [], keywords: fallbackKeywords(PROFILE) });
    expect(host.askModel).not.toHaveBeenCalled();
  });

  it('leaves the instruction as the guidelines left it when the search fails', async () => {
    await inLlama(() => run('guideline_add', ONE_SAMPLE));
    await file(STRONG[0]);
    const { kb } = await openKnowledgeBase();
    const query = kb!.query.bind(kb!);
    const spy = vi.spyOn(kb!, 'query').mockImplementation(async (q) => {
      if (q.includeRecords) throw new Error('engine down');
      return query(q);
    });
    try {
      const guided = await inLlama(() => withGuidelines(PROFILE, hostAnswering(KEYWORDS, 'none'), async () => ({ kb: kb! })));
      expect(guided.instruction).toBe(PROFILE);
      expect(guided).not.toHaveProperty('knowledge');
      expect(guided.note).toMatch(/^No guidelines apply to this assignment/);
    } finally {
      spy.mockRestore();
    }
  });

  it('reaches a coding agent, and the result names what was attached', async () => {
    await inLlama(() => run('guideline_add', ONE_SAMPLE));
    const [id] = await file(STRONG[0]);
    const sent: string[] = [];
    const host: SubagentHost = {
      ...hostAnswering(KEYWORDS, '1'),
      runCodingAgent: async (req) => { sent.push(req.instruction); return { ok: true, report: 'done', sessionId: 'sess_c' }; },
    };
    const tool = createSubagentsPlugin().tools.find((t) => t.name === 'run_coding_agent')!;
    const out = JSON.parse(String(await inLlama(() => runWithSubagentHost(host, () =>
      tool.executor({ provider: 'claude-code', instruction: PROFILE, directory: '/work/x' })))));
    expect(sent[0]).toMatch(/## Guidelines for this assignment[\s\S]*## Relevant knowledge\n/);
    expect(out).toMatchObject({ ok: true, guidelinesAdded: [ONE_SAMPLE.title], knowledgeAdded: [{ id, title: STRONG[0].title, relevance: 0.91 }] });
  });
});

describe('the assignment checklist', () => {
  // Lengths of each instruction description before the checklist: they ride every request of a session with the plugin.
  const BEFORE = { run_subagent: 227, run_coding_agent: 431, run_subagents: 40 };
  const tools = Object.fromEntries(createSubagentsPlugin().tools.map((t) => [t.name, t]));
  const describedBy = (name: keyof typeof BEFORE): string => {
    const param = tools[name].parameters.find((p) => p.name === (name === 'run_subagents' ? 'tasks' : 'instruction'))!;
    return name === 'run_subagents'
      ? String((param as { items?: { properties?: Record<string, { description?: string }> } }).items!.properties!.instruction.description)
      : String(param.description);
  };

  it('is said where every delegating agent writes an assignment, within 600 characters more each', () => {
    for (const name of Object.keys(BEFORE) as Array<keyof typeof BEFORE>) {
      const description = describedBy(name);
      expect(description, name).toContain(ASSIGNMENT_CHECKLIST);
      expect(description.length - BEFORE[name], name).toBeLessThanOrEqual(600);
    }
  });

  it('asks for the conversation\'s instructions and not the standing rules', () => {
    expect(ASSIGNMENT_CHECKLIST).toMatch(/instructions the user gave in this conversation/);
    expect(ASSIGNMENT_CHECKLIST).toMatch(/standing rules\s+reach it already, so do not repeat those/);
    expect(ASSIGNMENT_CHECKLIST.length).toBeLessThanOrEqual(500);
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
      tool.executor({ provider: 'codex', instruction: PROFILE, directory: '/work/x' })))));

    // The assignment itself, then its guidelines: the knowledge protocol reaches
    // the coding agent through its runner, not a preface here.
    expect(sent[0].startsWith(PROFILE)).toBe(true);
    expect(sent[0]).toMatch(/## Guidelines for this assignment[\s\S]*One correctness sample while iterating/);
    expect(out).toMatchObject({ ok: true, guidelinesAdded: [ONE_SAMPLE.title], guidelines: expect.stringMatching(/^Added 1 guideline /) });
  });
});
