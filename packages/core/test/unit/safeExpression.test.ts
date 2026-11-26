import { describe, expect, it } from 'vitest';

import { ExpressionSandbox } from '../../src/providers/ExpressionSandbox.js';
import { allowFunction, evaluateSafeExpression } from '../../src/providers/safe-expression.js';

const sandbox = new ExpressionSandbox();
const untrusted = (expression: string, params: Record<string, unknown> = {}, memory: Record<string, string> = {}, result?: unknown) =>
  sandbox.evaluate(expression, { params: new Map(Object.entries(params)), memory, result }, { timeout: 500 });

describe('untrusted workflow expressions', () => {
  it('cannot reach the host through constructor chains', async () => {
    for (const escape of [
      "Object.constructor('return process')().pid",
      "params.get.constructor('return process')()",
      "({}).constructor.constructor('return process')()",
      "[].map.constructor('return process')()",
      "(() => 1).constructor('return process')()",
      "''.__proto__.constructor.constructor('return process')()",
      "Function('return process')()",
      "globalThis.process.pid",
      "process.pid",
      "require('child_process')",
      "[1].map(Object.getPrototypeOf)[0]",
      "eval('1')",
    ]) {
      const outcome = await untrusted(escape);
      expect(outcome.success, escape).toBe(false);
      expect(JSON.stringify(outcome)).not.toContain(String(process.pid));
    }
  });

  it('cannot change a built-in or the parameters it was given', async () => {
    const original = JSON.parse;
    for (const write of [
      'JSON.parse = () => 1',
      'Object.assign(JSON, { parse: () => 1 })',
      'Math.max = 1',
      "Array.from = () => 'x'",
      "memory.key = 'changed'",
    ]) {
      expect((await untrusted(write, {}, { key: 'v' })).success, write).toBe(false);
    }
    expect(JSON.parse).toBe(original);

    const item = { tag: 'original' };
    expect((await untrusted("(() => { params.get('item').tag = 'changed'; return params.get('item').tag; })()", { item })).value).toBe('original');
    expect(item.tag).toBe('original');
  });

  it('stops a loop that never ends at the deadline', async () => {
    const started = Date.now();
    const outcome = await sandbox.evaluate('(() => { while (true) {} })()', { params: new Map() }, { timeout: 50 });
    expect(outcome).toMatchObject({ success: false, error: expect.stringMatching(/timed out|too many steps/) });
    expect(Date.now() - started).toBeLessThan(2000);
    // The expression cannot catch its own deadline.
    const caught = await sandbox.evaluate('(() => { try { while (true) {} } catch (e) { return "caught"; } })()', { params: new Map() }, { timeout: 50 });
    expect(caught.success).toBe(false);
  });

  it('refuses allocations past its size limits', async () => {
    for (const big of ["'x'.repeat(1e9)", 'Array(1e9).fill(0)', "(() => { let s = 'ab'; for (let i = 0; i < 40; i++) s += s; return s.length; })()", 'Array.from({ length: 1e9 })']) {
      expect((await untrusted(big)).success, big).toBe(false);
    }
  });

  it('evaluates what the shipped workflows write', async () => {
    const memory = {
      candidates: JSON.stringify([{ id: 'c1' }]),
      known_vulns: JSON.stringify([{ id: 'CVE-1', summary: 's', affects: 'lib', code_targets: ['a.c'], source_url: 'u' }]),
      finding_count: '4',
    };
    const security = await untrusted(
      "(() => { const c = JSON.parse(memory['candidates'] || '[]'); const k = JSON.parse(memory['known_vulns'] || '[]'); " +
        "const fromKnown = k.map((v, i) => ({ id: 'known-' + i, file: (v.code_targets && v.code_targets[0]) || v.affects || '', related_cves: [v.id] })); " +
        'return c.concat(fromKnown); })()',
      {}, memory,
    );
    expect(security.value).toEqual([{ id: 'c1' }, { id: 'known-0', file: 'a.c', related_cves: ['CVE-1'] }]);

    expect((await untrusted("{ 'hasMoreIterations': (parseInt(params.get('iterationCount') || '0')) < 5 }", { iterationCount: '3' })).value)
      .toEqual({ hasMoreIterations: true });
    expect((await untrusted("String(params.get('format') || 'medium').toLowerCase()", { format: 'LONG' })).value).toBe('long');
    expect((await untrusted("({ totalFindings: parseInt(memory['finding_count'] || '0', 10), fixApplied: Boolean(memory['fix_summary']) })", {}, memory)).value)
      .toEqual({ totalFindings: 4, fixApplied: false });
    expect((await untrusted("result === 'medium' || result === '' || result == null", {}, {}, 'medium')).value).toBe(true);
    expect((await untrusted('result && result.complete === true', {}, {}, { complete: true })).value).toBe(true);
    expect((await untrusted("memory.get('finding_count') + '/' + memory.has('nope')", {}, memory)).value).toBe('4/false');
  });

  it('runs the wrappers workflow-expressions puts around an expression', () => {
    const missing = evaluateSafeExpression(
      '(() => { try { return (nope + 1); } catch (e) { if (e instanceof ReferenceError) return undefined; throw e; } })()', {});
    expect(missing).toBeUndefined();
    const get = allowFunction((key: string) => (key === '\u0000binding:value' ? 'answer' : undefined));
    const source = '((value, n) => (\n`${value}: ${n * 2}`\n))(params.get("\\u0000binding:value"), 21)';
    expect(evaluateSafeExpression(source, { params: { get } })).toBe('answer: 42');
    // A function handed in that the interpreter was not told it may call is refused.
    expect(() => evaluateSafeExpression(source, { params: { get: () => 'x' } })).toThrow(/cannot be called/);
  });

  it('supports destructuring, spread, loops and optional chaining', () => {
    expect(evaluateSafeExpression(`(() => {
      const [first, ...rest] = [1, 2, 3];
      const { a, b: { c = 5 } = {} } = { a: 1 };
      let total = 0;
      for (const [k, v] of Object.entries({ x: 1, y: 2 })) total += v;
      for (let i = 0; i < 3; i++) { if (i === 1) continue; total += i; }
      const seen = [...new Set(['a', 'a', 'b'])];
      return { first, rest, a, c, total, seen, deep: ({}).missing?.value ?? 'none', sorted: [3, 1, 2].sort((x, y) => x - y) };
    })()`, {})).toEqual({ first: 1, rest: [2, 3], a: 1, c: 5, total: 5, seen: ['a', 'b'], deep: 'none', sorted: [1, 2, 3] });
  });
});

describe('trusted workflow expressions', () => {
  it('keep full access and a writable params view', async () => {
    const params = new Map<string, unknown>();
    const outcome = await sandbox.evaluate("(params.set('n', 1), typeof process.pid)", { params }, { trusted: true });
    expect(outcome).toEqual({ success: true, value: 'number' });
    expect(params.get('n')).toBe(1);
  });
});
