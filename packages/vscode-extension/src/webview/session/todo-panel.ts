/**
 * The TODO panel of a session surface: the list the session works in, as a
 * tree, read-only. Its task's and its project's lists can be looked at in
 * its place.
 *
 * Markup only; the host keeps the lists current (`TodoSync`) and the webview
 * wires the clicks. Elements are named by title, never by id. Each element's
 * notes (with its details and done-when) sit behind one toggle, closed until
 * the user opens it; the toggle says how many notes there are and when the
 * latest was written. A closed element's children are folded unless the user
 * unfolds them, the way the desktop panel does.
 */
import {
  buildTodoTree,
  legacyTodoTasks,
  notesFoldLabel,
  pathTo,
  shortTime,
  shownTodoList,
  statusLabel,
  type TodoSyncState,
  type TodoTreeNode,
} from '@syndatis-agent/session-view';

import type { TodoElement, TodoFlags, TodoLegacyTasks, TodoNote, TodoScopeEntry, TodoScopeKind } from '../../api/types';
import { escapeHtml } from '../markdown';

type TodoNode = TodoTreeNode<TodoElement, TodoFlags>;

export interface TodoPanelUi {
  /** Elements whose notes the user opened. Everything else is closed. */
  notesOpen: ReadonlySet<string>;
  /** Folds the user set by hand, by element; anything else follows the default. */
  folds: Readonly<Record<string, boolean>>;
  /** Paths of archived task lists whose note the user dismissed. */
  legacyDismissed?: ReadonlySet<string>;
  now?: Date;
}

const SCOPE_LABEL: Record<TodoScopeKind, string> = { session: 'Session', task: 'Task', project: 'Project' };

function scopePhrase(entry: Pick<TodoScopeEntry, 'scope' | 'name'>): string {
  if (entry.scope === 'session') return "this session's list";
  return entry.name ? `the list of the ${entry.scope} ${entry.name}` : `the ${entry.scope}'s list`;
}

function scopeCounts(entry: TodoScopeEntry): string {
  return entry.total === 0 ? 'nothing on it' : `${entry.open} open of ${entry.total}`;
}

/** The header button's label: how many elements of the session's own list are open. */
export function todoButtonLabel(state: TodoSyncState | undefined): string {
  const open = state?.snapshot?.counts.open ?? 0;
  return open > 0 ? `TODO (${open})` : 'TODO';
}

/** Whether an element's children are folded: the user's choice, else folded when it is closed and not on the way to the focus. */
function isFolded(node: TodoNode, ui: TodoPanelUi, focusPath: ReadonlySet<string>): boolean {
  return ui.folds[node.element.id] ?? (node.closed && !focusPath.has(node.element.id));
}

export function todoPanelHtml(state: TodoSyncState | undefined, ui: TodoPanelUi): string {
  const now = ui.now ?? new Date();
  const head = (counts: string) =>
    `<div class="todo-head"><span class="todo-head-title">TODO</span><span class="todo-counts">${escapeHtml(counts)}</span>` +
    `<button class="group-tool" data-todo-act="refresh" title="Load the list again">⟳</button>` +
    `<button class="group-tool" data-todo-act="hide" title="Hide the TODO panel">✕</button></div>`;

  if (!state) return head('') + `<div class="todo-empty">Loading the TODO list…</div>`;

  const shown = shownTodoList(state);
  const selected = state.selected;
  const counts = shown
    ? `${shown.counts.open} open of ${shown.counts.total}${shown.counts.blocked > 0 ? ` · ${shown.counts.blocked} blocked` : ''}`
    : '';
  let html = head(counts);

  const legacy = legacyTodoTasks(state);
  if (legacy && !ui.legacyDismissed?.has(legacy.path)) html += legacyHtml(legacy);

  if (state.scopes.length > 1) {
    html += `<div class="todo-scopes" role="group" aria-label="Which TODO list to show">`;
    for (const entry of state.scopes) {
      const on = entry.scope === selected;
      html +=
        `<button class="todo-scope${on ? ' on' : ''}" data-todo-scope="${entry.scope}" aria-pressed="${on}" ` +
        `title="${escapeHtml(`Show ${scopePhrase(entry)}: ${scopeCounts(entry)}`)}">${SCOPE_LABEL[entry.scope]}` +
        `${entry.open > 0 ? ` <span class="todo-scope-count">${entry.open}</span>` : ''}</button>`;
    }
    html += `</div>`;
    const shownEntry = state.scopes.find((entry) => entry.scope === selected) ?? { scope: selected };
    html += `<div class="todo-shown">Showing ${escapeHtml(scopePhrase(shownEntry))}${selected !== 'session' ? ', shared by every session filed there' : ''}</div>`;
  }

  if (state.error) html += `<div class="todo-problem" role="status">Not refreshed: ${escapeHtml(state.error)}</div>`;

  const sessionEmpty = selected === 'session' && (!state.snapshot || state.snapshot.elements.length === 0);
  if (state.unavailable) return html + `<div class="todo-empty">This server has no TODO list.</div>`;
  if (sessionEmpty) {
    const why = state.loading ? 'Loading the TODO list…' : state.error ? 'The TODO list could not be loaded.' : 'Nothing on the TODO list yet.';
    return html + `<div class="todo-empty">${why}</div>`;
  }
  if (!shown) return html + `<div class="todo-empty">${state.error ? 'This list could not be loaded.' : 'Loading…'}</div>`;

  const nodes = buildTodoTree(shown);
  if (nodes.length === 0) {
    const entry = state.scopes.find((s) => s.scope === selected) ?? { scope: selected };
    return html + `<div class="todo-empty">Nothing on ${escapeHtml(scopePhrase(entry))} yet.</div>`;
  }
  const focus = selected === 'session' ? shown.focus : undefined;
  const focusPath = new Set(pathTo(nodes, focus));
  return html + `<ul class="todo-tree">${nodes.map((node) => rowHtml(node, ui, focus, focusPath, now)).join('')}</ul>`;
}

