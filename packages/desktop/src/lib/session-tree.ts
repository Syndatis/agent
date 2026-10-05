/**
 * Fold a flat list of sessions into a parent/child forest.
 *
 * A session records the session that spawned it (`parentSessionId`) — a chat's
 * run_coding_agent / workspace_launch child. The lists that render sessions
 * (the sidebar's Recent Chats, the WorkspaceHub activity feed) fetch a capped,
 * project-filtered slice, so a child's parent is frequently absent from the
 * same slice. The folding rules are therefore deliberately forgiving: a session
 * must NEVER disappear from the list just because its parent is not present.
 */

export interface SessionTreeItem {
  id: string;
  parentSessionId?: string;
}

export interface SessionTreeNode<T> {
  item: T;
  children: Array<SessionTreeNode<T>>;
}

/**
 * Build the forest. An item is a ROOT when its `parentSessionId` is absent,
 * blank, equal to its own id, names an id not present in `items`, or sits on a
 * parent chain that loops (promoted rather than recursing forever). Everything
 * else nests under its parent. Sibling order follows input order — nothing is
 * sorted — and every input item appears exactly once.
 */
export function buildSessionTree<T extends SessionTreeItem>(
  items: T[],
): Array<SessionTreeNode<T>> {
  const nodes = new Map<string, SessionTreeNode<T>>();
  // First item wins a duplicate id, so a later row cannot orphan an earlier
  // one that already anchored children.
  for (const item of items) {
    if (!nodes.has(item.id)) nodes.set(item.id, { item, children: [] });
  }

  // The parent to attach `item` under, or null when it is a root. Walking the
  // ancestor chain with a seen-set makes the resolution cycle-safe: a chain
  // that loops back (to this item or to any ancestor already seen) resolves to
  // a root instead of recursing forever.
  const parentFor = (item: T): string | null => {
    const pid = item.parentSessionId;
    if (!pid || pid === item.id || !nodes.has(pid)) return null;
    const seen = new Set<string>([item.id]);
    let cursor: T | undefined = nodes.get(pid)?.item;
    while (cursor) {
      if (seen.has(cursor.id)) return null; // cycle: promote to root
      seen.add(cursor.id);
      const next = cursor.parentSessionId;
      if (!next || next === cursor.id || !nodes.has(next)) break; // chain ends
      cursor = nodes.get(next)?.item;
    }
    return pid;
  };

  const roots: Array<SessionTreeNode<T>> = [];
  for (const item of items) {
    const node = nodes.get(item.id);
    // Only the first occurrence of a duplicate id owns a node; skip the rest.
    if (!node || node.item !== item) continue;
    const parentId = parentFor(item);
    if (parentId === null) roots.push(node);
    else nodes.get(parentId)!.children.push(node);
  }
  return roots;
}

/** Count every node below `node` — the whole subtree, not just direct children. */
export function countDescendants<T>(node: SessionTreeNode<T>): number {
  let total = 0;
  for (const child of node.children) total += 1 + countDescendants(child);
  return total;
}
