import BaseLLMExecutor from '../../src/classes/BaseLLMExecutor';
import { Response, Tool } from '../../src/classes/LLMExecutor';
import { createShellExecPlugin } from '../../src/plugins/builtin/shell-exec';

/**
 * The loop guard lives in BaseLLMExecutor.executeTool: when the same tool call
 * (name + args, ignoring the descriptive-mode wfDescription) returns the same
 * result several times in a row, the result comes back with a "[loop guard]"
 * nudge so a confused agent breaks out instead of re-running an already-
 * answered call forever (the internet-researcher's 47× identical web_search).
 *
 * Only `execute` is abstract, so a one-method subclass is enough to drive
 * `executeTool` directly without touching a real LLM.
 */
class TestExecutor extends BaseLLMExecutor {
  async execute(): Promise<Response> {
    return { content: '' };
  }
}

function withTool(tool: Tool): TestExecutor {
  const e = new TestExecutor();
  e.addTool(tool);
  return e;
}

const NUDGE = '[loop guard]';

describe('BaseLLMExecutor tool-repeat loop guard', () => {
  it('nudges once the same call returns the same result 3× in a row', async () => {
    const e = withTool({
      name: 'web_search',
      description: '',
      parameters: [],
      executor: async () => 'RESULTS',
    });
    const call = { name: 'web_search', arguments: { query: 'x' } };
    const r1 = String(await e.executeTool(call));
    const r2 = String(await e.executeTool(call));
    const r3 = String(await e.executeTool(call));
    expect(r1).not.toContain(NUDGE);
    expect(r2).not.toContain(NUDGE);
    expect(r3).toContain(NUDGE);
    // The real result is still delivered — the nudge is appended, not a replacement.
    expect(r3).toContain('RESULTS');
  });

  it('does not nudge when the arguments differ', async () => {
    const e = withTool({
      name: 'web_search',
      description: '',
      parameters: [],
      executor: async (p) => `RESULTS for ${String(p.query)}`,
    });
    for (const q of ['a', 'b', 'c']) {
      const r = String(await e.executeTool({ name: 'web_search', arguments: { query: q } }));
      expect(r).not.toContain(NUDGE);
    }
  });

  it('does not nudge when the same call returns changing results', async () => {
    let n = 0;
    const e = withTool({
      name: 'tick',
      description: '',
      parameters: [],
      executor: async () => `t${n++}`,
    });
    const call = { name: 'tick', arguments: {} };
    for (let i = 0; i < 4; i++) {
      const r = String(await e.executeTool(call));
      expect(r).not.toContain(NUDGE);
    }
  });

  it('ignores wfDescription when matching repeats', async () => {
    const e = withTool({
      name: 'web_search',
      description: '',
      parameters: [],
      executor: async () => 'RESULTS',
    });
    // Same real query, different wfDescription each turn — still a repeat.
    await e.executeTool({ name: 'web_search', arguments: { query: 'x', wfDescription: 'searching foo' } });
    await e.executeTool({ name: 'web_search', arguments: { query: 'x', wfDescription: 'let me search foo' } });
    const r3 = String(
      await e.executeTool({ name: 'web_search', arguments: { query: 'x', wfDescription: 'searching again' } }),
    );
    expect(r3).toContain(NUDGE);
  });

  it('canonicalises argument key order when matching the same call', async () => {
    const e = withTool({
      name: 'lookup',
      description: '',
      parameters: [],
      executor: async () => 'same',
    });
    await e.executeTool({ name: 'lookup', arguments: { a: 1, b: 2 } });
    await e.executeTool({ name: 'lookup', arguments: { b: 2, a: 1 } });
    const third = String(await e.executeTool({ name: 'lookup', arguments: { a: 1, b: 2 } }));
    expect(third).toContain(NUDGE);
  });

  it('does not count identical verification after a different successful edit', async () => {
    const e = new TestExecutor();
    e.addTool({ name: 'build', description: '', parameters: [], executor: async () => 'still failing' });
    e.addTool({ name: 'fs_edit', description: '', parameters: [], executor: async () => 'ok' });
    for (let round = 0; round < 8; round++) {
      const build = String(await e.executeTool({ name: 'build', arguments: {} }));
      expect(build).not.toContain(NUDGE);
      await e.executeTool({
        name: 'fs_edit',
        arguments: { path: 'a.ts', old_string: `old-${round}`, new_string: `new-${round}` },
      });
    }
  });

  it('does not interfere with deterministic polling tools', async () => {
    const e = withTool({
      name: 'check_status',
      description: '',
      parameters: [],
      executor: async () => 'not ready',
    });
    for (let i = 0; i < 12; i++) {
      expect(String(await e.executeTool({ name: 'check_status', arguments: { job: '1' } })))
        .not.toContain(NUDGE);
    }
  });

  it('stops EXECUTING the call once it has repeated 6×, not just nudging', async () => {
    // The nudge is advisory and a stuck model can ignore it — one rewrote the
    // same file 12× against an identical `ok` result. Past the refusal
    // threshold the tool must not run at all, so a tool with side effects
    // stops repeating them.
    let runs = 0;
    const e = withTool({
      name: 'fs_write',
      description: '',
      parameters: [],
      executor: async () => {
        runs++;
        return 'ok';
      },
    });
    const call = { name: 'fs_write', arguments: { path: 'a.md', content: 'x' } };
    for (let i = 0; i < 6; i++) await e.executeTool(call);
    expect(runs).toBe(6);

    const refused = String(await e.executeTool(call));
    expect(refused).toContain('Refusing to run');
    expect(runs).toBe(6); // the 7th call never reached the tool
    // Still refused on subsequent attempts.
    expect(String(await e.executeTool(call))).toContain('Refusing to run');
    expect(runs).toBe(6);
  });

  it('does NOT fire on a call revisited later in the run, with other work in between', async () => {
    // Regression: the counter was per-key and never reset, so ANY call made 3×
    // in a whole run tripped the guard however much happened in between. A
    // planner reading a 20K-line file in blocks and cycling back over ~20 of
    // them (measured median gap: 20 calls) was told it had called each of them
    // "3 times in a row" on more than half its reads.
    const e = withTool({
      name: 'fs_read',
      description: '',
      parameters: [],
      // Deterministic per range, so a revisit genuinely returns an identical result.
      executor: async (args: any) => `lines ${args.start_line}-${args.end_line}`,
    });
    const ranges = Array.from({ length: 20 }, (_, i) => ({ start_line: i * 100, end_line: i * 100 + 9 }));
    // Three full passes over the same 20 ranges: every range is read 3×, but
    // never twice in a row.
    for (let pass = 0; pass < 3; pass++) {
      for (const r of ranges) {
        const out = String(await e.executeTool({ name: 'fs_read', arguments: { path: 'big.cpp', ...r } }));
        expect(out).not.toContain(NUDGE);
      }
    }
  });

  it('still fires on a tight A,B,A,B alternation', async () => {
    // The other half of "in a row": a two-call loop is still a loop.
    const e = withTool({
      name: 'peek',
      description: '',
      parameters: [],
      executor: async (args: any) => `val-${args.k}`,
    });
    let last = '';
    for (let i = 0; i < 3; i++) {
      await e.executeTool({ name: 'peek', arguments: { k: 'a' } });
      last = String(await e.executeTool({ name: 'peek', arguments: { k: 'b' } }));
    }
    expect(last).toContain(NUDGE);
  });

  it('a refusal lapses once the agent has moved on to other work', async () => {
    let runs = 0;
    const e = withTool({
      name: 'fs_write',
      description: '',
      parameters: [],
      executor: async () => {
        runs++;
        return 'ok';
      },
    });
    const stuck = { name: 'fs_write', arguments: { path: 'a.md', content: 'x' } };
    for (let i = 0; i < 6; i++) await e.executeTool(stuck);
    expect(String(await e.executeTool(stuck))).toContain('Refusing to run');
    const runsWhileRefused = runs;

    // Genuine other work moves the clock past the window…
    for (let i = 0; i < 5; i++) {
      await e.executeTool({ name: 'fs_write', arguments: { path: `other${i}.md`, content: 'y' } });
    }
    // …so coming back to it is allowed again rather than barred for the run.
    const again = String(await e.executeTool(stuck));
    expect(again).not.toContain('Refusing to run');
    expect(runs).toBeGreaterThan(runsWhileRefused + 5);
  });

  it('never refuses forever — a refusal always yields so a run cannot be pinned', async () => {
    // A StateMachineAgent's transition tools are ordinary executor-dispatched
    // tools, so a permanently refused call can pin a workflow in the state it
    // was trying to leave. The brake must always eventually let go.
    let runs = 0;
    const e = withTool({
      name: 'transition_to_implement',
      description: '',
      parameters: [],
      executor: async () => {
        runs++;
        return 'Transitioned to implement';
      },
    });
    const call = { name: 'transition_to_implement', arguments: {} };
    const results: string[] = [];
    for (let i = 0; i < 20; i++) results.push(String(await e.executeTool(call)));

    // It does refuse (the brake works)...
    expect(results.some((r) => r.includes('Refusing to run'))).toBe(true);
    // ...but never more than REPEAT_REFUSE_STREAK in a row, and the tool keeps
    // making progress rather than being blocked for the rest of the run.
    let streak = 0;
    let worst = 0;
    for (const r of results) {
      streak = r.includes('Refusing to run') ? streak + 1 : 0;
      worst = Math.max(worst, streak);
    }
    expect(worst).toBeLessThanOrEqual(2);
    expect(results.at(-1)).not.toContain('Refusing to run');
    expect(runs).toBeGreaterThan(10);
  });

  it('ends the turn when a call let through after refusals is repeated into refusal again', async () => {
    // Letting it through without limit made the guard a cycle: a validator
    // re-sent one fs_read 1,463 times in 55 minutes. The count starts over
    // after the stop, so the call is not barred from later turns.
    class TurnExecutor extends TestExecutor {
      ended() {
        const by = this.consumeTurnEnd();
        return by ? this.turnEndedResponse({ content: '' }, by) : null;
      }
    }
    let runs = 0;
    const e = new TurnExecutor();
    e.addTool({ name: 'fs_read', description: '', parameters: [], executor: async () => { runs++; return 'refused: end_line'; } });
    const call = { name: 'fs_read', arguments: { path: 'a.ts', start_line: 1560 } };
    const results: string[] = [];
    for (let i = 0; i < 17; i++) {
      results.push(String(await e.executeTool(call)));
      if (i < 16) expect(e.ended()).toBeNull();
    }
    // 6 runs, 2 refusals, let through: 6 runs, 2 refusals, then the stop.
    expect(runs).toBe(12);
    expect(results.at(-1)).toContain('Ending this turn');
    expect(e.ended()).toMatchObject({ turnEndedBy: 'fs_read', loopGuardStopped: 'fs_read' });
    expect(String(await e.executeTool(call))).not.toContain('[loop guard]');
    expect(runs).toBe(13);
  });

  it('counts throwing calls as activity, so failures do not skew the window', async () => {
    // noteRepeat is only reached on the success path, so before this the clock
    // stood still while a run churned through errors and a legitimate re-read
    // looked like it had happened "1 call ago".
    const e = new TestExecutor();
    e.addTool({
      name: 'read',
      description: '',
      parameters: [],
      executor: async () => 'SAME',
    });
    e.addTool({
      name: 'broken',
      description: '',
      parameters: [],
      executor: async () => {
        throw new Error('boom');
      },
    });
    const read = { name: 'read', arguments: { path: 'a' } };
    await e.executeTool(read);
    await e.executeTool(read);
    // Five failing calls in between is real work, so the next read is NOT "in a row".
    for (let i = 0; i < 5; i++) {
      await expect(e.executeTool({ name: 'broken', arguments: {} })).rejects.toThrow(/boom/);
    }
    expect(String(await e.executeTool(read))).not.toContain(NUDGE);
  });

  it('a genuinely different call is unaffected by another call’s refusal', async () => {
    let runs = 0;
    const e = withTool({
      name: 'fs_write',
      description: '',
      parameters: [],
      executor: async () => {
        runs++;
        return 'ok';
      },
    });
    const stuck = { name: 'fs_write', arguments: { path: 'a.md', content: 'x' } };
    for (let i = 0; i < 7; i++) await e.executeTool(stuck);
    const runsAfterRefusal = runs;
    // Different arguments ⇒ its own counter, so it executes normally.
    const other = String(await e.executeTool({ name: 'fs_write', arguments: { path: 'b.md', content: 'y' } }));
    expect(other).not.toContain('Refusing to run');
    expect(runs).toBe(runsAfterRefusal + 1);
  });

  it('compares results without the fields a tool declares volatile, and still delivers them', async () => {
    let elapsed = 10;
    const e = withTool({
      name: 'run',
      description: '',
      parameters: [],
      volatileResultFields: ['elapsed_ms'],
      executor: async () => JSON.stringify({ ok: true, stdout: 'same', elapsed_ms: elapsed++ }, null, 2),
    });
    const call = { name: 'run', arguments: { command: 'git log' } };
    const results: string[] = [];
    for (let i = 0; i < 3; i++) results.push(String(await e.executeTool(call)));
    expect(results[1]).not.toContain(NUDGE);
    expect(results[2]).toContain(NUDGE);
    expect(results.map((r) => JSON.parse(r.split('\n\n[loop guard]')[0]).elapsed_ms)).toEqual([10, 11, 12]);
  });

  it('still sees a change outside the volatile fields', async () => {
    let n = 0;
    const e = withTool({
      name: 'run',
      description: '',
      parameters: [],
      volatileResultFields: ['elapsed_ms'],
      executor: async () => JSON.stringify({ ok: true, stdout: `line ${n}`, elapsed_ms: n++ }),
    });
    for (let i = 0; i < 4; i++) {
      expect(String(await e.executeTool({ name: 'run', arguments: { command: 'tail log' } }))).not.toContain(NUDGE);
    }
  });

  it('keeps comparing every field of a tool that declares none volatile', async () => {
    let n = 0;
    const e = withTool({
      name: 'clock',
      description: '',
      parameters: [],
      executor: async () => JSON.stringify({ ok: true, stdout: 'same', elapsed_ms: n++ }),
    });
    for (let i = 0; i < 4; i++) {
      expect(String(await e.executeTool({ name: 'clock', arguments: {} }))).not.toContain(NUDGE);
    }
  });

  it('catches the real shell_exec repeating one command whose only change is its timing', async () => {
    const shell = createShellExecPlugin().tools[0];
    const e = withTool(shell);
    const call = { name: 'shell_exec', arguments: { command: 'printf same; sleep 0.01' } };
    const results: string[] = [];
    for (let i = 0; i < 3; i++) results.push(String(await e.executeTool(call)));
    expect(results[2]).toContain(NUDGE);
    for (const result of results) expect(result).toContain('"elapsed_ms"');
  });

  it('refuses the sixth identical shell command in a row but not one after a different command', async () => {
    let runs = 0;
    const e = withTool({
      name: 'shell_exec',
      description: '',
      parameters: [],
      volatileResultFields: ['elapsed_ms'],
      executor: async (p) => {
        runs++;
        return JSON.stringify({ ok: true, command: p.command, stdout: 'unchanged', elapsed_ms: runs });
      },
    });
    const check = { name: 'shell_exec', arguments: { command: 'npm test' } };
    for (let round = 0; round < 8; round++) {
      expect(String(await e.executeTool(check))).not.toContain('Refusing to run');
      await e.executeTool({ name: 'shell_exec', arguments: { command: `sed -i 's/a/b${round}/' src.ts` } });
    }
    const loop = { name: 'shell_exec', arguments: { command: 'git log --oneline -20' } };
    for (let i = 0; i < 6; i++) expect(String(await e.executeTool(loop))).not.toContain('Refusing to run');
    const before = runs;
    expect(String(await e.executeTool(loop))).toContain('Refusing to run');
    expect(runs).toBe(before);
  });
});
