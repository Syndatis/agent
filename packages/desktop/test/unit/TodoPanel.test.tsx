/**
 * @vitest-environment jsdom
 *
 * The TODO panel's states: a rail while the list is empty, the tree once it
 * holds an element, nothing while hidden. And what a tree shows: statuses,
 * notes, blockers by title, closed subtrees folded into a count.
 */
import { notesFoldLabel } from '@syndatis-agent/session-view';
import type { TodoSyncState } from '@syndatis-agent/session-view';
import { act, cleanup, fireEvent, render, renderHook, screen, within } from '@testing-library/react';
import React from 'react';
import { afterEach, describe, expect, it, vi } from 'vitest';

import TodoPanel from '../../src/components/TodoPanel';
import { TODO_LEGACY_HINT_STORAGE_KEY, useTodoLegacyHint } from '../../src/hooks/useTodoLegacyHint';
import { TODO_PANEL_STORAGE_KEY, useTodoPanel } from '../../src/hooks/useTodoPanel';
import type { TodoSnapshot } from '../../src/lib/api';

import { element, note, PROJECT_LIST, scopeEntries, snapshot, TASK_LIST, todoId } from './todoFixtures';

afterEach(() => {
  cleanup();
  localStorage.clear();
});

/** A state with nothing but the session's own list, as a server that names no wider scopes leaves it. */
const base: Pick<TodoSyncState, 'scopes' | 'selected'> = { scopes: [], selected: 'session' };
const ready = (s: TodoSnapshot): TodoSyncState => ({ ...base, snapshot: s, loading: false, unavailable: false });
const empty: TodoSyncState = { ...base, snapshot: snapshot([], { rev: 0 }), loading: false, unavailable: false };

/** The panel under the real preference hook, as the session view mounts it. */
const Mounted: React.FC<{ state: TodoSyncState }> = ({ state }) => {
  const [preference, setPreference] = useTodoPanel();
  return (
    <>
      <button onClick={() => setPreference(preference === 'hidden' ? 'open' : 'hidden')}>toggle</button>
      <TodoPanel state={state} preference={preference} onPreferenceChange={setPreference} />
    </>
  );
};

describe('TodoPanel: open, rail, hidden', () => {
  it('is open by default: a rail while the list is empty, the panel when the first element appears', () => {
    const view = render(<Mounted state={empty} />);
    expect(screen.getByTestId('todo-rail')).toBeTruthy();
    expect(screen.queryByTestId('todo-panel')).toBeNull();
    // Nothing was stored: open is the default, not a saved choice.
    expect(localStorage.getItem(TODO_PANEL_STORAGE_KEY)).toBeNull();

    view.rerender(<Mounted state={ready(snapshot([element(1, 'Rewrite the parser')]))} />);
    expect(screen.queryByTestId('todo-rail')).toBeNull();
    const panel = screen.getByTestId('todo-panel');
    expect(within(panel).getByText('Rewrite the parser')).toBeTruthy();
    expect(screen.getByTestId('todo-counts').textContent).toBe('1 open of 1');
  });

  it('shows the rail, not an empty panel, while loading, when the load failed and on a server without TODO', () => {
    const view = render(<Mounted state={{ ...base, loading: true, unavailable: false }} />);
    expect(screen.getByTestId('todo-rail').getAttribute('title')).toBe('Loading the TODO list…');
    view.rerender(<Mounted state={{ ...base, loading: false, unavailable: true }} />);
    expect(screen.getByTestId('todo-rail').getAttribute('title')).toBe('This server has no TODO list.');
    view.rerender(<Mounted state={{ ...base, loading: false, unavailable: false, error: 'Failed to reach server' }} />);
    expect(screen.getByTestId('todo-rail').getAttribute('title')).toContain('Failed to reach server');
  });

  it('stays hidden when an element arrives after the user hid it', () => {
    const view = render(<Mounted state={empty} />);
    fireEvent.click(screen.getByRole('button', { name: 'Hide the TODO panel' }));
    expect(localStorage.getItem(TODO_PANEL_STORAGE_KEY)).toBe('hidden');
    expect(screen.queryByTestId('todo-rail')).toBeNull();

    // A delegate adds the first element while the panel is hidden.
    view.rerender(<Mounted state={ready(snapshot([element(1, 'Rewrite the parser')]))} />);
    expect(screen.queryByTestId('todo-panel')).toBeNull();
    expect(screen.queryByTestId('todo-rail')).toBeNull();
    expect(screen.queryByText('Rewrite the parser')).toBeNull();

    fireEvent.click(screen.getByRole('button', { name: 'toggle' }));
    expect(localStorage.getItem(TODO_PANEL_STORAGE_KEY)).toBe('open');
    expect(screen.getByTestId('todo-panel')).toBeTruthy();
  });

  it('can be hidden from the open panel, and a later emptied list does not bring it back', () => {
    const view = render(<Mounted state={ready(snapshot([element(1, 'Rewrite the parser')]))} />);
    fireEvent.click(screen.getByRole('button', { name: 'Hide the TODO panel' }));
    expect(screen.queryByTestId('todo-panel')).toBeNull();
    view.rerender(<Mounted state={empty} />);
    expect(screen.queryByTestId('todo-rail')).toBeNull();
  });
});

