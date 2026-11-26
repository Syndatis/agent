/**
 * Dragging a session onto another project or task to re-file it.
 *
 * The alternative is the "Move session…" command, which asks two quick-pick
 * questions to say what a drag says in one gesture — fine for one session,
 * tedious for the handful you sort out after a week's work. The tree already
 * draws the answer; this lets the user point at it.
 *
 * Only sessions (chats and workflow runs) are draggable. A project or task
 * row dragged somewhere would have to mean "reparent the group", which the
 * registry does not support (a task belongs to its project for life), so
 * those rows carry no payload at all rather than accepting a drop that would
 * silently do nothing.
 */
import * as vscode from 'vscode';

import type { SyndatisClient } from '../api/client';
import { errorText, logError, logInfo } from '../log';

import {
  describeMoveOutcome,
  resolveDropTarget,
  sessionsToMove,
  type DropRow,
  type DropTarget,
  type MoveOutcome,
} from './session-drop';
import { defaultTaskId } from './session-grouping';
import { ProjectItem, SessionItem, TaskItem, type SessionRow } from './sessions-tree';

/**
 * Our own MIME type rather than the built-in `application/vnd.code.tree.*`.
 * The built-in one means "reorder within this tree", which VS Code will also
 * offer to other views; this payload is only meaningful here.
 */
const SESSION_MIME = 'application/vnd.syndatis.sessions';

export interface SessionDragAndDropDeps {
  /** The connected client, or undefined when the link is down. */
  client: () => SyndatisClient | undefined;
  /** Where each session is currently drawn — see `resolveDropTarget`. */
  placementOf: (sessionId: string) => DropTarget | undefined;
  refresh: () => void;
}

export class SessionDragAndDropController
  implements vscode.TreeDragAndDropController<SessionRow>
{
  readonly dragMimeTypes = [SESSION_MIME];
  readonly dropMimeTypes = [SESSION_MIME];

  constructor(private readonly deps: SessionDragAndDropDeps) {}

  handleDrag(source: readonly SessionRow[], data: vscode.DataTransfer): void {
    const sessions = source.filter((row): row is SessionItem => row instanceof SessionItem);
    const ids = sessions.map((row) => row.snapshot.id);
    if (ids.length === 0) return;
    data.set(SESSION_MIME, new vscode.DataTransferItem(ids));
  }

  async handleDrop(target: SessionRow | undefined, data: vscode.DataTransfer): Promise<void> {
    const item = data.get(SESSION_MIME);
    if (!item) return;
    const ids = asIds(item.value);
    if (ids.length === 0) return;

    const destination = resolveDropTarget(describeRow(target), this.deps.placementOf);
    if (!destination) return;

    const moving = sessionsToMove(ids, destination, this.deps.placementOf);
    if (moving.length === 0) {
      // Dropped where they already are. Saying so beats a silent no-op, which
      // reads as the drag having failed.
      vscode.window.setStatusBarMessage(
        `Already in ${targetName(target)}.`,
        3_000,
      );
      return;
    }

    const client = this.deps.client();
    if (!client) {
      vscode.window.showWarningMessage('Not connected to the Syndatis server, so the sessions were not moved.');
      return;
    }

    const outcome: MoveOutcome = { moved: 0, failed: [] };
    for (const sessionId of moving) {
      try {
        await client.setChatScope(sessionId, destination);
        outcome.moved += 1;
      } catch (err) {
        outcome.failed.push({ sessionId, error: errorText(err) });
        logError(`Could not move session ${sessionId}`, err);
      }
    }

    const message = describeMoveOutcome(outcome, targetName(target));
    logInfo(`Sessions view: ${message}`);
    if (outcome.failed.length > 0) vscode.window.showWarningMessage(message);
    else vscode.window.setStatusBarMessage(message, 4_000);
    this.deps.refresh();
  }
}

/** Reduce a tree row to the little the drop decision needs. */
function describeRow(row: SessionRow | undefined): DropRow | undefined {
  if (row instanceof TaskItem) {
    return { kind: 'task', projectId: row.node.task.projectId, taskId: row.node.task.id };
  }
  if (row instanceof ProjectItem) {
    const project = row.node.project.id;
    // Its own built-in task if it has one; the id it would have otherwise.
    const builtin = row.node.tasks.find((t) => t.task.builtin)?.task.id;
    return { kind: 'project', projectId: project, defaultTaskId: builtin ?? defaultTaskId(project) };
  }
  if (row instanceof SessionItem) return { kind: 'session', sessionId: row.snapshot.id };
  return row ? { kind: 'other' } : undefined;
}

function targetName(row: SessionRow | undefined): string {
  if (row instanceof TaskItem) return `${row.projectName} / ${row.node.task.name}`;
  if (row instanceof ProjectItem) return row.node.project.name;
  if (row instanceof SessionItem) return 'that task';
  return 'there';
}

/**
 * A `DataTransferItem`'s value survives a round trip through the editor as
 * whatever it was set to in-process, but a drop from another window arrives as
 * a string. Accept both rather than trusting the shape.
 */
function asIds(value: unknown): string[] {
  if (Array.isArray(value)) return value.filter((v): v is string => typeof v === 'string');
  if (typeof value === 'string') {
    try {
      const parsed: unknown = JSON.parse(value);
      return Array.isArray(parsed) ? parsed.filter((v): v is string => typeof v === 'string') : [];
    } catch {
      return [];
    }
  }
  return [];
}
