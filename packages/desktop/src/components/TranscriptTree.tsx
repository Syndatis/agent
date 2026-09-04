/**
 * Renders the shared session transcript as a nested tree.
 *
 * The desktop's projection of `@syndatis-agent/session-view` — the same model the
 * VS Code plugin and the CLI TUI render, so a transcript looks the same
 * everywhere and a display fix lands once. Entries carry a `path` of group keys
 * (a sub-workflow or subagent, then the workflow state, then the iteration); this
 * folds that flat list back into boxes.
 *
 * Loops fold: revisiting a state adds an iteration to the SAME box rather than
 * stacking a new one, and the box carries the engine's X-of-Y meter — so a
 * 49-source sweep is one metered box, not 49 boxes.
 */
import {
  isGroupVisible,
  stepMeter,
  type Entry,
  type GroupPath,
  type ViewState,
} from '@syndatis-agent/session-view';
import React from 'react';

import styles from './AgentSessionView.module.css';

/** A group box, or a leaf entry, in document order. */
type Node = { kind: 'group'; key: string; children: Node[] } | { kind: 'entry'; entry: Entry };

/**
 * Fold entries into a group tree. Entries are already in transcript order and a
 * group's entries are contiguous (a subagent blocks while it runs), so a single
 * pass that descends each entry's path is enough — no sorting, no lookahead.
 */
export function buildTree(state: ViewState, entries: Entry[]): Node[] {
  const root: Node[] = [];
  const groups = new Map<string, Node & { kind: 'group' }>();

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
    const group: Node & { kind: 'group' } = { kind: 'group', key: info.key, children: [] };
    groups.set(info.key, group);
    parent.children.push(group);
  }
  return root;
}

export interface TranscriptTreeProps {
  state: ViewState;
  entries: Entry[];
  /** Renders one leaf entry; supplied by the session view. */
  renderEntry: (entry: Entry) => React.ReactNode;
}

const TranscriptTree: React.FC<TranscriptTreeProps> = ({ state, entries, renderEntry }) => {
  // NOT memoized on [state, entries]: `session-view`'s reducer mutates its
  // state in place and pushes into the same `entries` array, so both deps stay
  // referentially equal and the memo would freeze the tree at whatever existed
  // when this first mounted. Folding is a single linear pass over the (tail-
  // capped) entry list, so recomputing per render is cheap.
  const tree = buildTree(state, entries);
  return (
    <>
      {tree.map((node) => (
        <TreeNode key={nodeKey(node)} node={node} state={state} renderEntry={renderEntry} />
      ))}
    </>
  );
};

const TreeNode: React.FC<{
  node: Node;
  state: ViewState;
  renderEntry: (entry: Entry) => React.ReactNode;
}> = ({ node, state, renderEntry }) => {
  if (node.kind === 'entry') return <>{renderEntry(node.entry)}</>;
  return <GroupBox node={node} state={state} renderEntry={renderEntry} />;
};

/**
 * One collapsible box. Open by default: a step the user is watching should not
 * have to be clicked open, and collapsing is for tidying finished work away.
 */
const GroupBox: React.FC<{
  node: Node & { kind: 'group' };
  state: ViewState;
  renderEntry: (entry: Entry) => React.ReactNode;
}> = ({ node, state, renderEntry }) => {
  const [collapsed, setCollapsed] = React.useState(false);
  const label = state.groupLabels[node.key] ?? deriveLabel(node.key);
  const meter = stepMeter(state, node.key);

  return (
    <div className={styles.subStateBox} data-testid="group-box" data-group={node.key}>
      <div
        className={styles.subStateHeader}
        onClick={() => setCollapsed((c) => !c)}
        role="button"
        tabIndex={0}
        onKeyDown={(e) => {
          if (e.key === 'Enter' || e.key === ' ') setCollapsed((c) => !c);
        }}
      >
        <span className={styles.subStateCaret}>{collapsed ? '▸' : '▾'}</span>
        <span className={styles.subStateName}>{label}</span>
        {meter ? (
          <span className={styles.subStateMeta} data-testid="group-meter">
            {meter.total !== undefined ? (
              <>
                <span className={styles.subForeachMeter}>
                  {meter.completed} / {meter.total}
                </span>
                <span className={styles.subForeachBar}>
                  <span
                    className={styles.subForeachBarFill}
                    style={{ width: `${pct(meter.completed, meter.total)}%` }}
                  />
                </span>
              </>
            ) : (
              <span className={styles.subForeachMeter}>×{meter.completed}</span>
            )}
          </span>
        ) : (
          <span className={styles.subStateIndex}>{countLeaves(node)}</span>
        )}
      </div>
      {!collapsed && (
        <div className={styles.subStateBody}>
          {node.children.length === 0 ? (
            <div className={styles.subStateEmpty}>no activity yet</div>
          ) : (
            node.children.map((child) => (
              <TreeNode key={nodeKey(child)} node={child} state={state} renderEntry={renderEntry} />
            ))
          )}
        </div>
      )}
    </div>
  );
};

/** Entries anywhere beneath a group, for the plain child tally. */
function countLeaves(node: Node): number {
  if (node.kind === 'entry') return 1;
  return node.children.reduce((n, c) => n + countLeaves(c), 0);
}

function nodeKey(node: Node): string {
  return node.kind === 'group' ? `g:${node.key}` : `e:${node.entry.id}`;
}

/** Fallback title for a group with no registered label. */
function deriveLabel(key: string): string {
  const slash = key.lastIndexOf('/');
  return slash === -1 ? key : key.slice(slash + 1);
}

function pct(completed: number, total: number): number {
  if (total <= 0) return 0;
  return Math.max(0, Math.min(100, Math.round((completed / total) * 100)));
}

export default TranscriptTree;