function rowHtml(node: TodoNode, ui: TodoPanelUi, focus: string | undefined, focusPath: ReadonlySet<string>, now: Date): string {
  const { element, flags } = node;
  const id = escapeHtml(element.id);
  const hasChildren = node.children.length > 0;
  const folded = hasChildren && isFolded(node, ui, focusPath);
  const caret = hasChildren
    ? `<button class="todo-caret" data-todo-fold="${id}" aria-expanded="${!folded}" aria-label="${folded ? 'Unfold' : 'Fold'} ${escapeHtml(element.title)}">${folded ? '▸' : '▾'}</button>`
    : `<span class="todo-caret" aria-hidden="true"></span>`;
  const foldedCount = folded
    ? `<span class="todo-folded" title="${node.descendants} ${node.descendants === 1 ? 'element' : 'elements'} folded under this one">${node.descendants} folded</span>`
    : '';

  const detail: string[] = [];
  if (element.id === focus) detail.push(`<div class="todo-focus-note">This session's assignment</div>`);
  if (element.status === 'in_progress' && element.owner) detail.push(`<div class="todo-meta">Worked on by ${escapeHtml(element.owner.label)}</div>`);
  if (flags.blocked) detail.push(`<div class="todo-blocked"><strong>Blocked by:</strong> ${escapeHtml(node.blockedBy.join('; '))}</div>`);
  if (flags.onHold) detail.push(`<div class="todo-flag">On hold: a parent is postponed</div>`);
  if (flags.stale) detail.push(`<div class="todo-flag">Stale: in progress, untouched for two hours, and nobody is running it</div>`);
  if (flags.allChildrenClosed) detail.push(`<div class="todo-flag">Every part is closed; no outcome recorded yet</div>`);
  if (element.outcome) detail.push(`<div class="todo-outcome"><strong>Outcome:</strong> ${escapeHtml(element.outcome)}</div>`);

  const fold = notesFoldLabel(element.notes, !!element.details || !!element.doneWhen);
  if (fold) {
    const open = ui.notesOpen.has(element.id);
    detail.push(
      `<button class="todo-notes-toggle" data-todo-notes="${id}" aria-expanded="${open}" aria-label="${escapeHtml(`${fold} — ${element.title}`)}">` +
        `<span class="todo-notes-caret" aria-hidden="true">${open ? '▾' : '▸'}</span>${escapeHtml(fold)}</button>`,
    );
    if (open) {
      if (element.details) detail.push(`<div class="todo-meta todo-text">${escapeHtml(element.details)}</div>`);
      if (element.doneWhen) detail.push(`<div class="todo-meta todo-text"><strong>Done when:</strong> ${escapeHtml(element.doneWhen)}</div>`);
      if (element.notes.length > 0) detail.push(`<ul class="todo-notes">${element.notes.map((note) => noteHtml(note, now)).join('')}</ul>`);
    }
  }

  const children = hasChildren && !folded
    ? `<ul class="todo-children">${node.children.map((child) => rowHtml(child, ui, focus, focusPath, now)).join('')}</ul>`
    : '';
  return (
    `<li class="todo-item" data-status="${element.status}">` +
    `<div class="todo-row${node.closed ? ' closed' : ''}${element.id === focus ? ' focus' : ''}">` +
    `${caret}<span class="todo-status status-${element.status}">${escapeHtml(statusLabel(element.status))}</span>` +
    `<span class="todo-title">${escapeHtml(element.title)}</span>${foldedCount}</div>` +
    (detail.length ? `<div class="todo-detail">${detail.join('')}</div>` : '') +
    children +
    `</li>`
  );
}

function noteHtml(note: TodoNote, now: Date): string {
  const when = shortTime(note.at, now);
  const head = `${note.by.label}${note.to ? ` → ${statusLabel(note.to)}` : ''}${when ? ` · ${when}` : ''}`;
  return (
    `<li class="todo-note${note.kind === 'system' ? ' system' : ''}">` +
    `<span class="todo-note-head">${escapeHtml(head)}</span>` +
    (note.text ? `<span class="todo-note-text">${escapeHtml(note.text)}</span>` : '') +
    `</li>`
  );
}

function legacyHtml(legacy: TodoLegacyTasks): string {
  const count = legacy.entries === undefined ? '' : ` (${legacy.entries} ${legacy.entries === 1 ? 'entry' : 'entries'})`;
  return (
    `<div class="todo-legacy" role="note">The task list this project kept before the TODO${count} is archived, unchanged, at ` +
    `<code>${escapeHtml(legacy.path)}</code>. Nothing was imported from it. ` +
    `<button class="link-button" data-todo-act="dismiss-legacy" data-path="${escapeHtml(legacy.path)}" title="Do not show this note again for this file">Dismiss</button></div>`
  );
}
