/**
 * Where a dragged session lands, as plain data.
 *
 * Deliberately free of any `vscode` import: the rules are about what the user
 * meant by dropping here, and every one of them is a decision that shows up as
 * a session quietly filed in the wrong place. That is worth testing without an
 * extension host.
 */

/** The scope a drop resolves to — always a task, never a bare project. */
export interface DropTarget {
  projectId: string;
  taskId: string;
}

/** The kinds of row a drop can land on, reduced to what the decision needs. */
export type DropRow =
  | { kind: 'project'; projectId: string; defaultTaskId: string }
  | { kind: 'task'; projectId: string; taskId: string }
  | { kind: 'session'; sessionId: string }
  | { kind: 'other' };

/**
 * Resolve the drop.
 *
 * A project row means "somewhere in this project", and the only place that can
 * be is its Default task — the same place an unfiled session goes.
 *
 * A session row means the task that session is IN. Dropping next to a sibling
 * is how people file things, and refusing it (the row is not a container)
 * would read as the drop having failed. `placementOf` answers with where the
 * row is actually drawn, which is not always what its metadata says: a session
 * whose task was deleted is drawn under its project's Default.
 *
 * Nothing else is a target. Dropping on a notice or on empty space returns
 * undefined, and the caller does nothing at all rather than guessing.
 */
export function resolveDropTarget(
  row: DropRow | undefined,
  placementOf: (sessionId: string) => DropTarget | undefined,
): DropTarget | undefined {
  if (!row) return undefined;
  switch (row.kind) {
    case 'project':
      return { projectId: row.projectId, taskId: row.defaultTaskId };
    case 'task':
      return { projectId: row.projectId, taskId: row.taskId };
    case 'session':
      return placementOf(row.sessionId);
    default:
      return undefined;
  }
}

/**
 * The sessions that would actually move, given where they already are.
 *
 * Dropping a session onto the task it is already in is not an error and not a
 * request: it is a slip of the hand. Filtering those out keeps the status
 * message honest ("nothing to move") and saves a pointless round trip per row.
 */
export function sessionsToMove(
  sessionIds: readonly string[],
  target: DropTarget,
  placementOf: (sessionId: string) => DropTarget | undefined,
): string[] {
  return sessionIds.filter((id) => {
    const at = placementOf(id);
    return !at || at.taskId !== target.taskId;
  });
}

export interface MoveOutcome {
  moved: number;
  failed: Array<{ sessionId: string; error: string }>;
}

/** What to tell the user after the drop, in one line. */
export function describeMoveOutcome(outcome: MoveOutcome, targetName: string): string {
  const { moved, failed } = outcome;
  if (failed.length === 0) {
    return `Moved ${plural(moved, 'session')} to ${targetName}.`;
  }
  if (moved === 0) {
    return `Could not move ${plural(failed.length, 'session')} to ${targetName}: ${failed[0].error}`;
  }
  // Partial failure is the case worth spelling out: the tree will show some
  // rows moved and some not, and without this the difference looks like a bug.
  return `Moved ${plural(moved, 'session')} to ${targetName}; ${failed.length} failed (${failed[0].error}).`;
}

function plural(n: number, noun: string): string {
  return `${n} ${noun}${n === 1 ? '' : 's'}`;
}
