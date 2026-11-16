/**
 * A TODO snapshot as text: the elements as an indented tree, each with its
 * status, owner, blockers (by title), flags and outcome. The same reading of
 * the snapshot as the desktop panel (`packages/desktop/src/lib/todo-tree.ts`,
 * `components/TodoPanel.tsx`):
 *
 *  - elements are named by title, never by id;
 *  - a blocker is named by its title in the same snapshot, or as "an element
 *    outside this list";
 *  - a closed element's children are folded, unless it is on the way to the
 *    session's assignment (`focus`);
 *  - notes, details and done-when stay folded: each element says how many
 *    notes it has, and they are printed only when asked for (`notes`).
 */
import chalk from 'chalk';

import type {
  TodoElement,
  TodoFlags,
  TodoNote,
  TodoScopeEntry,
  TodoScopeKind,
  TodoSnapshot,
  TodoStatus,
} from './wire-types.js';

export interface TodoNode {
  element: TodoElement;
  flags: TodoFlags;
  children: TodoNode[];
  /** How many elements sit below this one, at any depth. */
  descendants: number;
  /** The titles of the open prerequisites this element waits for. */
  blockedBy: string[];
  /** Rejected, cancelled or finished. */
  closed: boolean;
}

const CLOSED: ReadonlySet<TodoStatus> = new Set<TodoStatus>(['rejected', 'cancelled', 'finished']);

export function isClosedStatus(status: TodoStatus): boolean {
  return CLOSED.has(status);
}

/** `in_progress` → `in progress`. */
export function statusLabel(status: TodoStatus): string {
  return status.replace(/_/g, ' ');
}

function order(a: TodoElement, b: TodoElement): number {
  return a.position - b.position || a.createdAt.localeCompare(b.createdAt) || a.id.localeCompare(b.id);
}

