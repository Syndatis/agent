import { describe, expect, test } from 'vitest';

import { ToolCallEventCorrelator } from '../../src/lib/ToolCallEventCorrelator.js';

describe('ToolCallEventCorrelator', () => {
  test('missing provider ids pair in FIFO order and receive unique local ids', () => {
    const ids = new ToolCallEventCorrelator('run-1');
    const first = ids.request(undefined, 'fetch', 'researcher');
    const second = ids.request(undefined, 'fetch', 'researcher');

    expect(first).not.toBe(second);
    expect(ids.result(undefined, 'fetch', 'researcher')).toBe(first);
    expect(ids.result(undefined, 'fetch', 'researcher')).toBe(second);
  });

  test('duplicate provider ids do not become duplicate transcript ids', () => {
    const ids = new ToolCallEventCorrelator('run-2');
    const first = ids.request('duplicate', 'read', 'planner');
    const second = ids.request('duplicate', 'read', 'planner');

    expect(new Set([first, second]).size).toBe(2);
    expect(first).not.toContain('duplicate');
    expect(ids.result('duplicate', 'read', 'planner')).toBe(first);
    expect(ids.result('duplicate', 'read', 'planner')).toBe(second);
  });

  test('same-name calls from concurrent emitters cannot cross-pair', () => {
    const ids = new ToolCallEventCorrelator('run-3');
    const planner = ids.request(undefined, 'search', 'planner');
    const reviewer = ids.request(undefined, 'search', 'reviewer');

    expect(ids.result(undefined, 'search', 'reviewer')).toBe(reviewer);
    expect(ids.result(undefined, 'search', 'planner')).toBe(planner);
  });

  test('an id appearing only on the result still falls back to the pending name', () => {
    const ids = new ToolCallEventCorrelator('run-4');
    const request = ids.request(undefined, 'build');
    expect(ids.result('late-provider-id', 'build')).toBe(request);
  });
});
