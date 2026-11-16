/**
 * The TODO panel at the side of the session window: the list the session
 * works in, as a tree, read-only. The session's task's and project's lists
 * can be looked at in its place.
 *
 * Two stored preferences, `open` and `hidden` (`useTodoPanel`). Open draws a
 * narrow rail while the session's list is empty and the full panel once it
 * holds an element; hidden draws nothing, whatever any list holds, until the
 * user shows it again.
 *
 * Which list is on display is not a preference: it is the session's own in
 * every new window, and the selector in the header (or the rail's two small
 * buttons) changes it for as long as the window stays open. One list is
 * drawn at a time, from its own snapshot. A blocked element names what it
 * waits for by its title in that same snapshot, never by one found in
 * another list.
 *
 * Elements are named by title. Their ids never reach the screen. Notes are
 * the authors' own words and are shown as written.
 *
 * A working directory that still holds the task list kept before the TODO
 * gets one note saying where that file is and that nothing was imported from
 * it. The open panel shows it under the header; the rail has a small button
 * that opens it. Dismissing it is remembered for that path
 * (`useTodoLegacyHint`), apart from the two preferences above. There is no
 * import here.
 */
import React, { useMemo, useState } from 'react';

import { useTodoLegacyHint } from '../hooks/useTodoLegacyHint';
import type { TodoPanelPreference } from '../hooks/useTodoPanel';
import type { TodoLegacyTasks, TodoNote, TodoScopeEntry, TodoScopeKind } from '../lib/api';
import { legacyTodoTasks, shownTodoList, type TodoSyncState } from '../lib/todo-sync';
import { buildTodoTree, pathTo, shortTime, statusLabel, type TodoNode } from '../lib/todo-tree';

import styles from './TodoPanel.module.css';

export interface TodoPanelProps {
  state: TodoSyncState;
  preference: TodoPanelPreference;
  onPreferenceChange: (value: TodoPanelPreference) => void;
  /** Put another of the session's lists on display. Without it the panel shows the session's own list only. */
  onSelectScope?: (scope: TodoScopeKind) => void;
}

const SCOPE_LABEL: Record<TodoScopeKind, string> = { session: 'Session', task: 'Task', project: 'Project' };

/** "this session's list", "the list of the task Scope selector". */
function scopePhrase(entry: Pick<TodoScopeEntry, 'scope' | 'name'>): string {
  if (entry.scope === 'session') return "this session's list";
  return entry.name ? `the list of the ${entry.scope} ${entry.name}` : `the ${entry.scope}'s list`;
}

function scopeCounts(entry: TodoScopeEntry): string {
  return entry.total === 0 ? 'nothing on it' : `${entry.open} open of ${entry.total}`;
}

const LEGACY_SUMMARY = 'The task list this project kept before the TODO is archived, and was not imported';

/** Where the archived task list is, and that nothing came over from it. */
const LegacyHint: React.FC<{ legacy: TodoLegacyTasks; onDismiss: () => void; className: string }> = ({ legacy, onDismiss, className }) => {
  const count = legacy.entries === undefined ? '' : ` (${legacy.entries} ${legacy.entries === 1 ? 'entry' : 'entries'})`;
  return (
    <div className={className} role="note" data-testid="todo-legacy-hint">
      <p className={styles.legacyText}>
        The task list this project kept before the TODO{count} is archived, unchanged, at{' '}
        <code className={styles.legacyPath}>{legacy.path}</code>.
      </p>
      <p className={styles.legacyText}>Nothing was imported from it. Entries are brought over by hand, when you ask for it.</p>
      <button
        type="button"
        className={styles.legacyDismiss}
        data-testid="todo-legacy-dismiss"
        onClick={onDismiss}
        title="Do not show this note again for this file"
      >
        Dismiss
      </button>
    </div>
  );
};

