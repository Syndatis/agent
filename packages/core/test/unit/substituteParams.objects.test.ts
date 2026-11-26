/**
 * Regression tests for `substituteParams` and `${...}` rendering of
 * non-primitive values.
 *
 * The bug: the previous implementation used `String(value)` on every
 * substituted param, which for objects produces the literal
 * `[object Object]`. That broke every workflow that bound a Foreach
 * iterator to an array of record objects and referenced them via
 * `${item}` in the worker's prompt — the worker would see
 * `[object Object]` instead of the record it was supposed to process,
 * silently corrupting half its findings (the half where the LLM
 * upstream wrote records as raw objects rather than JSON strings).
 */

import { describe, test, expect } from 'vitest';

import { substituteExpressions } from '../../src/agents/workflow-expressions';
import { substituteParams, coerceSubstitutionValue } from '../../src/types/provider';

describe('coerceSubstitutionValue', () => {
  test('strings pass through unchanged', () => {
    expect(coerceSubstitutionValue('hello')).toBe('hello');
    expect(coerceSubstitutionValue('')).toBe('');
  });

  test('null / undefined render as empty string', () => {
    expect(coerceSubstitutionValue(null)).toBe('');
    expect(coerceSubstitutionValue(undefined)).toBe('');
  });

  test('numbers / booleans / bigints use String() — unchanged from old behaviour', () => {
    expect(coerceSubstitutionValue(42)).toBe('42');
    expect(coerceSubstitutionValue(true)).toBe('true');
    expect(coerceSubstitutionValue(false)).toBe('false');
    expect(coerceSubstitutionValue(0)).toBe('0');
  });

  test('plain objects are JSON-stringified (pretty-printed)', () => {
    const out = coerceSubstitutionValue({ url: 'https://x', title: 'X' });
    expect(out).toContain('"url": "https://x"');
    expect(out).toContain('"title": "X"');
    expect(out).not.toContain('[object Object]'); // the bug shape
  });

  test('arrays are JSON-stringified', () => {
    const out = coerceSubstitutionValue([1, 'two', { three: 3 }]);
    expect(out).toContain('1');
    expect(out).toContain('"two"');
    expect(out).toContain('"three": 3');
  });

  test('cyclic / unstringifiable objects fall back to String()', () => {
    // JSON.stringify on a cycle throws TypeError. The helper must not
    // re-throw — it should fall back to String() so a misbehaved
    // intermediate value still produces *something* in the prompt
    // instead of bringing the substitution down.
    const a: { self?: unknown } = {};
    a.self = a;
    expect(() => coerceSubstitutionValue(a)).not.toThrow();
    // String(a) returns '[object Object]' — that's acceptable as a
    // last-resort fallback for genuinely unserialisable values.
    expect(coerceSubstitutionValue(a)).toBe('[object Object]');
  });
});

describe('substituteParams — object values in templates', () => {
  test('Foreach-style iterator binding to a record renders as JSON', () => {
    // Repro of the bug: the workflow author writes `${source}` in a
    // prompt, expecting the whole record. Before the fix this came
    // out as `[object Object]`; after the fix it comes out as the
    // JSON of the record.
    const params = new Map<string, unknown>([
      ['source', { url: 'https://example.org/a', title: 'A', credibility: 'high' }],
      ['source_index', 3],
    ]);
    const template = 'Processing source #${source_index}:\n${source}';
    const out = substituteParams(template, params);
    expect(out).toContain('Processing source #3:');
    expect(out).toContain('"url": "https://example.org/a"');
    expect(out).toContain('"credibility": "high"');
    expect(out).not.toMatch(/\[object Object\]/);
  });

  test('simple string params still substitute as before', () => {
    const params = new Map<string, unknown>([['name', 'Ada']]);
    expect(substituteParams('Hello ${name}', params)).toBe('Hello Ada');
  });

  test('|| fallback chain still works with object values', () => {
    const params = new Map<string, unknown>([
      ['preferred', null],
      ['backup', { kind: 'fallback' }],
    ]);
    const out = substituteParams("${preferred || backup || 'none'}", params);
    expect(out).toContain('"kind": "fallback"');
  });

  test('an expression yielding an object also stringifies (sandboxed path)', async () => {
    // `${item.metadata}` where `metadata` is an object should not
    // produce `[object Object]`.
    const params = new Map<string, unknown>([
      ['item', { id: 7, metadata: { tag: 'urgent', dueIn: 3 } }],
    ]);
    const out = await substituteExpressions('${item.metadata}', params, { trusted: false });
    expect(out).toContain('"tag": "urgent"');
    expect(out).toContain('"dueIn": 3');
    expect(out).not.toMatch(/\[object Object\]/);
  });

  test('the synchronous substitution leaves an expression as written', () => {
    const params = new Map<string, unknown>([['item', { metadata: { tag: 'urgent' } }]]);
    expect(substituteParams('${item.metadata}', params)).toBe('${item.metadata}');
  });

  test('missing simple param still preserves the placeholder', () => {
    // Regression guard: an unset object-typed param shouldn't render
    // as an empty string just because we changed the coercion path —
    // the "preserve placeholder" semantics for unset names must hold.
    const params = new Map<string, unknown>();
    expect(substituteParams('foo ${missing} bar', params)).toBe('foo ${missing} bar');
  });
});
