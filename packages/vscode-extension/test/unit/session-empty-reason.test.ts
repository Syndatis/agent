/**
 * The Sessions view's empty-state diagnostic.
 *
 * An empty tree has several very different causes — the server unreachable,
 * one of the two stores failing, genuinely no chats, or everything filtered
 * out by project scoping — and they were previously indistinguishable from
 * the outside. This pins each cause to a message that names it, because the
 * message is what a user (or I) will be reasoning from when it recurs.
 */
import { describe, expect, it } from 'vitest';

import { emptyReason, type FetchResult } from '../../src/views/sessions-tree';

const ok = <T>(label: string, items: T[]): FetchResult<T> => ({ label, items });
const bad = (label: string, error: string): FetchResult<never> => ({ label, items: [], error });

describe('emptyReason', () => {
  it('names the failure when both stores fail', () => {
    const reason = emptyReason(bad('live', 'socket refused'), bad('saved', 'database locked'), '/p', 0);
    expect(reason).toContain('socket refused');
    expect(reason).toContain('database locked');
  });

  it('distinguishes a live-list failure from a history failure', () => {
    expect(emptyReason(bad('live', 'HTTP 500'), ok('saved', []), '/p', 0)).toContain('running sessions');
    expect(emptyReason(ok('live', []), bad('saved', 'HTTP 500'), '/p', 0)).toContain('saved chats');
  });

  it('says so when the server genuinely has nothing', () => {
    expect(emptyReason(ok('live', []), ok('saved', []), '/p', 0)).toMatch(/no running sessions and no saved chats/i);
  });

  it('blames scoping when rows were fetched but all filtered out', () => {
    const reason = emptyReason(ok('live', []), ok('saved', [1, 2, 3]), '/devel/x', 3);
    expect(reason).toContain('/devel/x');
    expect(reason).toContain('3');
  });

  it('does not blame a project when none is open', () => {
    expect(emptyReason(ok('live', []), ok('saved', [1]), undefined, 1)).toBe('No sessions yet.');
  });
});