const TodoPanel: React.FC<TodoPanelProps> = ({ state, preference, onPreferenceChange, onSelectScope }) => {
  const sessionList = state.snapshot;
  const selected = state.selected;
  // The one list on display, and only it: the tree, the counts and the blockers' titles all come from this snapshot.
  const shown = shownTodoList(state);
  const nodes = useMemo(() => (shown ? buildTodoTree(shown) : []), [shown]);
  // What the user folded or unfolded by hand, by element. Anything else follows
  // the default: a closed element is folded, an open one is not. In memory only.
  const [folds, setFolds] = useState<Record<string, boolean>>({});
  // A delegate's assignment is an element of the list it works in, not of a wider one.
  const focus = selected === 'session' ? shown?.focus : undefined;
  const focusPath = useMemo(() => new Set(pathTo(nodes, focus)), [nodes, focus]);
  // The task list kept before the TODO, when the working directory still has it and its note was not dismissed.
  const legacy = legacyTodoTasks(state);
  const legacyHint = useTodoLegacyHint(legacy?.path);
  // On the rail the note is behind a button: there is no room for it.
  const [legacyOpen, setLegacyOpen] = useState(false);

  // An explicit hide wins over everything, a first element included.
  if (preference === 'hidden') return null;

  const hide = (
    <button
      type="button"
      className={styles.hide}
      onClick={() => onPreferenceChange('hidden')}
      aria-label="Hide the TODO panel"
      title="Hide the TODO panel. It stays hidden until you show it again from the top bar."
    >
      ×
    </button>
  );
  const scopes = onSelectScope ? state.scopes : [];
  const widerScopes = scopes.filter((entry) => entry.scope !== 'session');

  if (selected === 'session' && (!sessionList || sessionList.elements.length === 0)) {
    const why = state.unavailable
      ? 'This server has no TODO list.'
      : state.error
        ? `The TODO list could not be loaded: ${state.error}`
        : state.loading
          ? 'Loading the TODO list…'
          : 'Nothing on the TODO list yet. It opens here when the first element is added.';
    return (
      <aside className={styles.rail} data-testid="todo-rail" aria-label="TODO list, empty" title={why}>
        {hide}
        <span className={styles.railLabel}>TODO</span>
        <span className={styles.srOnly}>{why}</span>
        {legacy && legacyHint.visible && (
          <>
            <button
              type="button"
              className={styles.railLegacy}
              data-testid="todo-rail-legacy"
              aria-expanded={legacyOpen}
              aria-label={`${LEGACY_SUMMARY}. ${legacyOpen ? 'Close this note' : 'Show where'}`}
              title={`${LEGACY_SUMMARY}. ${legacyOpen ? 'Close this note.' : 'Show where.'}`}
              onClick={() => setLegacyOpen((open) => !open)}
            >
              i
            </button>
            {legacyOpen && <LegacyHint legacy={legacy} onDismiss={legacyHint.dismiss} className={`${styles.legacy} ${styles.legacyPop}`} />}
          </>
        )}
        {widerScopes.map((entry) => {
          const label = `Look at ${scopePhrase(entry)}: ${scopeCounts(entry)}`;
          return (
            <button
              key={entry.scope}
              type="button"
              className={styles.railScope}
              data-testid={`todo-rail-scope-${entry.scope}`}
              onClick={() => onSelectScope?.(entry.scope)}
              aria-label={label}
              title={label}
            >
              {SCOPE_LABEL[entry.scope].charAt(0)}
              {entry.open > 0 && <span className={styles.railScopeCount}>{entry.open}</span>}
            </button>
          );
        })}
      </aside>
    );
  }

  const shownEntry = scopes.find((entry) => entry.scope === selected) ?? { scope: selected };
  const isFolded = (node: TodoNode) =>
    folds[node.element.id] ?? (node.closed && !focusPath.has(node.element.id));
  const toggle = (node: TodoNode) =>
    setFolds((prev) => ({ ...prev, [node.element.id]: !isFolded(node) }));

  return (
    <aside className={styles.panel} data-testid="todo-panel" data-scope={selected} aria-label="TODO list">
      <div className={styles.head}>
        <span className={styles.headTitle}>TODO</span>
        <span className={styles.headCounts} data-testid="todo-counts">
          {shown
            ? `${shown.counts.open} open of ${shown.counts.total}${shown.counts.blocked > 0 ? ` · ${shown.counts.blocked} blocked` : ''}`
            : ''}
        </span>
        {hide}
      </div>
      {legacy && legacyHint.visible && <LegacyHint legacy={legacy} onDismiss={legacyHint.dismiss} className={styles.legacy} />}
      {scopes.length > 1 && (
        <div className={styles.scopes}>
          <div className={styles.scopeButtons} role="group" aria-label="Which TODO list to show">
            {scopes.map((entry) => (
              <button
                key={entry.scope}
                type="button"
                className={`${styles.scope} ${entry.scope === selected ? styles.scopeOn : ''}`}
                data-testid={`todo-scope-${entry.scope}`}
                aria-pressed={entry.scope === selected}
                onClick={() => onSelectScope?.(entry.scope)}
                title={`Show ${scopePhrase(entry)}: ${scopeCounts(entry)}`}
              >
                {SCOPE_LABEL[entry.scope]}
                {entry.open > 0 && <span className={styles.scopeCount}>{entry.open}</span>}
              </button>
            ))}
          </div>
          <div className={styles.scopeShown} data-testid="todo-scope-shown">
            Showing {scopePhrase(shownEntry)}
            {selected !== 'session' && ', shared by every session filed there'}
          </div>
        </div>
      )}
      {state.error && (
        <div className={styles.problem} role="status">
          Not refreshed: {state.error}
        </div>
      )}
      <div className={styles.scroll}>
        {!shown ? (
          <div className={styles.empty} data-testid="todo-empty">
            {state.error ? 'This list could not be loaded.' : 'Loading…'}
          </div>
        ) : nodes.length === 0 ? (
          <div className={styles.empty} data-testid="todo-empty">
            Nothing on {scopePhrase(shownEntry)} yet.
          </div>
        ) : (
          <ul className={styles.tree}>
            {nodes.map((node) => (
              <TodoRow key={node.element.id} node={node} focus={focus} isFolded={isFolded} onToggle={toggle} />
            ))}
          </ul>
        )}
      </div>
    </aside>
  );
};

