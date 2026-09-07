import { describe, expect, it } from 'vitest';

import { childHost, type SubagentHost } from '../../src/lib/subagent-host.js';

const parent = (descriptiveMode?: boolean): SubagentHost => ({
  emit: () => {},
  allowed: ['reviewer'],
  descriptiveMode,
});

describe('childHost descriptive-mode inheritance', () => {
  it('passes an explicit opt-out down unchanged', () => {
    expect(childHost(parent(false), 'reviewer', ['x']).descriptiveMode).toBe(false);
  });

  it('passes an explicit opt-in down unchanged', () => {
    expect(childHost(parent(true), 'reviewer', ['x']).descriptiveMode).toBe(true);
  });

  it('leaves it undefined (meaning on) when the parent never said', () => {
    expect(childHost(parent(undefined), 'reviewer', ['x']).descriptiveMode).toBeUndefined();
    expect(childHost(undefined, 'reviewer', ['x']).descriptiveMode).toBeUndefined();
  });

  it('survives two levels, so a grandchild still honours the root opt-out', () => {
    const child = childHost(parent(false), 'reviewer', ['planner']);
    const grandchild = childHost(child, 'planner', []);
    expect(grandchild.descriptiveMode).toBe(false);
    expect(grandchild.depth).toBe(2);
  });
});