/** The tree of one snapshot; an element whose parent is not in it is a root. */
export function buildTodoTree(snapshot: TodoSnapshot): TodoNode[] {
  const titles = new Map(snapshot.elements.map((element) => [element.id, element.title]));
  const byParent = new Map<string | null, TodoElement[]>();
  for (const element of snapshot.elements) {
    const parent =
      element.parent !== null && titles.has(element.parent) && element.parent !== element.id ? element.parent : null;
    const siblings = byParent.get(parent);
    if (siblings) siblings.push(element);
    else byParent.set(parent, [element]);
  }
  const seen = new Set<string>();
  const build = (element: TodoElement): TodoNode => {
    seen.add(element.id);
    const children = (byParent.get(element.id) ?? [])
      .filter((child) => !seen.has(child.id))
      .sort(order)
      .map(build);
    const flags = snapshot.derived?.[element.id] ?? {};
    const blockedBy = [...new Set((flags.blockers ?? []).map((id) => titles.get(id) ?? 'an element outside this list'))];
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

/** The ids on the way down to `target`, itself excluded. */
export function pathTo(nodes: TodoNode[], target: string | null | undefined): string[] {
  if (!target) return [];
  const walk = (list: TodoNode[], trail: string[]): string[] | undefined => {
    for (const node of list) {
      if (node.element.id === target) return trail;
      const found = walk(node.children, [...trail, node.element.id]);
      if (found) return found;
    }
    return undefined;
  };
  return walk(nodes, []) ?? [];
}

/** `14:05` for today, `14 Nov, 14:05` otherwise; empty for a time that does not parse. */
export function shortTime(iso: string, now: Date = new Date()): string {
  const at = new Date(iso);
  if (Number.isNaN(at.getTime())) return '';
  const time = at.toLocaleTimeString('en-GB', { hour: '2-digit', minute: '2-digit' });
  if (at.toDateString() === now.toDateString()) return time;
  return `${at.toLocaleDateString('en-GB', { day: 'numeric', month: 'short' })}, ${time}`;
}

/**
 * What is folded under an element: "2 notes, latest 14:05", "details and
 * 1 note, …", "details", or null when there is nothing to unfold.
 */
export function foldedNotesLabel(element: TodoElement, now?: Date): string | null {
  const notes = element.notes ?? [];
  const hasDetails = !!element.details || !!element.doneWhen;
  if (notes.length === 0) return hasDetails ? 'details' : null;
  const count = `${notes.length} ${notes.length === 1 ? 'note' : 'notes'}`;
  const latest = shortTime(notes[notes.length - 1].at, now);
  return `${hasDetails ? `details and ${count}` : count}${latest ? `, latest ${latest}` : ''}`;
}

/** "this session's list", "the list of the task Default". */
export function scopePhrase(entry: Pick<TodoScopeEntry, 'scope' | 'name'>): string {
  if (entry.scope === 'session') return "this session's list";
  return entry.name ? `the list of the ${entry.scope} ${entry.name}` : `the ${entry.scope}'s list`;
}

export interface TodoTextOptions {
  /** Print every element's details, done-when and notes. */
  notes?: boolean;
  /** Unfold closed elements' children too. */
  all?: boolean;
  /** Which of the session's lists this snapshot is. */
  selected?: TodoScopeKind;
  /** The lists the session can look at, to point at the others. */
  scopes?: TodoScopeEntry[];
  /** How to ask for another list, e.g. `(s) => '/todo ' + s`. */
  howToShow?: (scope: TodoScopeKind) => string;
  now?: Date;
}

const STATUS_GLYPH: Record<TodoStatus, string> = {
  new: '○',
  scoped: '○',
  planned: '○',
  in_progress: '◐',
  postponed: '‖',
  rejected: '✗',
  cancelled: '✗',
  finished: '✓',
};

function paintStatus(status: TodoStatus, text: string): string {
  switch (status) {
    case 'in_progress': return chalk.yellow(text);
    case 'finished': return chalk.green(text);
    case 'rejected':
    case 'cancelled':
    case 'postponed': return chalk.dim(text);
    default: return chalk.cyan(text);
  }
}

function noteLine(note: TodoNote, now?: Date): string {
  const when = shortTime(note.at, now);
  const who = note.by?.label ?? note.by?.id ?? 'someone';
  const change = note.from && note.to ? `${statusLabel(note.from)} → ${statusLabel(note.to)}` : '';
  const text = [change, note.text].filter(Boolean).join(': ');
  return `${when ? `${when} ` : ''}${who}${note.kind === 'system' ? ' (system)' : ''}: ${text || '(no text)'}`;
}

/** The whole list as lines of text, header first. */
export function formatTodo(snapshot: TodoSnapshot, options: TodoTextOptions = {}): string {
  const selected = options.selected ?? snapshot.scope ?? 'session';
  const scopes = options.scopes ?? snapshot.scopes ?? [];
  const shownEntry = scopes.find((entry) => entry.scope === selected) ?? { scope: selected, name: undefined };
  const out: string[] = [];

  const counts = snapshot.counts;
  const tally = `${counts.open} open of ${counts.total}${counts.blocked > 0 ? ` · ${counts.blocked} blocked` : ''}`;
  out.push(`${chalk.bold('TODO')} · ${scopePhrase(shownEntry)} · ${tally}`);
  if (selected !== 'session') out.push(chalk.dim('  Shared by every session filed there.'));

  if (snapshot.legacyTasks) {
    const n = snapshot.legacyTasks.entries;
    out.push(
      chalk.dim(
        `  The task list kept before the TODO${n === undefined ? '' : ` (${n} ${n === 1 ? 'entry' : 'entries'})`} ` +
          `is archived, unchanged, at ${snapshot.legacyTasks.path}. Nothing was imported from it.`,
      ),
    );
  }

  const nodes = buildTodoTree(snapshot);
  const focus = selected === 'session' ? snapshot.focus ?? undefined : undefined;
  const onTheWay = new Set(pathTo(nodes, focus));
  if (nodes.length === 0) out.push(chalk.dim(`  Nothing on ${scopePhrase(shownEntry)} yet.`));

  const walk = (node: TodoNode, depth: number) => {
    const { element, flags } = node;
    const pad = '  '.repeat(depth + 1);
    const detailPad = `${pad}    `;
    const folded = node.children.length > 0 && !options.all && node.closed && !onTheWay.has(element.id);
    const glyph = paintStatus(element.status, STATUS_GLYPH[element.status] ?? '•');
    const status = paintStatus(element.status, statusLabel(element.status));
    const title = node.closed ? chalk.dim(element.title) : chalk.bold(element.title);
    const fold = foldedNotesLabel(element, options.now);
    const tags = [
      folded ? `${node.descendants} folded` : '',
      fold && !options.notes ? fold : '',
    ].filter(Boolean);
    out.push(`${pad}${glyph} ${status}  ${title}${tags.length ? chalk.dim(`  (${tags.join('; ')})`) : ''}`);

    if (element.id === focus) out.push(`${detailPad}${chalk.magenta("this session's assignment")}`);
    if (element.status === 'in_progress' && element.owner) out.push(`${detailPad}${chalk.dim(`worked on by ${element.owner.label}`)}`);
    if (flags.blocked) out.push(`${detailPad}${chalk.red(`blocked by: ${node.blockedBy.join('; ') || 'an element outside this list'}`)}`);
    if (flags.onHold) out.push(`${detailPad}${chalk.dim('on hold: a parent is postponed')}`);
    if (flags.stale) out.push(`${detailPad}${chalk.yellow('stale: in progress, untouched for two hours, and nobody is running it')}`);
    if (flags.allChildrenClosed) out.push(`${detailPad}${chalk.dim('every part is closed; no outcome recorded yet')}`);
    if (element.outcome) out.push(`${detailPad}${chalk.green('outcome:')} ${element.outcome}`);
    if (options.notes) {
      if (element.details) out.push(`${detailPad}${chalk.dim('details:')} ${element.details}`);
      if (element.doneWhen) out.push(`${detailPad}${chalk.dim('done when:')} ${element.doneWhen}`);
      for (const note of element.notes ?? []) out.push(`${detailPad}${chalk.dim('·')} ${noteLine(note, options.now)}`);
    }
    if (!folded) for (const child of node.children) walk(child, depth + 1);
  };
  for (const node of nodes) walk(node, 0);

  const others = scopes.filter((entry) => entry.scope !== selected);
  if (others.length > 0) {
    const listed = others
      .map((entry) => {
        const where = entry.total === 0 ? 'nothing on it' : `${entry.open} open of ${entry.total}`;
        const how = options.howToShow ? `: ${options.howToShow(entry.scope)}` : '';
        return `${scopePhrase(entry)} (${where})${how}`;
      })
      .join('; ');
    out.push(chalk.dim(`Also: ${listed}`));
  }
  return `${out.join('\n')}\n`;
}

/** One line for a status display: "3 open of 4 · 1 blocked", or "empty". */
export function todoCountsLine(snapshot: Pick<TodoSnapshot, 'counts'>): string {
  const { open, total, blocked } = snapshot.counts;
  if (total === 0) return 'empty';
  return `${open} open of ${total}${blocked > 0 ? ` · ${blocked} blocked` : ''}`;
}

/**
 * Read the snapshot of the list chosen among a session's lists: its own, or
 * its task's or project's by the address the session's snapshot names. The
 * client never builds an address.
 */
export async function loadTodoScope(
  client: { getTodoSnapshot(sessionId: string): Promise<TodoSnapshot>; getTodoList(list: string): Promise<TodoSnapshot> },
  sessionId: string,
  scope: TodoScopeKind,
): Promise<{ snapshot: TodoSnapshot; scopes: TodoScopeEntry[] }> {
  const own = await client.getTodoSnapshot(sessionId);
  const scopes = own.scopes ?? [{ scope: 'session', list: own.list, rev: own.rev, open: own.counts.open, total: own.counts.total }];
  if (scope === 'session') return { snapshot: own, scopes };
  const entry = scopes.find((candidate) => candidate.scope === scope);
  if (!entry) throw new Error(`This session has no ${scope} list.`);
  return { snapshot: await client.getTodoList(entry.list), scopes };
}

/** `session`, `task`, `project` (or their first letters), else undefined. */
export function parseTodoScope(word: string | undefined): TodoScopeKind | undefined {
  const value = word?.trim().toLowerCase();
  if (!value) return undefined;
  if (value === 's' || value === 'session') return 'session';
  if (value === 't' || value === 'task') return 'task';
  if (value === 'p' || value === 'project') return 'project';
  return undefined;
}
