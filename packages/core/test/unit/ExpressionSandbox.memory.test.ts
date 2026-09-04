import { describe, expect, test, beforeEach } from 'vitest';

import { ExpressionSandbox, resetSandbox } from '../../src/providers/ExpressionSandbox';

/**
 * Regression test for the `memory is not defined` failure in
 * Foreach.collectionProvider expressions. The sandbox now exposes
 * `memory` to every expression — both as a plain object
 * (`memory['key']`) and via `memory.get(key)` / `memory.has(key)`,
 * mirroring the `params` accessor surface. Read-only: mutation must
 * go through the memory_set / memory_remove LLM tools.
 */
describe('ExpressionSandbox.memory exposure', () => {
  let sandbox: ExpressionSandbox;

  beforeEach(async () => {
    resetSandbox();
    sandbox = new ExpressionSandbox();
    await sandbox.initialize();
  });

  test('bracket access: memory["key"] resolves to the value', async () => {
    const res = await sandbox.evaluate(
      `memory['greeting']`,
      { params: new Map(), memory: { greeting: 'hello' } },
      { trusted: false },
    );
    expect(res.success).toBe(true);
    expect(res.value).toBe('hello');
  });

  test('bracket access on a missing key returns undefined (NOT a thrown error)', async () => {
    const res = await sandbox.evaluate(
      `memory['nope']`,
      { params: new Map(), memory: { greeting: 'hello' } },
      { trusted: false },
    );
    expect(res.success).toBe(true);
    expect(res.value).toBeUndefined();
  });

  test('the security-auditor pattern: JSON.parse(memory["candidates"] || "[]") works', async () => {
    const candidates = [
      { file: 'a.ts', vuln_class: 'XSS' },
      { file: 'b.ts', vuln_class: 'SQLi' },
    ];
    const res = await sandbox.evaluate(
      `JSON.parse(memory['candidates'] || '[]')`,
      {
        params: new Map(),
        memory: { candidates: JSON.stringify(candidates) },
      },
      { trusted: true },
    );
    expect(res.success).toBe(true);
    expect(res.value).toEqual(candidates);
  });

  test('the security-auditor filter pattern works on an empty memory', async () => {
    // Foreach collection expression on an empty memory should yield
    // an empty array, not throw — this is what guards the workflow
    // against running the loop body with no data.
    const res = await sandbox.evaluate(
      `JSON.parse(memory['findings_list'] || '[]').filter(f => f.status === 'CONFIRMED' || f.status === 'SUSPICIOUS')`,
      { params: new Map(), memory: {} },
      { trusted: true },
    );
    expect(res.success).toBe(true);
    expect(res.value).toEqual([]);
  });

  test('memory.get(key) accessor mirrors params.get(key)', async () => {
    const res = await sandbox.evaluate(
      `memory.get('greeting')`,
      { params: new Map(), memory: { greeting: 'hello' } },
      { trusted: false },
    );
    expect(res.success).toBe(true);
    expect(res.value).toBe('hello');
  });

  test('memory.has(key) returns true for present keys and false otherwise', async () => {
    const res = await sandbox.evaluate(
      `[memory.has('greeting'), memory.has('nope')]`,
      { params: new Map(), memory: { greeting: 'hello' } },
      { trusted: false },
    );
    expect(res.success).toBe(true);
    expect(res.value).toEqual([true, false]);
  });

  test('expressions still work when no memory is supplied (backward compat)', async () => {
    // The pre-existing call sites that didn't pass memory keep
    // working — `memory` is an empty object, not undefined.
    const res = await sandbox.evaluate(
      `memory['x'] || 'fallback'`,
      { params: new Map() },
      { trusted: false },
    );
    expect(res.success).toBe(true);
    expect(res.value).toBe('fallback');
  });

  test('memory is read-only: mutation attempts cannot change the value', async () => {
    // Providers MUST NOT mutate memory — that path is reserved for
    // memory_set / memory_remove LLM tools (so the event log is
    // accurate, snapshots are consistent, etc.). The sandbox
    // exposes memory as a frozen object, so assignment either:
    //   - throws in strict mode (the fallback path uses
    //     `"use strict"`), or
    //   - is silently dropped (some sandbox paths run sloppy mode).
    // Either way, the original value is preserved when read.
    const ctx = { params: new Map(), memory: { k: 'original' } as Record<string, string> };

    // Attempt mutation (may succeed or throw — both are acceptable).
    await sandbox.evaluate(
      `memory['k'] = 'overwritten'`,
      ctx,
      { trusted: false },
    );

    // Read back — must still be the original. The snapshot we
    // passed in is also unchanged: providers cannot reach into
    // the live memory map.
    const readBack = await sandbox.evaluate(
      `memory['k']`,
      ctx,
      { trusted: false },
    );
    expect(readBack.success).toBe(true);
    expect(readBack.value).toBe('original');
    expect(ctx.memory.k).toBe('original');
  });

  test('params and memory coexist without colliding', async () => {
    const params = new Map<string, unknown>([['paramKey', 42]]);
    const res = await sandbox.evaluate(
      `[params.get('paramKey'), memory['memKey']]`,
      { params, memory: { memKey: 'mem-value' } },
      { trusted: false },
    );
    expect(res.success).toBe(true);
    expect(res.value).toEqual([42, 'mem-value']);
  });
});
