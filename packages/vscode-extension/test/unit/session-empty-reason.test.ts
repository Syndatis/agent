/**
 * The Sessions view's empty-state diagnostic.
 *
 * An empty tree has several very different causes — the server unreachable,
 * one of the two session stores failing, genuinely no chats, or everything
 * sitting in archived groups — and they were previously indistinguishable
 * from the outside. This pins each cause to a message that names it, because
 * the message is what a user (or I) will be reasoning from when it recurs.
 */
import { describe, expect, it } from 'vitest';

import type { FetchResult } from '../../src/views/fetch-result';
import { emptyReason, runsNotLive } from '../../src/views/sessions-tree';

const ok = <T>(label: string, items: T[]): FetchResult<T> => ({ label, items });
const bad = (label: string, error: string): FetchResult<never> => ({ label, items: [], error });

describe('emptyReason', () => {
  it('names the failure when both stores fail', () => {
    const reason = emptyReason(bad('live', 'socket refused'), bad('saved', 'database locked'), 0);
    expect(reason).toContain('socket refused');
    expect(reason).toContain('database locked');
  });

  it('distinguishes a live-list failure from a history failure', () => {
    expect(emptyReason(bad('live', 'HTTP 500'), ok('saved', []), 0)).toContain('running sessions');
    expect(emptyReason(ok('live', []), bad('saved', 'HTTP 500'), 0)).toContain('saved chats');
  });

  it('says so when the server genuinely has nothing', () => {
    expect(emptyReason(ok('live', []), ok('saved', []), 0)).toMatch(/no running sessions and no saved chats/i);
  });

  it('blames archiving when rows were fetched but all hidden with their groups', () => {
    // The actionable part is the toggle: without naming it the user has no
    // way to tell this from a genuinely empty history.
    const reason = emptyReason(ok('live', []), ok('saved', [1, 2, 3]), 3);
    expect(reason).toContain('3');
    expect(reason).toMatch(/Show Archived/);
  });

  it('falls back to a plain statement when nothing was hidden', () => {
    expect(emptyReason(ok('live', []), ok('saved', [1]), 0)).toBe('No sessions yet.');
  });
});

describe('runsNotLive', () => {
  it('leaves out a stored run that is live under either of its ids', () => {
    const run = (executionId: string) => ({ executionId, workflowPath: 'wf', status: 'running', startTime: '2026-01-01T00:00:00Z' }) as never;
    const live = [{ id: 'sess_a', metadata: { executionId: 'exec_a' } }, { id: 'exec_b' }] as never;
    expect(runsNotLive([run('exec_a'), run('exec_b'), run('exec_c')], live)).toEqual([run('exec_c')]);
  });
});