describe('useTodoPanel', () => {
  it('reads a stored hide on mount and treats anything else as open', () => {
    localStorage.setItem(TODO_PANEL_STORAGE_KEY, 'hidden');
    expect(renderHook(() => useTodoPanel()).result.current[0]).toBe('hidden');
    localStorage.setItem(TODO_PANEL_STORAGE_KEY, 'automatic');
    expect(renderHook(() => useTodoPanel()).result.current[0]).toBe('open');
  });

  it('follows a change made in another window, and ignores other keys', () => {
    const { result } = renderHook(() => useTodoPanel());
    expect(result.current[0]).toBe('open');
    // Another window wrote the key: this one hears the storage event.
    act(() => {
      localStorage.setItem(TODO_PANEL_STORAGE_KEY, 'hidden');
      window.dispatchEvent(new StorageEvent('storage', { key: TODO_PANEL_STORAGE_KEY, newValue: 'hidden' }));
    });
    expect(result.current[0]).toBe('hidden');
    act(() => {
      localStorage.setItem(TODO_PANEL_STORAGE_KEY, 'open');
      window.dispatchEvent(new StorageEvent('storage', { key: 'syndatis.showReasoning', newValue: 'false' }));
    });
    expect(result.current[0]).toBe('hidden');
    act(() => {
      window.dispatchEvent(new StorageEvent('storage', { key: TODO_PANEL_STORAGE_KEY, newValue: 'open' }));
    });
    expect(result.current[0]).toBe('open');
  });

  it('writes one key and nothing else', () => {
    const { result } = renderHook(() => useTodoPanel());
    act(() => result.current[1]('hidden'));
    act(() => result.current[1]('open'));
    expect(Object.keys(localStorage)).toEqual([TODO_PANEL_STORAGE_KEY]);
    expect(localStorage.getItem(TODO_PANEL_STORAGE_KEY)).toBe('open');
  });
});

