/**
 * The delegation tree of a session as a pure, testable model — which agent ran
 * which workflow, which state, which iteration — read off the SAME folded tree
 * the transcript renders (`buildTree`), so the outline is always in the order
 * the transcript shows and a grouping fix lands in both at once.
 *
 * The desktop twin of the VS Code plugin's `src/webview/session/outline.ts`.
 * That one walks the rendered DOM boxes; this one walks the model directly,
 * because the desktop renders through React and has the `ViewState` to hand.
 */
import { stepMeter, type Entry, type ViewState } from '@syndatis-agent/session-view';

import { buildTree } from './TranscriptTree';

/** A node of the folded transcript tree (group box or leaf entry). */
type TreeNode = ReturnType<typeof buildTree>[number];

/** Key of the row standing for the main agent — the session itself. */
export const OUTLINE_ROOT_KEY = '$root';

export type OutlineKind = 'agent' | 'workflow' | 'state' | 'step' | 'role';

export interface OutlineNode {
  key: string;
  label: string;
  kind: OutlineKind;
  tally: string;
  active: boolean;
  children: OutlineNode[];
}

/**
 * Classify a group key by its place in the nesting grammar
 * (`container`, `container/state`, `container/state#n`, `persona~n`).
 * Precedence matters: a loop iteration key (`#n`) also contains a `/`, so the
 * step test must come before the role test.
 */
export function groupKind(state: ViewState, key: string): OutlineKind {
  // A workflow state the run passed through has a StepInfo record. Tested first
  // so a state literally named `subworkflow` (key `<container>/subworkflow`) is
  // classified by its step record, not mistaken for a sub-workflow container.
  if (state.stepInfo[key]) return 'state';
  // A directly-run sub-workflow's container box.
  if (key === 'subworkflow' || key.endsWith('/subworkflow')) return 'workflow';
  // A loop iteration: `<stepKey>#<n>`, whose parent step is a known state.
  const hash = key.lastIndexOf('#');
  if (hash !== -1 && /^\d+$/.test(key.slice(hash + 1)) && state.stepInfo[key.slice(0, hash)]) {
    return 'step';
  }
  // A nested workflow source/role box lives inside a container.
  if (key.includes('/')) return 'role';
  // Otherwise the key is a subagent delegation (persona id, maybe `~2`, `~3`…).
  return 'agent';
}

/**
 * Every proper ancestor group key of `key` in the nesting grammar
 * (`container`, `container/state`, `container/state#n`, `persona~n`,
 * `${container}/${source}`), outermost first — `key` itself excluded.
 *
 * Used to pre-expand the transcript boxes above an outline-selected box in the
 * SAME render that sets the selection, so the target is mounted before the
 * scroll effect looks for it. A `/` is a nesting level; a `#n` suffix is one
 * more level (the loop iteration beneath its state); a `~n` run suffix is NOT —
 * it disambiguates sibling runs of one persona, which stay top-level.
 */
export function ancestorKeys(key: string): string[] {
  const levels: string[] = [];
  let prefix = '';
  const join = (seg: string) => (prefix === '' ? seg : `${prefix}/${seg}`);
  for (const segment of key.split('/')) {
    const hash = segment.indexOf('#');
    if (hash > 0 && /^\d+$/.test(segment.slice(hash + 1))) {
      // `base#n` is two levels: the state, then the iteration box beneath it.
      levels.push(join(segment.slice(0, hash)));
      prefix = join(segment);
      levels.push(prefix);
    } else {
      prefix = join(segment);
      levels.push(prefix);
    }
  }
  // Drop the key itself; every earlier level is a proper ancestor.
  return levels.slice(0, -1);
}

/** Chip text for a kind, shared by the outline and the transcript box headers. */
export function outlineKindLabel(kind: OutlineKind): string {
  switch (kind) {
    case 'agent':
      return 'subagent';
    case 'workflow':
      return 'workflow';
    case 'state':
      return 'state';
    case 'step':
      return 'step';
    case 'role':
      return 'role';
  }
}

/** Total nodes in a forest (each node counts itself plus its descendants). */
export function countNodes(nodes: OutlineNode[]): number {
  let n = 0;
  for (const node of nodes) n += 1 + countNodes(node.children);
  return n;
}

/** Last `/`-separated segment of a key, the fallback label for an unlabelled group. */
function lastSegment(key: string): string {
  const slash = key.lastIndexOf('/');
  return slash === -1 ? key : key.slice(slash + 1);
}

/** Leaf entries anywhere beneath a tree node — the plain child tally. */
function countLeaves(node: TreeNode): number {
  if (node.kind === 'entry') return 1;
  return node.children.reduce((n, c) => n + countLeaves(c), 0);
}

/** Whether any assistant entry beneath a node is still streaming. */
function anyStreaming(node: TreeNode): boolean {
  if (node.kind === 'entry') return node.entry.kind === 'assistant' && node.entry.streaming === true;
  return node.children.some(anyStreaming);
}

/** Fold the folded transcript's group nodes into outline rows (entries are not rows). */
function toOutlineNodes(state: ViewState, nodes: TreeNode[]): OutlineNode[] {
  const out: OutlineNode[] = [];
  for (const node of nodes) {
    if (node.kind !== 'group') continue; // leaf entries have no outline row
    const key = node.key;
    const meter = stepMeter(state, key);
    const tally = meter
      ? meter.total !== undefined
        ? `${meter.completed} / ${meter.total}`
        : `×${meter.completed}`
      : String(countLeaves(node));
    out.push({
      key,
      label: state.groupLabels[key] ?? lastSegment(key),
      kind: groupKind(state, key),
      tally,
      active: anyStreaming(node),
      children: toOutlineNodes(state, node.children),
    });
  }
  return out;
}

/**
 * The whole outline: one root node (the main agent) whose children are the
 * delegation tree in transcript order. The root's tally is the total node
 * count (root excluded); the caller supplies only its label.
 */
export function buildOutline(
  state: ViewState,
  entries: Entry[],
  root: { label: string },
): OutlineNode[] {
  const tree = buildTree(state, entries);
  const children = toOutlineNodes(state, tree);
  const rootActive = tree.some(
    (n) => n.kind === 'entry' && n.entry.kind === 'assistant' && n.entry.streaming === true,
  );
  return [
    {
      key: OUTLINE_ROOT_KEY,
      label: root.label,
      kind: 'agent',
      tally: String(countNodes(children)),
      active: rootActive,
      children,
    },
  ];
}
