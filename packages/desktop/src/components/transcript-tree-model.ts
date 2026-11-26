/**
 * The shared transcript folded into its boxes, as a pure model: the
 * transcript tree, the outline beside it and the phone's transcript all read
 * the same tree, so a grouping fix lands in each at once.
 */
import { isGroupVisible, stepMeter, type Entry, type GroupPath, type ViewState } from '@syndatis-agent/session-view';

/** A group box, or a leaf entry, in document order. */
export type TreeNode = { kind: 'group'; key: string; children: TreeNode[] } | { kind: 'entry'; entry: Entry };

/**
 * Fold entries into a group tree. Entries are already in transcript order and a
 * group's entries are contiguous (a subagent blocks while it runs), so a single
 * pass that descends each entry's path is enough — no sorting, no lookahead.
 */
export function buildTree(state: ViewState, entries: Entry[]): TreeNode[] {
  const root: TreeNode[] = [];
  const groups = new Map<string, TreeNode & { kind: 'group' }>();

  for (const entry of entries) {
    // Skip the group levels the model marks as chrome (a lone iteration).
    const path = ((entry as { path?: GroupPath }).path ?? []).filter((key) =>
      isGroupVisible(state, key),
    );
    let siblings = root;
    for (const key of path) {
      let group = groups.get(key);
      if (!group) {
        group = { kind: 'group', key, children: [] };
        groups.set(key, group);
        siblings.push(group);
      }
      siblings = group.children;
    }
    siblings.push({ kind: 'entry', entry });
  }

  // A state can be entered and produce nothing (a gateway, or a step still
  // spinning up). Those boxes still belong on screen — passing THROUGH a state
  // is information — so add any step that no entry created, at the end of its
  // container. Steps with content keep their true position from the pass above;
  // only the empties are appended, in the order they were entered.
  for (const info of Object.values(state.stepInfo)) {
    if (groups.has(info.key)) continue;
    const container = info.key.slice(0, info.key.length - info.state.length - 1);
    const parent = groups.get(container);
    if (!parent) continue;
    const group: TreeNode & { kind: 'group' } = { kind: 'group', key: info.key, children: [] };
    groups.set(info.key, group);
    parent.children.push(group);
  }
  return root;
}

/** Leaf entries anywhere beneath a node: the plain tally of a box. */
export function countLeaves(node: TreeNode): number {
  if (node.kind === 'entry') return 1;
  return node.children.reduce((n, c) => n + countLeaves(c), 0);
}

/** Whether any assistant entry beneath a node is still streaming. */
export function anyStreaming(node: TreeNode): boolean {
  if (node.kind === 'entry') return node.entry.kind === 'assistant' && node.entry.streaming === true;
  return node.children.some(anyStreaming);
}

/** A stable React key for a node. */
export function nodeKey(node: TreeNode): string {
  return node.kind === 'group' ? `g:${node.key}` : `e:${node.entry.id}`;
}

/** A box's tally as text: the engine's "3 / 49" or "×3" meter for a step, else how many entries it holds. */
export function groupTally(state: ViewState, node: TreeNode & { kind: 'group' }): string {
  const meter = stepMeter(state, node.key);
  if (!meter) return String(countLeaves(node));
  return meter.total !== undefined ? `${meter.completed} / ${meter.total}` : `×${meter.completed}`;
}