describe('TodoPanel: the tree', () => {
  const open = (state: TodoSyncState) =>
    render(<TodoPanel state={state} preference="open" onPreferenceChange={vi.fn()} />);

  it('shows each element with its status, nested under its parent in the server’s order', () => {
    const parent = element(1, 'Ship the importer', { status: 'in_progress', owner: { kind: 'agent', id: 'coder', label: 'Coder' } });
    open(ready(snapshot([
      element(3, 'Write the release note', { parent: parent.id, position: 2, status: 'new' }),
      parent,
      element(2, 'Rewrite the parser', { parent: parent.id, position: 1, status: 'scoped' }),
      element(4, 'Update the changelog', { status: 'postponed' }),
    ])));
    const rows = screen.getAllByTestId('todo-element');
    expect(rows.map((row) => row.querySelector('[data-testid="todo-status"]')!.textContent))
      .toEqual(['in progress', 'scoped', 'new', 'postponed']);
    // The children sit inside their parent's item.
    expect(within(rows[0]).getByText('Rewrite the parser')).toBeTruthy();
    expect(within(rows[0]).getByText('Write the release note')).toBeTruthy();
    expect(within(rows[0]).queryByText('Update the changelog')).toBeNull();
    expect(within(rows[0]).getByText('Worked on by Coder')).toBeTruthy();
  });

  it('folds every note, the details and done-when under one toggle per element, closed until opened', () => {
    open(ready(snapshot([
      element(1, 'Rewrite the parser', {
        status: 'in_progress', details: 'Recursive descent, no generator.', doneWhen: 'The fixture corpus parses.',
        notes: [
          note(1, 'Started with the tokenizer.', { kind: 'status', from: 'planned', to: 'in_progress' }),
          note(2, 'Tokenizer done; 3 of 40 fixtures fail.', { by: { kind: 'agent', id: 'coder', label: 'Coder' } }),
          note(3, 'Returned to planned: the delegate ended.', { kind: 'system', by: { kind: 'system', id: 'delegation', label: 'Delegation' } }),
        ],
      }),
      element(2, 'Collect the fixture corpus', { notes: [note(4, 'Forty files so far.')] }),
      element(3, 'Cover the parser with tests'),
    ])));
    const shown = () => screen.queryAllByTestId('todo-note').map((n) => n.textContent);
    // Closed on load: no note, no details, no done-when.
    expect(shown()).toHaveLength(0);
    expect(screen.queryByText(/Recursive descent/)).toBeNull();
    expect(screen.queryByText(/fixture corpus parses/)).toBeNull();
    // Each fold says what it holds; an element with nothing to fold has none.
    const toggles = screen.getAllByTestId('todo-notes-toggle');
    expect(toggles).toHaveLength(2);
    expect(toggles[0].textContent).toMatch(/^▸Details and 3 notes/);
    expect(toggles[0].getAttribute('aria-expanded')).toBe('false');
    expect(toggles[1].textContent).toMatch(/^▸1 note/);

    fireEvent.click(screen.getByRole('button', { name: /^Details and 3 notes.* — Rewrite the parser$/ }));
    expect(toggles[0].getAttribute('aria-expanded')).toBe('true');
    expect(shown()).toHaveLength(3);
    expect(shown()[0]).toContain('Chat → in progress');
    expect(shown()[0]).toContain('Started with the tokenizer.');
    expect(shown()[1]).toContain('Coder');
    expect(shown()[1]).toContain('Tokenizer done; 3 of 40 fixtures fail.');
    expect(shown()[2]).toContain('Delegation');
    expect(screen.getByText('Recursive descent, no generator.')).toBeTruthy();
    expect(screen.getByText('The fixture corpus parses.')).toBeTruthy();
    // Opening one element leaves the others folded.
    expect(screen.queryByText('Forty files so far.')).toBeNull();

    fireEvent.click(toggles[0]);
    expect(shown()).toHaveLength(0);
    expect(screen.queryByText(/Recursive descent/)).toBeNull();
  });

  it('names the fold by what it holds', () => {
    const at = (iso: string) => ({ ...note(1, 'x'), at: iso });
    expect(notesFoldLabel([], false)).toBeNull();
    expect(notesFoldLabel([], true)).toBe('Details');
    expect(notesFoldLabel([at('not a date')], false)).toBe('1 note');
    expect(notesFoldLabel([at('not a date'), at('not a date')], true)).toBe('Details and 2 notes');
    expect(notesFoldLabel([at(new Date().toISOString())], false)).toMatch(/^1 note, latest \S/);
  });

  it('fills its container as a sheet: no rail and no hide button, the empty list said in the panel', () => {
    render(<TodoPanel state={ready(snapshot([]))} variant="sheet" />);
    expect(screen.queryByTestId('todo-rail')).toBeNull();
    expect(screen.getByTestId('todo-panel')).toBeTruthy();
    expect(screen.queryByRole('button', { name: 'Hide the TODO panel' })).toBeNull();
    expect(screen.getByTestId('todo-empty').textContent).toBe('Nothing on the TODO list yet.');
  });

  it('marks a blocked element and names its blockers by title, with no id anywhere on screen', () => {
    const parser = element(1, 'Rewrite the parser', { status: 'in_progress' });
    const corpus = element(2, 'Collect the fixture corpus');
    const tests = element(3, 'Cover the parser with tests', {
      requires: [
        { id: 'pr-1', target: parser.id, by: { kind: 'agent', id: 'chat', label: 'Chat' } },
        { id: 'pr-2', target: corpus.id, by: { kind: 'agent', id: 'chat', label: 'Chat' } },
      ],
    });
    const { container } = open(ready(snapshot([parser, corpus, tests], {
      derived: { [tests.id]: { blocked: true, blockers: [parser.id, corpus.id] } },
    })));
    const marker = screen.getByTestId('todo-blocked');
    expect(marker.textContent).toBe('Blocked by: Rewrite the parser; Collect the fixture corpus');
    expect(marker.closest('[data-testid="todo-element"]')!.textContent).toContain('Cover the parser with tests');
    expect(screen.getAllByTestId('todo-blocked')).toHaveLength(1);
    expect(screen.getByTestId('todo-counts').textContent).toBe('3 open of 3 · 1 blocked');
    // No element id reaches the user: not as text, not in an attribute.
    expect(container.innerHTML).not.toMatch(/td_/);
  });

  it('never prints the id of a blocker it cannot find', () => {
    const tests = element(3, 'Cover the parser with tests');
    const { container } = open(ready(snapshot([tests], { derived: { [tests.id]: { blocked: true, blockers: [todoId(77)] } } })));
    expect(screen.getByTestId('todo-blocked').textContent).toBe('Blocked by: an element outside this list');
    expect(container.innerHTML).not.toMatch(/td_/);
  });

  it('folds a closed subtree into a count, and unfolds it on request', () => {
    const done = element(1, 'Rewrite the parser', { status: 'finished', outcome: 'Merged; the corpus parses.' });
    const live = element(5, 'Ship the importer', { status: 'in_progress' });
    open(ready(snapshot([
      done,
      element(2, 'Write the tokenizer', { parent: done.id, status: 'finished' }),
      element(3, 'Write the grammar', { parent: done.id, status: 'finished' }),
      element(4, 'Port the error messages', { parent: todoId(3), status: 'cancelled' }),
      live,
      element(6, 'Wire the importer into the CLI', { parent: live.id }),
    ])));
    // The closed parent shows its outcome and a count; its three descendants are folded away.
    expect(screen.getByTestId('todo-folded-count').textContent).toBe('3 folded');
    expect(screen.getByText('Merged; the corpus parses.')).toBeTruthy();
    expect(screen.queryByText('Write the tokenizer')).toBeNull();
    expect(screen.queryByText('Port the error messages')).toBeNull();
    // An open parent is not folded.
    expect(screen.getByText('Wire the importer into the CLI')).toBeTruthy();

    fireEvent.click(screen.getByRole('button', { name: 'Unfold Rewrite the parser' }));
    expect(screen.getByText('Write the tokenizer')).toBeTruthy();
    // The grammar is closed too, so its own child is folded one level down.
    expect(screen.getByTestId('todo-folded-count').textContent).toBe('1 folded');
    expect(screen.queryByText('Port the error messages')).toBeNull();

    fireEvent.click(screen.getByRole('button', { name: 'Fold Ship the importer' }));
    expect(screen.queryByText('Wire the importer into the CLI')).toBeNull();
    expect(screen.getAllByTestId('todo-folded-count').map((n) => n.textContent)).toEqual(['1 folded', '1 folded']);
  });

  it('shows stale as the newest snapshot has it, including one at the same revision', () => {
    const working = element(1, 'Rewrite the parser', { status: 'in_progress' });
    const view = open(ready(snapshot([working], { rev: 4 })));
    expect(screen.queryByTestId('todo-stale')).toBeNull();
    view.rerender(<TodoPanel state={ready(snapshot([working], { rev: 4, derived: { [working.id]: { stale: true } } }))} preference="open" onPreferenceChange={vi.fn()} />);
    expect(screen.getByTestId('todo-stale')).toBeTruthy();
    view.rerender(<TodoPanel state={ready(snapshot([working], { rev: 4 }))} preference="open" onPreferenceChange={vi.fn()} />);
    expect(screen.queryByTestId('todo-stale')).toBeNull();
  });

  it('marks a delegate’s assignment and unfolds the way to it, in its caller’s list', () => {
    const closedParent = element(1, 'Review the importer', { status: 'finished' });
    const mine = element(2, 'Check the error paths', { parent: closedParent.id, status: 'in_progress' });
    open(ready(snapshot([closedParent, mine], { focus: mine.id, list: 'session:caller' })));
    expect(screen.getByText('Check the error paths')).toBeTruthy();
    expect(screen.getByText("This session's assignment")).toBeTruthy();
  });

  it('keeps showing the list it has when a refresh fails, and says so', () => {
    open({ ...base, snapshot: snapshot([element(1, 'Rewrite the parser')]), loading: false, unavailable: false, error: 'Failed to reach server' });
    expect(screen.getByText('Rewrite the parser')).toBeTruthy();
    expect(screen.getByRole('status').textContent).toBe('Not refreshed: Failed to reach server');
  });
});

