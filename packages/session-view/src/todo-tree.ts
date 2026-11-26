/**
 * A TODO snapshot as the clients draw it: the elements as a tree, each with
 * what the server derived for it, and its blockers named by title.
 *
 * Nothing here shows an element's id. An id is how the server links elements;
 * the user reads titles. The functions are generic over the element and flag
 * types, so each client keeps the wire types it already has and needs only
 * the fields named here.
 */

/** What the tree reads of an element. */
export interface TodoTreeElement {
  id: string;
  title: string;
  parent: string | null;
  position: number;
  createdAt: string;
  status: string;
}

/** What the tree reads of the server's derived flags: the open prerequisites, by id. */
export interface TodoTreeFlags {
  blockers?: string[];
}

/** What the tree reads of a snapshot. */
export interface TodoTreeSnapshot<E extends TodoTreeElement = TodoTreeElement, F extends TodoTreeFlags = TodoTreeFlags> {
  /** The list's address. */
  list: string;
  elements: E[];
  derived: Record<string, F>;
}

export interface TodoTreeNode<E extends TodoTreeElement = TodoTreeElement, F extends TodoTreeFlags = TodoTreeFlags> {
  element: E;
  flags: F;
  children: Array<TodoTreeNode<E, F>>;
  /** How many elements sit below this one, at any depth. */
  descendants: number;
  /** The titles of the open prerequisites this element waits for. */
  blockedBy: string[];
  /** Rejected, cancelled or finished. */
  closed: boolean;
}

const CLOSED: ReadonlySet<string> = new Set(['rejected', 'cancelled', 'finished']);

/** Rejected, cancelled or finished. */
export function isClosedStatus(status: string): boolean {
  return CLOSED.has(status);
}

/** `in_progress` → `in progress`. */
export function statusLabel(status: string): string {
  return status.replace(/_/g, ' ');
}

/** The server's own order among siblings. */
function order(a: TodoTreeElement, b: TodoTreeElement): number {
  return a.position - b.position || a.createdAt.localeCompare(b.createdAt) || a.id.localeCompare(b.id);
}

/** An element's title by its id, for labels that would otherwise have only the id. */
export function todoTitleLookup(snapshot: Pick<TodoTreeSnapshot, 'elements'> | undefined): (id: string) => string | undefined {
  const titles = new Map((snapshot?.elements ?? []).map((element) => [element.id, element.title]));
  return (id) => titles.get(id);
}

/**
 * Titles for tool-call labels, with more than one list loaded. An id is
 * looked up in the list the call named (`list`), or in `defaultList` when it
 * named none, and in no other: a title is never taken from a different list
 * than the one the call was about. A list that is not loaded answers nothing.
 */
export function todoTitlesByList(
  snapshots: Array<Pick<TodoTreeSnapshot, 'list' | 'elements'> | undefined>,
  defaultList: string | undefined,
): (id: string, list?: string) => string | undefined {
  const lookups = new Map<string, (id: string) => string | undefined>();
  for (const snapshot of snapshots) if (snapshot) lookups.set(snapshot.list, todoTitleLookup(snapshot));
  return (id, list) => {
    const address = list ?? defaultList;
    return address === undefined ? undefined : lookups.get(address)?.(id);
  };
}

/** The list a `todo_*` call named in its arguments, through any door; undefined when it named none (the session's own). */
export function todoCallList(args: unknown): string | undefined {
  if (!args || typeof args !== 'object') return undefined;
  const record = args as Record<string, unknown>;
  // A Codex `mcp_tool_call` item carries the tool's own arguments one level down.
  const inner = record.arguments && typeof record.arguments === 'object' ? (record.arguments as Record<string, unknown>) : record;
  return typeof inner.list === 'string' && inner.list ? inner.list : undefined;
}

/**
 * The tree of one snapshot. A blocker is named by its title in this same
 * snapshot; one that is not in it reads "an element outside this list",
 * whatever other lists are loaded.
 */
export function buildTodoTree<E extends TodoTreeElement, F extends TodoTreeFlags>(
  snapshot: Pick<TodoTreeSnapshot<E, F>, 'elements' | 'derived'>,
): Array<TodoTreeNode<E, F>> {
  const titleOf = todoTitleLookup(snapshot);
  const known = new Set(snapshot.elements.map((element) => element.id));
  const byParent = new Map<string | null, E[]>();
  for (const element of snapshot.elements) {
    // An element whose parent is not in the snapshot still has to be shown.
    const parent = element.parent !== null && known.has(element.parent) && element.parent !== element.id ? element.parent : null;
    const siblings = byParent.get(parent);
    if (siblings) siblings.push(element);
    else byParent.set(parent, [element]);
  }
  const seen = new Set<string>();
  const build = (element: E): TodoTreeNode<E, F> => {
    seen.add(element.id);
    const children = (byParent.get(element.id) ?? [])
      .filter((child) => !seen.has(child.id))
      .sort(order)
      .map(build);
    const flags = snapshot.derived[element.id] ?? ({} as F);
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
export function pathTo(nodes: ReadonlyArray<TodoTreeNode<TodoTreeElement, TodoTreeFlags>>, target: string | undefined): string[] {
  if (!target) return [];
  const walk = (list: ReadonlyArray<TodoTreeNode<TodoTreeElement, TodoTreeFlags>>, trail: string[]): string[] | undefined => {
    for (const node of list) {
      if (node.element.id === target) return trail;
      const found = walk(node.children, [...trail, node.element.id]);
      if (found) return found;
    }
    return undefined;
  };
  return walk(nodes, []) ?? [];
}

/** `14:05` for today, `14 Nov, 14:05` otherwise, in `locale` (the runtime's when unset); empty for a time that does not parse. */
export function shortTime(iso: string, now: Date = new Date(), locale?: string): string {
  const at = new Date(iso);
  if (Number.isNaN(at.getTime())) return '';
  const time = at.toLocaleTimeString(locale, { hour: '2-digit', minute: '2-digit' });
  if (at.toDateString() === now.toDateString()) return time;
  return `${at.toLocaleDateString(locale, { day: 'numeric', month: 'short' })}, ${time}`;
}

/**
 * What an element's folded notes say: "3 notes, latest 14:02", "Details and
 * 1 note", "Details", or null when there is nothing to unfold.
 */
export function notesFoldLabel(notes: ReadonlyArray<{ at: string }>, hasDetails: boolean): string | null {
  if (notes.length === 0) return hasDetails ? 'Details' : null;
  const count = `${notes.length} ${notes.length === 1 ? 'note' : 'notes'}`;
  const latest = shortTime(notes[notes.length - 1].at);
  return `${hasDetails ? `Details and ${count}` : count}${latest ? `, latest ${latest}` : ''}`;
}