const TodoRow: React.FC<{
  node: TodoNode;
  focus?: string;
  isFolded: (node: TodoNode) => boolean;
  onToggle: (node: TodoNode) => void;
}> = ({ node, focus, isFolded, onToggle }) => {
  const { element, flags } = node;
  const hasChildren = node.children.length > 0;
  const folded = hasChildren && isFolded(node);
  const [allNotes, setAllNotes] = useState(false);
  const notes = element.notes;
  const shownNotes = allNotes ? notes : notes.slice(-1);
  const earlier = notes.length - 1;
  const hasMore = earlier > 0 || !!element.details || !!element.doneWhen;

  return (
    <li className={styles.item} data-testid="todo-element" data-status={element.status}>
      <div className={`${styles.row} ${node.closed ? styles.rowClosed : ''} ${element.id === focus ? styles.rowFocus : ''}`}>
        {hasChildren ? (
          <button
            type="button"
            className={styles.caret}
            aria-expanded={!folded}
            aria-label={`${folded ? 'Unfold' : 'Fold'} ${element.title}`}
            onClick={() => onToggle(node)}
          >
            {folded ? '▸' : '▾'}
          </button>
        ) : (
          <span className={styles.caret} aria-hidden="true" />
        )}
        <span className={`${styles.status} ${styles[`status_${element.status}`] ?? ''}`} data-testid="todo-status">
          {statusLabel(element.status)}
        </span>
        <span className={styles.title}>{element.title}</span>
        {folded && (
          <span
            className={styles.folded}
            data-testid="todo-folded-count"
            title={`${node.descendants} ${node.descendants === 1 ? 'element' : 'elements'} folded under this one`}
          >
            {node.descendants} folded
          </span>
        )}
      </div>
      <div className={styles.detail}>
        {element.id === focus && <div className={styles.focusNote}>This session&apos;s assignment</div>}
        {element.status === 'in_progress' && element.owner && (
          <div className={styles.meta}>Worked on by {element.owner.label}</div>
        )}
        {flags.blocked && (
          <div className={styles.blocked} data-testid="todo-blocked">
            <strong>Blocked by:</strong> {node.blockedBy.join('; ')}
          </div>
        )}
        {flags.onHold && <div className={styles.flag}>On hold: a parent is postponed</div>}
        {flags.stale && (
          <div className={styles.flag} data-testid="todo-stale">
            Stale: in progress, untouched for two hours, and nobody is running it
          </div>
        )}
        {flags.allChildrenClosed && <div className={styles.flag}>Every part is closed; no outcome recorded yet</div>}
        {element.outcome && (
          <div className={styles.outcome}>
            <strong>Outcome:</strong> {element.outcome}
          </div>
        )}
        {allNotes && element.details && <div className={styles.meta}>{element.details}</div>}
        {allNotes && element.doneWhen && (
          <div className={styles.meta}>
            <strong>Done when:</strong> {element.doneWhen}
          </div>
        )}
        {shownNotes.length > 0 && (
          <ul className={styles.notes} data-testid="todo-notes">
            {shownNotes.map((note) => (
              <NoteRow key={note.id} note={note} />
            ))}
          </ul>
        )}
        {hasMore && (
          <button type="button" className={styles.more} aria-expanded={allNotes} onClick={() => setAllNotes((v) => !v)}>
            {allNotes
              ? 'Show less'
              : earlier > 0
                ? `Show ${earlier} earlier ${earlier === 1 ? 'note' : 'notes'}`
                : 'Show details'}
          </button>
        )}
      </div>
      {hasChildren && !folded && (
        <ul className={styles.children}>
          {node.children.map((child) => (
            <TodoRow key={child.element.id} node={child} focus={focus} isFolded={isFolded} onToggle={onToggle} />
          ))}
        </ul>
      )}
    </li>
  );
};

const NoteRow: React.FC<{ note: TodoNote }> = ({ note }) => {
  const when = shortTime(note.at);
  return (
    <li className={`${styles.note} ${note.kind === 'system' ? styles.noteSystem : ''}`} data-testid="todo-note">
      <span className={styles.noteHead}>
        {note.by.label}
        {note.to ? ` → ${statusLabel(note.to)}` : ''}
        {when ? ` · ${when}` : ''}
      </span>
      {note.text && <span className={styles.noteText}>{note.text}</span>}
    </li>
  );
};

export default TodoPanel;