describe('TodoPanel: the session\'s, the task\'s and the project\'s list', () => {
  const own = snapshot([element(1, 'Rewrite the parser'), element(2, 'Cover the parser with tests')]);
  const task = snapshot([element(10, 'Ship the scope selector', { status: 'in_progress' })], { list: TASK_LIST, rev: 4 });
  const project = snapshot([element(20, 'Release the panel')], { list: PROJECT_LIST, rev: 9 });
  const scopes = scopeEntries({ session: own, task, project });
  const onSession: TodoSyncState = { snapshot: own, scopes, selected: 'session', loading: false, unavailable: false };
  const onTask: TodoSyncState = { ...onSession, selected: 'task', wider: task };
  const pressed = () => (['session', 'task', 'project'] as const).map((scope) => screen.getByTestId(`todo-scope-${scope}`).getAttribute('aria-pressed'));
  const draw = (state: TodoSyncState, onSelectScope = vi.fn()) => ({
    onSelectScope,
    view: render(<TodoPanel state={state} preference="open" onPreferenceChange={vi.fn()} onSelectScope={onSelectScope} />),
  });

  it('shows the session\'s list by default, with a selector that says so', () => {
    draw(onSession);
    expect(screen.getByTestId('todo-panel').getAttribute('data-scope')).toBe('session');
    expect(pressed()).toEqual(['true', 'false', 'false']);
    expect(screen.getByTestId('todo-scope-shown').textContent).toBe("Showing this session's list");
    expect(screen.getByText('Rewrite the parser')).toBeTruthy();
    // The wider lists are not drawn until they are chosen.
    expect(screen.queryByText('Ship the scope selector')).toBeNull();
    expect(screen.queryByText('Release the panel')).toBeNull();
    // Each choice says what it is and how much is on it.
    expect(screen.getByTestId('todo-scope-task').getAttribute('title')).toBe('Show the list of the task Scope selector: 1 open of 1');
    expect(screen.getByTestId('todo-scope-project').getAttribute('title')).toBe('Show the list of the project Panel work: 1 open of 1');
  });

  it('asks for the chosen list, then shows it, its counts and which one it is', () => {
    const { onSelectScope, view } = draw(onSession);
    fireEvent.click(screen.getByTestId('todo-scope-task'));
    expect(onSelectScope).toHaveBeenCalledWith('task');

    // Chosen, not loaded yet: the selector moved, and nothing of another list stands in.
    view.rerender(<TodoPanel state={{ ...onSession, selected: 'task' }} preference="open" onPreferenceChange={vi.fn()} onSelectScope={onSelectScope} />);
    expect(pressed()).toEqual(['false', 'true', 'false']);
    expect(screen.getByTestId('todo-empty').textContent).toBe('Loading…');
    expect(screen.queryByText('Rewrite the parser')).toBeNull();

    view.rerender(<TodoPanel state={onTask} preference="open" onPreferenceChange={vi.fn()} onSelectScope={onSelectScope} />);
    expect(screen.getByTestId('todo-panel').getAttribute('data-scope')).toBe('task');
    expect(screen.getByText('Ship the scope selector')).toBeTruthy();
    expect(screen.queryByText('Rewrite the parser')).toBeNull();
    expect(screen.getByTestId('todo-counts').textContent).toBe('1 open of 1');
    expect(screen.getByTestId('todo-scope-shown').textContent).toBe('Showing the list of the task Scope selector, shared by every session filed there');

    fireEvent.click(screen.getByTestId('todo-scope-project'));
    expect(onSelectScope).toHaveBeenLastCalledWith('project');
    view.rerender(<TodoPanel state={{ ...onSession, selected: 'project', wider: project }} preference="open" onPreferenceChange={vi.fn()} onSelectScope={onSelectScope} />);
    expect(pressed()).toEqual(['false', 'false', 'true']);
    expect(screen.getByText('Release the panel')).toBeTruthy();
    expect(screen.getByTestId('todo-scope-shown').textContent).toContain('the list of the project Panel work');
  });

  it('says so when the chosen list is empty, and keeps the selector to go back', () => {
    const none = snapshot([], { list: TASK_LIST, rev: 0 });
    draw({ ...onSession, scopes: scopeEntries({ session: own }), selected: 'task', wider: none });
    expect(screen.getByTestId('todo-empty').textContent).toBe('Nothing on the list of the task Scope selector yet.');
    expect(screen.getByTestId('todo-counts').textContent).toBe('0 open of 0');
    expect(pressed()).toEqual(['false', 'true', 'false']);
    expect(screen.getByTestId('todo-scope-task').getAttribute('title')).toBe('Show the list of the task Scope selector: nothing on it');
  });

  it('keeps the rail while the session\'s list is empty, with a way to the wider lists on it', () => {
    const nothing = snapshot([], { rev: 0 });
    const emptySession: TodoSyncState = { ...onSession, snapshot: nothing, scopes: scopeEntries({ session: nothing, task, project }) };
    const { onSelectScope, view } = draw(emptySession);
    // Default-on, as before: a rail, not a panel, for an empty session list.
    const rail = screen.getByTestId('todo-rail');
    expect(screen.queryByTestId('todo-panel')).toBeNull();
    const toTask = within(rail).getByTestId('todo-rail-scope-task');
    expect(toTask.getAttribute('aria-label')).toBe('Look at the list of the task Scope selector: 1 open of 1');
    expect(within(rail).getByTestId('todo-rail-scope-project')).toBeTruthy();
    fireEvent.click(toTask);
    expect(onSelectScope).toHaveBeenCalledWith('task');

    // A wider list on display opens the panel, though the session's own is still empty.
    view.rerender(<TodoPanel state={{ ...emptySession, selected: 'task', wider: task }} preference="open" onPreferenceChange={vi.fn()} onSelectScope={onSelectScope} />);
    expect(screen.queryByTestId('todo-rail')).toBeNull();
    expect(screen.getByText('Ship the scope selector')).toBeTruthy();
    // Back to the session's own, still empty: the rail again.
    view.rerender(<TodoPanel state={emptySession} preference="open" onPreferenceChange={vi.fn()} onSelectScope={onSelectScope} />);
    expect(screen.getByTestId('todo-rail')).toBeTruthy();
  });

  it('has no selector when the server names the session\'s list alone, or when nothing can change the choice', () => {
    const alone: TodoSyncState = { ...onSession, scopes: [scopes[0]] };
    const { view } = draw(alone);
    expect(screen.queryByTestId('todo-scope-session')).toBeNull();
    expect(screen.queryByTestId('todo-scope-shown')).toBeNull();
    view.unmount();
    render(<TodoPanel state={onSession} preference="open" onPreferenceChange={vi.fn()} />);
    expect(screen.queryByTestId('todo-scope-task')).toBeNull();
    expect(screen.getByText('Rewrite the parser')).toBeTruthy();
  });

  it('names a blocker by its title in the list on display, never by one from another loaded list', () => {
    // The task's element waits for an id that exists only in the session's list, and the other way round.
    const waiting = element(10, 'Ship the scope selector');
    const crossedTask = snapshot([waiting, element(11, 'Write the selector tests')], {
      list: TASK_LIST,
      derived: { [waiting.id]: { blocked: true, blockers: [todoId(1), todoId(11)] } },
    });
    const crossedOwn = snapshot([element(1, 'Rewrite the parser'), element(2, 'Cover the parser with tests')], {
      derived: { [todoId(2)]: { blocked: true, blockers: [todoId(10), todoId(1)] } },
    });
    const both: TodoSyncState = { ...onSession, snapshot: crossedOwn, selected: 'task', wider: crossedTask };
    const { view, onSelectScope } = draw(both);
    // 'Rewrite the parser' is the title of that id in the session's list, which is loaded too. It is not used.
    expect(screen.getByTestId('todo-blocked').textContent).toBe('Blocked by: an element outside this list; Write the selector tests');
    expect(view.container.innerHTML).not.toContain('Rewrite the parser');
    expect(view.container.innerHTML).not.toMatch(/td_/);

    view.rerender(<TodoPanel state={{ ...both, selected: 'session' }} preference="open" onPreferenceChange={vi.fn()} onSelectScope={onSelectScope} />);
    expect(screen.getByTestId('todo-blocked').textContent).toBe('Blocked by: an element outside this list; Rewrite the parser');
    expect(view.container.innerHTML).not.toContain('Ship the scope selector');
    expect(view.container.innerHTML).not.toMatch(/td_/);
  });

  it('marks a delegate\'s assignment in the list it works in only', () => {
    const assigned = snapshot([element(1, 'Rewrite the parser')], { focus: todoId(1) });
    // A wider list that happens to carry a focus is not this session's assignment.
    const widerWithFocus = { ...task, focus: todoId(10) };
    const { view, onSelectScope } = draw({ ...onSession, snapshot: assigned });
    expect(screen.getByText("This session's assignment")).toBeTruthy();
    view.rerender(<TodoPanel state={{ ...onSession, snapshot: assigned, selected: 'task', wider: widerWithFocus }} preference="open" onPreferenceChange={vi.fn()} onSelectScope={onSelectScope} />);
    expect(screen.queryByText("This session's assignment")).toBeNull();
  });

  it('remembers what was folded while another list is on display, in memory and nowhere else', () => {
    const parent = element(1, 'Ship the importer', { status: 'in_progress' });
    const tree = snapshot([parent, element(2, 'Wire the importer into the CLI', { parent: parent.id })]);
    const state: TodoSyncState = { ...onSession, snapshot: tree, scopes: scopeEntries({ session: tree, task }) };
    const { view, onSelectScope } = draw(state);
    fireEvent.click(screen.getByRole('button', { name: 'Fold Ship the importer' }));
    expect(screen.queryByText('Wire the importer into the CLI')).toBeNull();
    view.rerender(<TodoPanel state={{ ...state, selected: 'task', wider: task }} preference="open" onPreferenceChange={vi.fn()} onSelectScope={onSelectScope} />);
    expect(screen.getByText('Ship the scope selector')).toBeTruthy();
    view.rerender(<TodoPanel state={state} preference="open" onPreferenceChange={vi.fn()} onSelectScope={onSelectScope} />);
    expect(screen.queryByText('Wire the importer into the CLI')).toBeNull();
    expect(screen.getByTestId('todo-folded-count').textContent).toBe('1 folded');
    // Neither the folds nor the choice of list were stored.
    expect(localStorage.length).toBe(0);
    // A new panel starts unfolded.
    view.unmount();
    draw(state);
    expect(screen.getByText('Wire the importer into the CLI')).toBeTruthy();
  });

  it('stays hidden whichever list is chosen, and the two stored preferences are all there is', () => {
    const HiddenAware: React.FC<{ state: TodoSyncState }> = ({ state }) => {
      const [preference, setPreference] = useTodoPanel();
      return <TodoPanel state={state} preference={preference} onPreferenceChange={setPreference} onSelectScope={vi.fn()} />;
    };
    const view = render(<HiddenAware state={onTask} />);
    fireEvent.click(screen.getByRole('button', { name: 'Hide the TODO panel' }));
    expect(screen.queryByTestId('todo-panel')).toBeNull();
    view.rerender(<HiddenAware state={{ ...onSession, selected: 'project', wider: project }} />);
    expect(screen.queryByTestId('todo-panel')).toBeNull();
    expect(screen.queryByTestId('todo-rail')).toBeNull();
    expect(Object.keys(localStorage)).toEqual([TODO_PANEL_STORAGE_KEY]);
    expect(localStorage.getItem(TODO_PANEL_STORAGE_KEY)).toBe('hidden');
  });
});

