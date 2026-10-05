/**
 * The delegation tree beside the chat transcript: a navigable outline of every
 * subagent / workflow / state / iteration box, so a long run can be jumped
 * around rather than scrolled. Clicking a row scrolls the transcript to the box
 * with the matching `data-group` key.
 */
import { type Entry, type ViewState } from '@syndatis-agent/session-view';
import React from 'react';

import styles from './AgentSessionView.module.css';
import { OUTLINE_ROOT_KEY, buildOutline, outlineKindLabel, type OutlineNode } from './outline';

export interface OutlineTreeProps {
  state: ViewState;
  entries: Entry[];
  rootLabel: string;
  selectedKey?: string;
  onSelect: (key: string) => void;
}

const OutlineTree: React.FC<OutlineTreeProps> = ({
  state,
  entries,
  rootLabel,
  selectedKey,
  onSelect,
}) => {
  // NOT memoized on [state, entries]: the shared reducer mutates state in place
  // and pushes into the same `entries` array, so both deps stay referentially
  // equal and a memo would freeze the tree. Building the outline is a linear
  // pass over the (tail-capped) entry list, so recomputing per render is cheap.
  const nodes = buildOutline(state, entries, { label: rootLabel });
  return (
    <div className={styles.outlineTree}>
      <div className={styles.outlineHead}>Outline</div>
      {nodes.map((node) => (
        <OutlineRow
          key={node.key}
          node={node}
          depth={0}
          isRoot={node.key === OUTLINE_ROOT_KEY}
          selectedKey={selectedKey}
          onSelect={onSelect}
        />
      ))}
    </div>
  );
};

const OutlineRow: React.FC<{
  node: OutlineNode;
  depth: number;
  isRoot: boolean;
  selectedKey?: string;
  onSelect: (key: string) => void;
}> = ({ node, depth, isRoot, selectedKey, onSelect }) => {
  // Open by default — a run the user is watching should be visible without a
  // click; folding is for tidying finished branches away. Fold state is local
  // to the outline, independent of the transcript boxes' own collapse state.
  const [collapsed, setCollapsed] = React.useState(false);
  const hasChildren = node.children.length > 0;
  const rowClass = [
    styles.outlineRow,
    node.key === selectedKey ? styles.outlineSelected : '',
    node.active ? styles.outlineActive : '',
  ]
    .filter(Boolean)
    .join(' ');

  return (
    <>
      <div
        className={rowClass}
        data-testid={isRoot ? 'outline-root' : 'outline-row'}
        data-key={node.key}
        data-kind={node.kind}
        role="button"
        tabIndex={0}
        aria-expanded={hasChildren ? !collapsed : undefined}
        onClick={() => onSelect(node.key)}
        onKeyDown={(e) => {
          if (e.key === 'Enter' || e.key === ' ') {
            e.preventDefault();
            onSelect(node.key);
          } else if (e.key === 'ArrowRight' && hasChildren) {
            e.preventDefault();
            setCollapsed(false);
          } else if (e.key === 'ArrowLeft' && hasChildren) {
            e.preventDefault();
            setCollapsed(true);
          }
        }}
      >
        {hasChildren ? (
          // A plain span, not a nested role="button": a focusable control inside
          // the focusable row trips axe's nested-interactive / no-focusable-content
          // rules. Folding by keyboard is on the row (ArrowLeft / ArrowRight).
          <span
            className={styles.outlineCaret}
            onClick={(e) => {
              e.stopPropagation();
              setCollapsed((c) => !c);
            }}
          >
            {collapsed ? '▸' : '▾'}
          </span>
        ) : (
          <span className={styles.outlineCaret} />
        )}
        <span className={styles.outlineLabel}>{node.label}</span>
        {!isRoot && <span className={styles.outlineKind}>{outlineKindLabel(node.kind)}</span>}
        {node.tally && <span className={styles.outlineTally}>{node.tally}</span>}
      </div>
      {hasChildren && !collapsed && (
        <div className={styles.outlineChildren}>
          {node.children.map((child) => (
            <OutlineRow
              key={child.key}
              node={child}
              depth={depth + 1}
              isRoot={false}
              selectedKey={selectedKey}
              onSelect={onSelect}
            />
          ))}
        </div>
      )}
    </>
  );
};

export default OutlineTree;
