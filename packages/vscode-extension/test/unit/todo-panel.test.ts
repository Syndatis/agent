// @vitest-environment jsdom
/**
 * The TODO pane's markup: notes (with details and done-when) are folded under
 * one toggle per element and closed until opened; a closed element's
 * children are folded; blockers and outcomes are shown by title and text.
 */
import type { TodoSyncState } from '@syndatis-agent/session-view';
import { describe, expect, it } from 'vitest';

import { todoButtonLabel, todoPanelHtml, type TodoPanelUi } from '../../src/webview/session/todo-panel';

import { element, note, snapshot } from './todo-fixtures';

function render(state: TodoSyncState | undefined, ui: Partial<TodoPanelUi> = {}): HTMLElement {
  const root = document.createElement('div');
  root.innerHTML = todoPanelHtml(state, { notesOpen: new Set(), folds: {}, now: new Date('2026-11-16T18:00:00Z'), ...ui });
  return root;
}

function state(snap = snapshot([]), overrides: Partial<TodoSyncState> = {}): TodoSyncState {
  return { snapshot: snap, scopes: [], selected: 'session', loading: false, unavailable: false, ...overrides };
}

const noted = snapshot([
  element('a', { title: 'Port the parser', details: 'Use the new grammar', doneWhen: 'tests pass', notes: [note('n1', 'Started on it'), note('n2', 'Half done')] }),
]);

describe('todoPanelHtml', () => {
  it('folds an element’s notes, details and done-when behind one closed toggle by default', () => {
    const root = render(state(noted));
    const toggles = root.querySelectorAll('[data-todo-notes]');
    expect(toggles).toHaveLength(1);
    expect(toggles[0].getAttribute('aria-expanded')).toBe('false');
    expect(toggles[0].textContent).toContain('Details and 2 notes');
    expect(root.querySelector('.todo-notes')).toBeNull();
    expect(root.textContent).not.toContain('Started on it');
    expect(root.textContent).not.toContain('Use the new grammar');
    expect(root.textContent).not.toContain('tests pass');
  });

  it('opens the notes of the elements the user opened, and only those', () => {
    const snap = snapshot([...noted.elements, element('b', { notes: [note('n3', 'Other note')] })]);
    const root = render(state(snap), { notesOpen: new Set(['a']) });
    const toggles = [...root.querySelectorAll('[data-todo-notes]')];
    expect(toggles.map((t) => t.getAttribute('aria-expanded'))).toEqual(['true', 'false']);
    expect(root.textContent).toContain('Started on it');
    expect(root.textContent).toContain('Use the new grammar');
    expect(root.textContent).toContain('Done when: tests pass');
    expect(root.textContent).not.toContain('Other note');
  });

  it('draws no toggle for an element with nothing to fold', () => {
    const root = render(state(snapshot([element('a')])));
    expect(root.querySelector('[data-todo-notes]')).toBeNull();
  });

  it('folds a closed element’s children unless the user unfolded it', () => {
    const snap = snapshot([element('a', { status: 'finished' }), element('a1', { parent: 'a' })]);
    expect(render(state(snap)).querySelector('.todo-children')).toBeNull();
    expect(render(state(snap)).querySelector('.todo-folded')?.textContent).toBe('1 folded');
    expect(render(state(snap), { folds: { a: false } }).querySelector('.todo-children')).not.toBeNull();
  });

  it('shows blockers by title, the outcome, and never an id', () => {
    const snap = snapshot([element('t1', { title: 'Design' }), element('t2', { outcome: 'Shipped in 1.2' })], {
      derived: { t2: { blocked: true, blockers: ['t1'] } },
    });
    const root = render(state(snap));
    expect(root.querySelector('.todo-blocked')?.textContent).toBe('Blocked by: Design');
    expect(root.querySelector('.todo-outcome')?.textContent).toBe('Outcome: Shipped in 1.2');
    expect(root.textContent).not.toContain('t1');
  });

  it('offers the task and project lists when the server names them', () => {
    const root = render(
      state(noted, {
        scopes: [
          { scope: 'session', list: 'session:s1', rev: 1, open: 1, total: 1 },
          { scope: 'task', list: 'task:p:t', name: 'Parser', rev: 3, open: 2, total: 4 },
        ],
      }),
    );
    const buttons = [...root.querySelectorAll('[data-todo-scope]')];
    expect(buttons.map((b) => b.getAttribute('data-todo-scope'))).toEqual(['session', 'task']);
    expect(buttons[0].getAttribute('aria-pressed')).toBe('true');
    expect(root.querySelector('.todo-shown')?.textContent).toBe("Showing this session's list");
  });

  it('says why the list is empty: loading, unavailable, or nothing yet', () => {
    expect(render(undefined).textContent).toContain('Loading the TODO list');
    expect(render(state(undefined, { unavailable: true })).textContent).toContain('This server has no TODO list.');
    expect(render(state()).textContent).toContain('Nothing on the TODO list yet.');
  });

  it('notes an archived task list until it is dismissed', () => {
    const snap = snapshot([], { legacyTasks: { path: '/w/.synagent/tasks.json', entries: 3 } });
    expect(render(state(snap)).querySelector('.todo-legacy')?.textContent).toContain('(3 entries)');
    expect(render(state(snap), { legacyDismissed: new Set(['/w/.synagent/tasks.json']) }).querySelector('.todo-legacy')).toBeNull();
  });
});

describe('todoButtonLabel', () => {
  it('counts the open elements of the session’s own list', () => {
    expect(todoButtonLabel(undefined)).toBe('TODO');
    expect(todoButtonLabel(state(noted))).toBe('TODO (1)');
  });
});