describe('TodoPanel: the task list kept before the TODO', () => {
  const ARCHIVE = '/work/parser/.synagent/tasks.json';
  const OTHER = '/work/lexer/.synagent/tasks.json';
  const withArchive = (elements: Parameters<typeof snapshot>[0], legacyTasks: { path: string; entries?: number } = { path: ARCHIVE, entries: 35 }): TodoSyncState =>
    ready(snapshot(elements, { rev: elements.length, legacyTasks }));
  const filled = [element(1, 'Rewrite the parser')];

  it('says in the open panel where the archived list is, how much it holds, and that nothing was imported', () => {
    render(<Mounted state={withArchive(filled)} />);
    const hint = within(screen.getByTestId('todo-panel')).getByTestId('todo-legacy-hint');
    expect(hint.textContent).toContain('The task list this project kept before the TODO (35 entries) is archived, unchanged, at');
    expect(hint.textContent).toContain(ARCHIVE);
    expect(hint.textContent).toContain('Nothing was imported from it. Entries are brought over by hand, when you ask for it.');
    // A pointer and a way to dismiss it, and nothing that imports.
    expect(within(hint).getAllByRole('button').map((button) => button.textContent)).toEqual(['Dismiss']);
    // The list itself is untouched by the note.
    expect(screen.getByText('Rewrite the parser')).toBeTruthy();
    expect(screen.getByTestId('todo-counts').textContent).toBe('1 open of 1');
  });

  it('counts one entry as one, and leaves the count out when the server could not give it', () => {
    const view = render(<Mounted state={withArchive(filled, { path: ARCHIVE, entries: 1 })} />);
    expect(screen.getByTestId('todo-legacy-hint').textContent).toContain('before the TODO (1 entry) is archived');
    view.rerender(<Mounted state={withArchive(filled, { path: ARCHIVE })} />);
    expect(screen.getByTestId('todo-legacy-hint').textContent).toContain('before the TODO is archived, unchanged, at');
  });

  it('shows nothing of it when the server names no archived list, or names something that is not a path', () => {
    const view = render(<Mounted state={ready(snapshot(filled))} />);
    expect(screen.queryByTestId('todo-legacy-hint')).toBeNull();
    view.rerender(<Mounted state={empty} />);
    expect(screen.queryByTestId('todo-rail-legacy')).toBeNull();
    expect(screen.queryByTestId('todo-legacy-hint')).toBeNull();
    for (const odd of [{ path: '' }, { path: 7 }, { entries: 3 }, null, 'tasks.json']) {
      view.rerender(<Mounted state={ready({ ...snapshot(filled), legacyTasks: odd as never })} />);
      expect(screen.queryByTestId('todo-legacy-hint')).toBeNull();
    }
    expect(localStorage.getItem(TODO_LEGACY_HINT_STORAGE_KEY)).toBeNull();
  });

  it('is reachable from the rail while the list is empty: a button opens the note and closes it again', () => {
    render(<Mounted state={withArchive([])} />);
    const rail = screen.getByTestId('todo-rail');
    // The rail has no room for the note: it is closed until asked for.
    expect(screen.queryByTestId('todo-legacy-hint')).toBeNull();
    const marker = within(rail).getByTestId('todo-rail-legacy');
    expect(marker.getAttribute('aria-expanded')).toBe('false');
    expect(marker.getAttribute('aria-label')).toBe('The task list this project kept before the TODO is archived, and was not imported. Show where');
    fireEvent.click(marker);
    expect(marker.getAttribute('aria-expanded')).toBe('true');
    const hint = within(rail).getByTestId('todo-legacy-hint');
    expect(hint.textContent).toContain(ARCHIVE);
    expect(hint.textContent).toContain('(35 entries)');
    fireEvent.click(marker);
    expect(screen.queryByTestId('todo-legacy-hint')).toBeNull();
    // Opening and closing it dismissed nothing.
    expect(localStorage.getItem(TODO_LEGACY_HINT_STORAGE_KEY)).toBeNull();
    expect(screen.getByTestId('todo-rail-legacy')).toBeTruthy();
  });

  it('stays dismissed for that file once dismissed: across a remount, on the rail, and when the list fills', () => {
    const first = render(<Mounted state={withArchive(filled)} />);
    fireEvent.click(screen.getByTestId('todo-legacy-dismiss'));
    expect(screen.queryByTestId('todo-legacy-hint')).toBeNull();
    // The panel itself stays, and its own preference was not written.
    expect(screen.getByTestId('todo-panel')).toBeTruthy();
    expect(JSON.parse(localStorage.getItem(TODO_LEGACY_HINT_STORAGE_KEY)!)).toEqual([ARCHIVE]);
    expect(localStorage.getItem(TODO_PANEL_STORAGE_KEY)).toBeNull();
    first.unmount();

    // A new window, the same working directory.
    const second = render(<Mounted state={withArchive(filled)} />);
    expect(screen.queryByTestId('todo-legacy-hint')).toBeNull();
    second.rerender(<Mounted state={withArchive([])} />);
    expect(screen.getByTestId('todo-rail')).toBeTruthy();
    expect(screen.queryByTestId('todo-rail-legacy')).toBeNull();
    second.rerender(<Mounted state={withArchive(filled, { path: ARCHIVE, entries: 36 })} />);
    expect(screen.queryByTestId('todo-legacy-hint')).toBeNull();

    // Another directory's archive is another note.
    second.rerender(<Mounted state={withArchive(filled, { path: OTHER, entries: 2 })} />);
    expect(screen.getByTestId('todo-legacy-hint').textContent).toContain(OTHER);
    fireEvent.click(screen.getByTestId('todo-legacy-dismiss'));
    expect(JSON.parse(localStorage.getItem(TODO_LEGACY_HINT_STORAGE_KEY)!)).toEqual([ARCHIVE, OTHER]);
  });

  it('can be dismissed from the rail', () => {
    render(<Mounted state={withArchive([])} />);
    fireEvent.click(screen.getByTestId('todo-rail-legacy'));
    fireEvent.click(screen.getByTestId('todo-legacy-dismiss'));
    expect(screen.queryByTestId('todo-legacy-hint')).toBeNull();
    expect(screen.queryByTestId('todo-rail-legacy')).toBeNull();
    expect(screen.getByTestId('todo-rail')).toBeTruthy();
    expect(JSON.parse(localStorage.getItem(TODO_LEGACY_HINT_STORAGE_KEY)!)).toEqual([ARCHIVE]);
  });

  it('shows nothing while the panel is hidden, and the note is still there when it is shown again', () => {
    render(<Mounted state={withArchive(filled)} />);
    fireEvent.click(screen.getByRole('button', { name: 'Hide the TODO panel' }));
    expect(screen.queryByTestId('todo-panel')).toBeNull();
    expect(screen.queryByTestId('todo-rail')).toBeNull();
    expect(screen.queryByTestId('todo-legacy-hint')).toBeNull();
    expect(screen.queryByTestId('todo-rail-legacy')).toBeNull();
    // Hiding the panel is not dismissing the note.
    expect(Object.keys(localStorage)).toEqual([TODO_PANEL_STORAGE_KEY]);
    fireEvent.click(screen.getByText('toggle'));
    expect(screen.getByTestId('todo-legacy-hint')).toBeTruthy();
  });

  it('stays with the session while a wider list is on display', () => {
    const session = snapshot(filled, { legacyTasks: { path: ARCHIVE, entries: 35 } });
    const task = snapshot([element(10, 'Ship the scope selector')], { list: TASK_LIST, rev: 4 });
    const scopes = scopeEntries({ session, task });
    render(<TodoPanel
      state={{ snapshot: session, scopes, selected: 'task', wider: task, loading: false, unavailable: false }}
      preference="open" onPreferenceChange={vi.fn()} onSelectScope={vi.fn()}
    />);
    expect(screen.getByTestId('todo-panel').getAttribute('data-scope')).toBe('task');
    expect(screen.getByTestId('todo-legacy-hint').textContent).toContain(ARCHIVE);
  });
});

