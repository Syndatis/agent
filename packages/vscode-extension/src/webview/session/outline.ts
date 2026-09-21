/**
 * The delegation tree of a session — which agent ran which workflow, which
 * state, which iteration — as a navigable outline beside the transcript.
 *
 * The transcript's nested boxes already ARE that tree (an entry's group path
 * is root-first: subagent → workflow → state → iteration), so the outline is
 * read off the rendered boxes rather than modelled twice, and is therefore
 * always in the order the transcript shows them: latest activity last.
 */
import { escapeHtml } from '../markdown';

export interface OutlineNode {
  key: string;
  label: string;
  /** Child count or the step's X-of-Y meter, as the box header shows it. */
  tally: string;
  /** Something inside this box is still streaming. */
  active: boolean;
  children: OutlineNode[];
}

export interface OutlineDecor {
  labelOf: (key: string) => string;
  tallyOf: (box: HTMLElement) => string;
}

/** Build the tree from the boxes nested under `container`, in document order. */
export function buildOutline(container: ParentNode, decor: OutlineDecor): OutlineNode[] {
  const nodes: OutlineNode[] = [];
  for (const child of container.children) {
    if (!(child instanceof HTMLElement)) continue;
    if (child.classList.contains('group')) {
      const body = child.querySelector(':scope > .group-body');
      nodes.push({
        key: child.dataset.key ?? '',
        label: decor.labelOf(child.dataset.key ?? ''),
        tally: decor.tallyOf(child),
        active: child.querySelector('.streaming') !== null,
        children: body ? buildOutline(body, decor) : [],
      });
    } else if (!child.classList.contains('entry')) {
      // Entries are leaves; anything else is chrome that may wrap boxes.
      nodes.push(...buildOutline(child, decor));
    }
  }
  return nodes;
}

/** Key of the row standing for the main agent — the session itself. */
export const OUTLINE_ROOT_KEY = '$root';

/**
 * The whole tree: the main agent at the top, its delegations underneath.
 * The root is a real row so the transcript's own turns have somewhere to
 * go back to; it is active while the main agent itself is generating.
 */
export function buildOutlineTree(
  container: ParentNode,
  decor: OutlineDecor,
  root: { label: string; tally: string },
): OutlineNode[] {
  return [
    {
      key: OUTLINE_ROOT_KEY,
      label: root.label,
      tally: root.tally,
      active: container.querySelector(':scope > .entry .streaming') !== null,
      children: buildOutline(container, decor),
    },
  ];
}

export interface OutlineView {
  /** Keys whose children are folded in the outline (independent of the transcript). */
  folded: ReadonlySet<string>;
  selected?: string;
}

/**
 * Rows nest structurally — a node's children sit in an `.outline-children`
 * block after its row — and the stylesheet indents each block. Depth used to
 * ride an inline `style="--depth:N"`, which the webview's Content Security
 * Policy (`style-src` is the stylesheet alone) silently drops, so every row
 * sat flush left and the tree read as a list.
 */
export function outlineHtml(nodes: OutlineNode[], view: OutlineView): string {
  if (nodes.length === 0) return '';
  return nodes
    .map((node) => {
      const folded = view.folded.has(node.key);
      const hasChildren = node.children.length > 0;
      const classes = [
        'outline-row',
        node.active ? 'active' : '',
        node.key === view.selected ? 'selected' : '',
      ]
        .filter(Boolean)
        .join(' ');
      const caret = hasChildren
        ? `<span class="outline-caret" data-fold="${escapeHtml(node.key)}" title="${folded ? 'Expand' : 'Collapse'} in outline">${folded ? '▸' : '▾'}</span>`
        : `<span class="outline-caret leaf"></span>`;
      const children =
        hasChildren && !folded ? `<div class="outline-children">${outlineHtml(node.children, view)}</div>` : '';
      return (
        `<div class="${classes}" data-key="${escapeHtml(node.key)}" title="${escapeHtml(node.label)}">` +
        caret +
        `<span class="outline-label">${escapeHtml(node.label)}</span>` +
        (node.tally ? `<span class="outline-tally">${escapeHtml(node.tally)}</span>` : '') +
        `</div>` +
        children
      );
    })
    .join('');
}

/** Every key in the tree, for expand/collapse-all over the outline itself. */
export function outlineKeys(nodes: OutlineNode[]): string[] {
  const keys: string[] = [];
  const walk = (list: OutlineNode[]) => {
    for (const n of list) {
      if (n.children.length > 0) keys.push(n.key);
      walk(n.children);
    }
  };
  walk(nodes);
  return keys;
}
