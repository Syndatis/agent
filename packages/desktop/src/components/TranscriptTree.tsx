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
import { groupLabel, stepMeter, type Entry, type ViewState } from '@syndatis-agent/session-view';
import React from 'react';

import styles from './AgentSessionView.module.css';
import { groupKind, outlineKindLabel } from './outline';
import { buildTree, countLeaves, nodeKey, type TreeNode as Node } from './transcript-tree-model';

export interface TranscriptTreeProps {
  state: ViewState;
  entries: Entry[];
  /** Renders one leaf entry; supplied by the session view. */
  renderEntry: (entry: Entry) => React.ReactNode;
  /** Group key picked in the outline, highlighted in its box header. */
  selectedKey?: string;
  /**
   * Collapse state, owned by the caller (AgentSessionView). A box whose key is
   * in this set is collapsed. Controlled rather than box-local so the caller can
   * expand a target's ancestors in the same render that selects it — before the
   * scroll effect runs — instead of relying on a reveal effect that would leave
   * the box unmounted for the first scroll.
   */
  collapsedGroups: ReadonlySet<string>;
  /** Toggle a box's collapse state (header click, Enter/Space). */
  onToggle: (key: string) => void;
  /**
   * Caption for the main agent's own un-nested turns. Rendered immediately
   * before the first top-level entry node (not the first child outright), so on
   * a tail-capped run whose first visible node is a delegation box the label
   * does not end up captioning that box. Omit it to show no caption.
   */
  mainChatLabel?: string;
}

const TranscriptTree: React.FC<TranscriptTreeProps> = ({
  state,
  entries,
  renderEntry,
  selectedKey,
  collapsedGroups,
  onToggle,
  mainChatLabel,
}) => {
  // NOT memoized on [state, entries]: `session-view`'s reducer mutates its
  // state in place and pushes into the same `entries` array, so both deps stay
  // referentially equal and the memo would freeze the tree at whatever existed
  // when this first mounted. Folding is a single linear pass over the (tail-
  // capped) entry list, so recomputing per render is cheap.
  const tree = buildTree(state, entries);
  // The "Main chat" caption only makes sense once there is a delegation box to
  // tell the main agent's turns apart, and it belongs on the first of those
  // turns — not on a leading delegation box when the tail starts inside one.
  const hasGroup = tree.some((node) => node.kind === 'group');
  const firstEntryIndex = tree.findIndex((node) => node.kind === 'entry');
  const showMainChatLabel = !!mainChatLabel && hasGroup && firstEntryIndex !== -1;
  return (
    <>
      {tree.map((node, i) => (
        <React.Fragment key={nodeKey(node)}>
          {showMainChatLabel && i === firstEntryIndex && (
            <div className={styles.mainChatLabel}>{mainChatLabel}</div>
          )}
          <TreeNode
            node={node}
            state={state}
            renderEntry={renderEntry}
            selectedKey={selectedKey}
            collapsedGroups={collapsedGroups}
            onToggle={onToggle}
          />
        </React.Fragment>
      ))}
    </>
  );
};

const TreeNode: React.FC<{
  node: Node;
  state: ViewState;
  renderEntry: (entry: Entry) => React.ReactNode;
  selectedKey?: string;
  collapsedGroups: ReadonlySet<string>;
  onToggle: (key: string) => void;
}> = ({ node, state, renderEntry, selectedKey, collapsedGroups, onToggle }) => {
  if (node.kind === 'entry') return <>{renderEntry(node.entry)}</>;
  return (
    <GroupBox
      node={node}
      state={state}
      renderEntry={renderEntry}
      selectedKey={selectedKey}
      collapsedGroups={collapsedGroups}
      onToggle={onToggle}
    />
  );
};

/**
 * One collapsible box. Open by default: a step the user is watching should not
 * have to be clicked open, and collapsing is for tidying finished work away.
 */
const GroupBox: React.FC<{
  node: Node & { kind: 'group' };
  state: ViewState;
  renderEntry: (entry: Entry) => React.ReactNode;
  selectedKey?: string;
  collapsedGroups: ReadonlySet<string>;
  onToggle: (key: string) => void;
}> = ({ node, state, renderEntry, selectedKey, collapsedGroups, onToggle }) => {
  // Collapse state is owned by AgentSessionView, not local here: selecting an
  // outline row expands this box's ancestors in the same render, so a target
  // inside a collapsed ancestor is already mounted when the scroll effect runs.
  const collapsed = collapsedGroups.has(node.key);
  const toggle = () => onToggle(node.key);
  const label = groupLabel(state, node.key);
  const meter = stepMeter(state, node.key);
  // Name what the box is — a subagent, a workflow, a state, a loop iteration,
  // a role — so a delegated run reads as distinct from the main chat's turns.
  const kind = groupKind(state, node.key);
  const selected = node.key === selectedKey;

  return (
    <div
      className={`${styles.subStateBox} ${selected ? styles.subStateSelected : ''}`}
      data-testid="group-box"
      data-group={node.key}
      data-kind={kind}
    >
      <div
        className={styles.subStateHeader}
        onClick={toggle}
        role="button"
        tabIndex={0}
        onKeyDown={(e) => {
          if (e.key === 'Enter' || e.key === ' ') {
            e.preventDefault();
            toggle();
          }
        }}
      >
        <span className={styles.subStateCaret}>{collapsed ? '▸' : '▾'}</span>
        <span className={styles.subStateName}>{label}</span>
        <span className={styles.subStateKind}>{outlineKindLabel(kind)}</span>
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
              <TreeNode
                key={nodeKey(child)}
                node={child}
                state={state}
                renderEntry={renderEntry}
                selectedKey={selectedKey}
                collapsedGroups={collapsedGroups}
                onToggle={onToggle}
              />
            ))
          )}
        </div>
      )}
    </div>
  );
};

function pct(completed: number, total: number): number {
  if (total <= 0) return 0;
  return Math.max(0, Math.min(100, Math.round((completed / total) * 100)));
}

export default TranscriptTree;