describe('useTodoLegacyHint', () => {
  it('follows a dismissal made in another window, and survives a store that holds something else', () => {
    localStorage.setItem(TODO_LEGACY_HINT_STORAGE_KEY, '{not json');
    const { result } = renderHook(() => useTodoLegacyHint('/work/parser/.synagent/tasks.json'));
    expect(result.current.visible).toBe(true);
    localStorage.setItem(TODO_LEGACY_HINT_STORAGE_KEY, JSON.stringify(['/work/parser/.synagent/tasks.json', 7]));
    act(() => {
      window.dispatchEvent(new StorageEvent('storage', { key: 'some.other.key' }));
    });
    expect(result.current.visible).toBe(true);
    act(() => {
      window.dispatchEvent(new StorageEvent('storage', { key: TODO_LEGACY_HINT_STORAGE_KEY }));
    });
    expect(result.current.visible).toBe(false);
  });

  it('has nothing to show or dismiss without a path, and writes its own key only', () => {
    const none = renderHook(() => useTodoLegacyHint(undefined));
    expect(none.result.current.visible).toBe(false);
    act(() => none.result.current.dismiss());
    expect(Object.keys(localStorage)).toEqual([]);
    const some = renderHook(() => useTodoLegacyHint('/a/.synagent/tasks.json'));
    act(() => some.result.current.dismiss());
    act(() => some.result.current.dismiss());
    expect(Object.keys(localStorage)).toEqual([TODO_LEGACY_HINT_STORAGE_KEY]);
    expect(JSON.parse(localStorage.getItem(TODO_LEGACY_HINT_STORAGE_KEY)!)).toEqual(['/a/.synagent/tasks.json']);
    expect(some.result.current.visible).toBe(false);
  });
});
