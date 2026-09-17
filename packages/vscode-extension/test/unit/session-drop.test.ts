import { describe, expect, it } from 'vitest';

import {
  describeMoveOutcome,
  resolveDropTarget,
  sessionsToMove,
  type DropTarget,
} from '../../src/views/session-drop';

/** Where each session is currently DRAWN, which is what a drop reasons about. */
const placement: Record<string, DropTarget> = {
  's-general': { projectId: 'general', taskId: 'general:default' },
  's-combat': { projectId: 'my-rpg-engine', taskId: 'my-rpg-engine:combat' },
};
const placementOf = (id: string): DropTarget | undefined => placement[id];

describe('resolveDropTarget', () => {
  it('files into the task that was dropped on', () => {
    expect(
      resolveDropTarget({ kind: 'task', projectId: 'my-rpg-engine', taskId: 'my-rpg-engine:combat' }, placementOf),
    ).toEqual({ projectId: 'my-rpg-engine', taskId: 'my-rpg-engine:combat' });
  });

  it('a project means its Default task — the only place "somewhere in here" can be', () => {
    expect(
      resolveDropTarget({ kind: 'project', projectId: 'my-rpg-engine', defaultTaskId: 'my-rpg-engine:default' }, placementOf),
    ).toEqual({ projectId: 'my-rpg-engine', taskId: 'my-rpg-engine:default' });
  });

  it('a session means the task that session sits in, so dropping beside a sibling works', () => {
    expect(resolveDropTarget({ kind: 'session', sessionId: 's-combat' }, placementOf)).toEqual(placement['s-combat']);
  });

  it('is undefined for a session whose placement is unknown, rather than guessing', () => {
    expect(resolveDropTarget({ kind: 'session', sessionId: 'nobody' }, placementOf)).toBeUndefined();
  });

  it('is undefined for a notice row and for empty space', () => {
    expect(resolveDropTarget({ kind: 'other' }, placementOf)).toBeUndefined();
    expect(resolveDropTarget(undefined, placementOf)).toBeUndefined();
  });
});

describe('sessionsToMove', () => {
  const combat = placement['s-combat'];

  it('drops the ones already there — a slip of the hand is not a request', () => {
    expect(sessionsToMove(['s-combat', 's-general'], combat, placementOf)).toEqual(['s-general']);
  });

  it('moves a session whose placement is unknown rather than skipping it', () => {
    // Better to re-file it (a no-op server-side if it was already right) than
    // to silently ignore a row the user deliberately dragged.
    expect(sessionsToMove(['mystery'], combat, placementOf)).toEqual(['mystery']);
  });

  it('is empty when everything dragged is already in the target', () => {
    expect(sessionsToMove(['s-combat'], combat, placementOf)).toEqual([]);
  });
});

describe('describeMoveOutcome', () => {
  it('reports a clean move, singular and plural', () => {
    expect(describeMoveOutcome({ moved: 1, failed: [] }, 'Combat')).toBe('Moved 1 session to Combat.');
    expect(describeMoveOutcome({ moved: 3, failed: [] }, 'Combat')).toBe('Moved 3 sessions to Combat.');
  });

  it('leads with the failure when nothing moved', () => {
    expect(describeMoveOutcome({ moved: 0, failed: [{ sessionId: 'a', error: 'no such task' }] }, 'Combat')).toBe(
      'Could not move 1 session to Combat: no such task',
    );
  });

  it('spells out a partial failure, which otherwise reads as a bug in the tree', () => {
    const outcome = { moved: 2, failed: [{ sessionId: 'c', error: 'gone' }] };
    expect(describeMoveOutcome(outcome, 'Combat')).toBe('Moved 2 sessions to Combat; 1 failed (gone).');
  });
});
