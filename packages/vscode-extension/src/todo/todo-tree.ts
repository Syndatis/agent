/**
 * A TODO snapshot as the panel draws it: the elements as a tree, each with
 * what the server derived for it, and its blockers named by title.
 *
 * Nothing here shows an element's id. An id is how the server links
 * elements; the user reads titles. Same rules as the desktop's
 * `lib/todo-tree.ts`; pure, so the webview bundles it.
 */
import type { TodoElement, TodoFlags, TodoNote, TodoSnapshot, TodoStatus } from '../api/todo-types';

export interface TodoNode {
  element: TodoElement;
  flags: TodoFlags;
  children: TodoNode[];
  /** How many elements sit below this one, at any depth. */
  descendants: number;
  /** The titles of the open prerequisites this element waits for. */
  blockedBy: string[];
  /** Rejected, cancelled or finished. */
  closed: boolean;
}

const CLOSED: ReadonlySet<TodoStatus> = new Set<TodoStatus>(['rejected', 'cancelled', 'finished']);

export function isClosedStatus(status: TodoStatus): boolean {
  return CLOSED.has(status);
}

/** `in_progress` → `in progress`. */
export function statusLabel(status: TodoStatus): string {
  return status.replace(/_/g, ' ');
}

/** The server's own order among siblings. */
function order(a: TodoElement, b: TodoElement): number {
  return a.position - b.position || a.createdAt.localeCompare(b.createdAt) || a.id.localeCompare(b.id);
}

/** An element's title by its id, for labels that would otherwise have only the id. */
export function todoTitleLookup(snapshot: TodoSnapshot | undefined): (id: string) => string | undefined {
  const titles = new Map((snapshot?.elements ?? []).map((element) => [element.id, element.title]));
  return (id) => titles.get(id);
}

/**
 * Titles for tool-call labels, with more than one list loaded. An id is
 * looked up in the list the call named (`list`), or in `defaultList` when it
 * named none, and in no other: a title is never taken from a different list
 * than the one the call was about.
 */
export function todoTitlesByList(
  snapshots: Array<TodoSnapshot | undefined>,
  defaultList: string | undefined,
): (id: string, list?: string) => string | undefined {
  const lookups = new Map<string, (id: string) => string | undefined>();
  for (const snapshot of snapshots) if (snapshot) lookups.set(snapshot.list, todoTitleLookup(snapshot));
  return (id, list) => {
    const address = list ?? defaultList;
    return address === undefined ? undefined : lookups.get(address)?.(id);
  };
}

/** The list a `todo_*` call named in its arguments, through any door; undefined when it named none. */
export function todoCallList(args: unknown): string | undefined {
  if (!args || typeof args !== 'object') return undefined;
  const record = args as Record<string, unknown>;
  // A Codex `mcp_tool_call` item carries the tool's own arguments one level down.
  const inner = record.arguments && typeof record.arguments === 'object' ? (record.arguments as Record<string, unknown>) : record;
  return typeof inner.list === 'string' && inner.list ? inner.list : undefined;
}

/**
 * The tree of one snapshot. A blocker is named by its title in this same
 * snapshot; one that is not in it reads "an element outside this list".
 */
export function buildTodoTree(snapshot: TodoSnapshot): TodoNode[] {
  const titleOf = todoTitleLookup(snapshot);
  const known = new Set(snapshot.elements.map((element) => element.id));
  const byParent = new Map<string | null, TodoElement[]>();
  for (const element of snapshot.elements) {
    // An element whose parent is not in the snapshot still has to be shown.
    const parent = element.parent !== null && known.has(element.parent) && element.parent !== element.id ? element.parent : null;
    const siblings = byParent.get(parent);
    if (siblings) siblings.push(element);
    else byParent.set(parent, [element]);
  }
  const seen = new Set<string>();
  const build = (element: TodoElement): TodoNode => {
    seen.add(element.id);
    const children = (byParent.get(element.id) ?? [])
      .filter((child) => !seen.has(child.id))
      .sort(order)
      .map(build);
    const flags = snapshot.derived[element.id] ?? {};
    const blockedBy = [...new Set((flags.blockers ?? []).map((id) => titleOf(id) ?? 'an element outside this list'))];
    return {
      element,
      flags,
      children,
      descendants: children.reduce((sum, child) => sum + 1 + child.descendants, 0),
      blockedBy,
      closed: isClosedStatus(element.status),
    };
  };
  return (byParent.get(null) ?? []).sort(order).map(build);
}

/** The ids on the way down to `target`, itself excluded: what must be unfolded for it to show. */
export function pathTo(nodes: TodoNode[], target: string | undefined): string[] {
  if (!target) return [];
  const walk = (list: TodoNode[], trail: string[]): string[] | undefined => {
    for (const node of list) {
      if (node.element.id === target) return trail;
      const found = walk(node.children, [...trail, node.element.id]);
      if (found) return found;
    }
    return undefined;
  };
  return walk(nodes, []) ?? [];
}

/** `14:05` for today, `14 Nov, 14:05` otherwise; empty for a time that does not parse. */
export function shortTime(iso: string, now: Date = new Date()): string {
  const at = new Date(iso);
  if (Number.isNaN(at.getTime())) return '';
  const time = at.toLocaleTimeString(undefined, { hour: '2-digit', minute: '2-digit' });
  if (at.toDateString() === now.toDateString()) return time;
  return `${at.toLocaleDateString(undefined, { day: 'numeric', month: 'short' })}, ${time}`;
}

/**
 * The label of an element's notes fold ("Details and 3 notes, latest 14:05"),
 * or null when there is nothing to fold: no notes, details or done-when.
 */
export function notesFoldLabel(notes: readonly TodoNote[], hasDetails: boolean, now: Date = new Date()): string | null {
  if (notes.length === 0) return hasDetails ? 'Details' : null;
  const count = `${notes.length} ${notes.length === 1 ? 'note' : 'notes'}`;
  const latest = shortTime(notes[notes.length - 1].at, now);
  return `${hasDetails ? `Details and ${count}` : count}${latest ? `, latest ${latest}` : ''}`;
}
