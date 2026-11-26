/** Builders for the TODO snapshots the server sends, for the panel and sync tests. */
import type { TodoElement, TodoNote, TodoScopeEntry, TodoSnapshot } from '../../src/index.js';

const AGENT = { kind: 'agent' as const, id: 'chat', label: 'Chat' };

/** A full-length element id, as the server makes them: `td_` plus a UUID. */
export function todoId(n: number): string {
  return `td_${String(n).padStart(8, '0')}-1111-4222-8333-444444444444`;
}

export function note(n: number, text: string, overrides: Partial<TodoNote> = {}): TodoNote {
  return { id: `note-${n}`, seq: n, at: '2026-11-15T10:00:00.000Z', by: AGENT, kind: 'note', text, ...overrides };
}

export function element(n: number, title: string, overrides: Partial<TodoElement> = {}): TodoElement {
  return {
    id: todoId(n), title, status: 'planned', parent: null, position: n, requires: [], notes: [],
    committed: false, origin: 'agent', createdBy: AGENT,
    createdAt: '2026-11-15T09:00:00.000Z', updatedAt: '2026-11-15T09:00:00.000Z', statusSince: '2026-11-15T09:00:00.000Z',
    ...overrides,
  };
}

const CLOSED = ['rejected', 'cancelled', 'finished'];

export function snapshot(
  elements: TodoElement[],
  overrides: Partial<Pick<TodoSnapshot, 'rev' | 'derived' | 'focus' | 'list' | 'scopes' | 'legacyTasks'>> = {},
): TodoSnapshot {
  const derived = overrides.derived ?? {};
  const list = overrides.list ?? 'session:s1';
  return {
    list,
    scope: list.startsWith('task:') ? 'task' : list.startsWith('project:') ? 'project' : 'session',
    ownerId: list.slice(list.indexOf(':') + 1),
    rev: overrides.rev ?? 1,
    counts: {
      total: elements.length,
      open: elements.filter((e) => !CLOSED.includes(e.status)).length,
      finished: elements.filter((e) => e.status === 'finished').length,
      blocked: Object.values(derived).filter((flags) => flags.blocked).length,
    },
    elements,
    derived,
    ...(overrides.focus ? { focus: overrides.focus } : {}),
    ...(overrides.scopes ? { scopes: overrides.scopes } : {}),
    ...(overrides.legacyTasks ? { legacyTasks: overrides.legacyTasks } : {}),
  };
}

/** The addresses the server names in these tests. A test never builds one of its own. */
export const TASK_LIST = 'task:panel-work:scope-selector';
export const PROJECT_LIST = 'project:panel-work';

/**
 * The lists a session can look at, as the server names them: its own, its
 * task's, its project's, each with the revision and counts of the snapshot
 * given for it (an unwritten list when none is given).
 */
export function scopeEntries(lists: { session: TodoSnapshot; task?: TodoSnapshot; project?: TodoSnapshot }): TodoScopeEntry[] {
  const entry = (scope: TodoScopeEntry['scope'], list: string, name: string | undefined, s?: TodoSnapshot): TodoScopeEntry => ({
    scope, list, ...(name ? { name } : {}), rev: s?.rev ?? 0, open: s?.counts.open ?? 0, total: s?.counts.total ?? 0,
  });
  return [
    entry('session', lists.session.list, undefined, lists.session),
    entry('task', TASK_LIST, 'Scope selector', lists.task),
    entry('project', PROJECT_LIST, 'Panel work', lists.project),
  ];
}
