/**
 * Regression tests for `parseWorkflowResult`.
 *
 * The agent's terminal Response is `{content: JSON.stringify(stateParams)}`,
 * where the End state's entry action has written `__output` and
 * `__successMessage` into stateParams. This parser is the only thing
 * between that shape on the wire and the workflow-output modal — it
 * has to handle every degraded variant (non-JSON content, no
 * `__output`, bare string result, etc.) without throwing or
 * collapsing useful data.
 */

import { describe, test, expect } from 'vitest';

import { parseWorkflowResult } from '../../src/components/sessionEventReducer';

describe('parseWorkflowResult', () => {
  test('returns null for nullish input', () => {
    expect(parseWorkflowResult(null)).toBeNull();
    expect(parseWorkflowResult(undefined)).toBeNull();
  });

  test('extracts __output + __successMessage from the canonical shape', () => {
    const stateParams = {
      query: 'whatever',
      __output: { summary: 'S', report: 'R', sources: '- a' },
      __successMessage: 'All done.',
    };
    const result = { content: JSON.stringify(stateParams) };
    const parsed = parseWorkflowResult(result);
    expect(parsed).not.toBeNull();
    expect(parsed!.output).toEqual({ summary: 'S', report: 'R', sources: '- a' });
    expect(parsed!.successMessage).toBe('All done.');
    expect(parsed!.raw).toBe(JSON.stringify(stateParams));
  });

  test('tolerates a bare-string `result` (legacy / chat-side shape)', () => {
    const stateParams = { __output: { x: 1 } };
    // Some upstream paths emit `result` as the JSON string directly,
    // not wrapped in {content: ...}. parseWorkflowResult treats a
    // string input as if it were `result.content`.
    const parsed = parseWorkflowResult(JSON.stringify(stateParams));
    expect(parsed?.output).toEqual({ x: 1 });
  });

  test('non-JSON content keeps the raw payload for fallback display', () => {
    const result = { content: 'just some plain text from a chat agent' };
    const parsed = parseWorkflowResult(result);
    expect(parsed).not.toBeNull();
    expect(parsed!.output).toBeNull();
    expect(parsed!.successMessage).toBeNull();
    expect(parsed!.raw).toBe('just some plain text from a chat agent');
  });

  test('JSON without __output still yields a usable fallback', () => {
    // A workflow whose End state had no `outputParams` declared
    // produces stateParams without `__output`. The modal should still
    // be able to show *something* — the raw stateParams blob.
    const stateParams = { someKey: 'someValue', other: 42 };
    const parsed = parseWorkflowResult({ content: JSON.stringify(stateParams) });
    expect(parsed?.output).toBeNull();
    expect(parsed?.successMessage).toBeNull();
    expect(parsed?.raw).toContain('"someKey"');
  });

  test('missing content field → null (nothing useful to show)', () => {
    expect(parseWorkflowResult({})).toBeNull();
    expect(parseWorkflowResult({ content: null })).toBeNull();
    expect(parseWorkflowResult({ content: '' })).toBeNull();
  });

  test('__output that is non-object (e.g. accidentally string) is rejected', () => {
    // Defensive: a workflow that wrote a stringified `__output` would
    // have a `.__output: "..."`. Treat that as "no structured output"
    // rather than the modal trying to call Object.entries on a string.
    const result = { content: JSON.stringify({ __output: 'not an object' }) };
    const parsed = parseWorkflowResult(result);
    expect(parsed?.output).toBeNull();
  });
});
