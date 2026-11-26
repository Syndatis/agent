/**
 * @vitest-environment jsdom
 *
 * The workflow editor and its state modal: clearing a field sticks, a
 * rejected save keeps the modal and its edits, closing deletes the server's
 * editor session and asks before discarding changes, list and JSON boxes can
 * be typed into, and a list row's expanded panel stays with its row.
 */
import type { StateConfig, StateGraphConfig } from '@syndatis-agent/core/types';
import { act, cleanup, fireEvent, render, screen, waitFor, within } from '@testing-library/react';
import React, { useState } from 'react';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';

const api = vi.hoisted(() => ({
  getConnections: vi.fn(),
  listWorkflows: vi.fn(),
  createWorkflowEditor: vi.fn(),
  subscribeWorkflowEditor: vi.fn(),
  applyWorkflowEdit: vi.fn(),
  setWorkflowEditorDraft: vi.fn(),
  deleteWorkflowEditor: vi.fn(),
  sendWorkflowEditorMessage: vi.fn(),
  saveWorkflowEditor: vi.fn(),
}));

vi.mock('../../src/lib/api', async (importOriginal) => ({
  ...(await importOriginal<typeof import('../../src/lib/api')>()),
  ...api,
}));

// The graph is ReactFlow, which needs a laid-out DOM: one button per state stands in for it.
vi.mock('../../src/components/WorkflowGraphView', () => ({
  default: ({ config, onStateClick }: { config: StateGraphConfig | null; onStateClick?: (name: string) => void }) => (
    <div>
      {config?.states.map((s) => (
        <button key={s.name} type="button" onClick={() => onStateClick?.(s.name)}>
          {`node ${s.name}`}
        </button>
      ))}
    </div>
  ),
}));
vi.mock('../../src/components/AgentSessionView', () => ({ default: () => null }));

import { ProviderEditor } from '../../src/components/stateeditor/ProviderEditor';
import { WorkflowStateModal } from '../../src/components/stateeditor/StateModal';
import { TransitionEditor } from '../../src/components/stateeditor/TransitionEditor';
import { indexAfterRemove, indexAfterSwap } from '../../src/components/stateeditor/useEditableList';
import WorkflowEditor, { stateUpdates } from '../../src/components/WorkflowEditor';

const VALID = { isValid: true, issues: [] };

function workflow(states: StateConfig[]): StateGraphConfig {
  return { name: 'wf', version: '1.0.0', initialState: states[0].name, states } as StateGraphConfig;
}

const stateA = {
  type: 'SimpleTask',
  name: 'a',
  description: 'first',
  prompt: 'do it',
  abilities: [],
  transitions: [{ name: 'next', target: 'b' }],
  errorTransition: 'b',
  maxRetries: 2,
} as unknown as StateConfig;
const stateB = { type: 'End', name: 'b', description: 'last', outputParams: [] } as unknown as StateConfig;

// jsdom has no layout, so no scrolling.
Element.prototype.scrollIntoView = () => {};

let streamHandler: ((event: { type: string; data: unknown }) => void) | null = null;
let unsubscribe: ReturnType<typeof vi.fn>;

beforeEach(() => {
  streamHandler = null;
  unsubscribe = vi.fn();
  api.getConnections.mockResolvedValue([{ id: 'c1', name: 'Local', provider: 'openai-compatible', model: 'm' }]);
  api.listWorkflows.mockResolvedValue([]);
  api.createWorkflowEditor.mockResolvedValue({
    id: 'ed1',
    snapshot: { draft: workflow([stateA, stateB]), validation: VALID, messages: [] },
  });
  api.subscribeWorkflowEditor.mockImplementation(async (_id: string, onEvent: typeof streamHandler) => {
    streamHandler = onEvent;
    return unsubscribe;
  });
  api.deleteWorkflowEditor.mockResolvedValue(undefined);
  api.sendWorkflowEditorMessage.mockResolvedValue(undefined);
});

afterEach(() => {
  cleanup();
  vi.clearAllMocks();
  vi.restoreAllMocks();
});

async function startEditor(onClose = vi.fn()) {
  const view = render(<WorkflowEditor onClose={onClose} />);
  const start = await screen.findByRole('button', { name: 'Start editing' });
  await waitFor(() => expect((start as HTMLButtonElement).disabled).toBe(false));
  await act(async () => {
    fireEvent.click(start);
  });
  await screen.findByText('node a');
  await waitFor(() => expect(streamHandler).not.toBeNull());
  return { ...view, onClose };
}

async function choose(trigger: HTMLElement, optionLabel: string) {
  fireEvent.click(trigger);
  const option = await screen.findByRole('option', { name: optionLabel });
  await act(async () => {
    fireEvent.mouseDown(option);
  });
}

function stateDialog() {
  return screen.getByRole('dialog', { name: /Edit state/ });
}

describe('state modal saves (DSK-E-5, DSK-E-8)', () => {
  it('removes a cleared error transition and max retries in one update_state call', async () => {
    await startEditor();
    api.applyWorkflowEdit.mockResolvedValue({ success: true, config: workflow([stateA, stateB]), validation: VALID });

    fireEvent.click(screen.getByText('node a'));
    const dialog = stateDialog();
    fireEvent.click(within(dialog).getByRole('button', { name: 'Advanced' }));
    const errorLabel = within(dialog).getByText('Error Transition:');
    await choose(within(errorLabel).getByRole('button'), 'None (stop on error)');
    const retries = within(within(dialog).getByText('Max Retries:')).getByRole('spinbutton');
    fireEvent.change(retries, { target: { value: '' } });
    await act(async () => {
      fireEvent.click(within(dialog).getByRole('button', { name: 'Update' }));
    });

    await waitFor(() => expect(screen.queryByRole('dialog', { name: /Edit state/ })).toBeNull());
    expect(api.applyWorkflowEdit).toHaveBeenCalledTimes(1);
    const [, tool, args] = api.applyWorkflowEdit.mock.calls[0] as [string, string, { name: string; updates: Record<string, unknown> }];
    expect(tool).toBe('update_state');
    expect(args.name).toBe('a');
    // A field set to null is removed by the editor; one left out would be kept.
    expect(JSON.parse(JSON.stringify(args.updates))).toMatchObject({
      errorTransition: null,
      maxRetries: null,
      prompt: 'do it',
      transitions: [{ name: 'next', target: 'b' }],
    });
    expect(api.setWorkflowEditorDraft).not.toHaveBeenCalled();
  });

  it('keeps the modal and the edits open when the server refuses the change', async () => {
    await startEditor();
    api.applyWorkflowEdit.mockResolvedValue({
      success: false,
      error: "Cannot rename to 'b': state already exists",
      config: workflow([stateA, stateB]),
      validation: VALID,
    });

    fireEvent.click(screen.getByText('node a'));
    const dialog = stateDialog();
    fireEvent.change(within(dialog).getByPlaceholderText('Enter state name'), { target: { value: 'b' } });
    fireEvent.change(within(dialog).getByPlaceholderText('Describe the purpose of this state'), { target: { value: 'edited' } });
    await act(async () => {
      fireEvent.click(within(dialog).getByRole('button', { name: 'Update' }));
    });

    expect(await within(stateDialog()).findByText("Cannot rename to 'b': state already exists")).toBeTruthy();
    expect((within(stateDialog()).getByPlaceholderText('Describe the purpose of this state') as HTMLTextAreaElement).value).toBe('edited');
    expect(api.setWorkflowEditorDraft).not.toHaveBeenCalled();
  });

  it('does not open a state while the model is editing', async () => {
    await startEditor();
    fireEvent.change(screen.getByPlaceholderText('Describe the change you want…'), { target: { value: 'add a state' } });
    await act(async () => {
      fireEvent.click(screen.getByRole('button', { name: 'Send' }));
    });
    fireEvent.click(screen.getByText('node a'));
    expect(screen.queryByRole('dialog', { name: /Edit state/ })).toBeNull();
    act(() => streamHandler!({ type: 'done', data: {} }));
    fireEvent.click(screen.getByText('node a'));
    expect(stateDialog()).toBeTruthy();
  });

  it('sends null for the cleared keys and nothing else', () => {
    const updated = { ...stateA, errorTransition: undefined } as unknown as StateConfig;
    expect(stateUpdates(stateA, updated)).toEqual({ ...stateA, errorTransition: null });
    expect(stateUpdates(stateA, stateA)).toEqual(stateA);

    // A type change: the new type's data has none of the old type's fields.
    const decision = { type: 'Decision', name: 'a', description: 'first', mode: 'auto', transitions: [] } as unknown as StateConfig;
    expect(stateUpdates(stateA, decision)).toEqual({
      ...decision, prompt: null, abilities: null, errorTransition: null, maxRetries: null,
    });
  });
});

describe('closing the editor (DSK-E-7, DSK-E-19, DSK-E-22)', () => {
  const dialog = () => screen.getByRole('dialog', { name: 'Workflow editor' });
  const backdrop = () => dialog().parentElement!;

  it('closes an unchanged draft without asking and deletes the editor session once', async () => {
    const confirm = vi.spyOn(window, 'confirm');
    const { onClose, unmount } = await startEditor();
    fireEvent.click(screen.getByRole('button', { name: 'Close' }));
    expect(confirm).not.toHaveBeenCalled();
    expect(onClose).toHaveBeenCalledTimes(1);
    expect(api.deleteWorkflowEditor).toHaveBeenCalledWith('ed1');
    unmount();
    expect(api.deleteWorkflowEditor).toHaveBeenCalledTimes(1);
    expect(unsubscribe).toHaveBeenCalled();
  });

  it('asks before discarding a changed draft, from the backdrop as from Close', async () => {
    const confirm = vi.spyOn(window, 'confirm').mockReturnValue(false);
    const { onClose } = await startEditor();
    act(() => streamHandler!({ type: 'graph_updated', data: { draft: workflow([stateA, stateB, { ...stateB, name: 'c' }]), validation: VALID } }));

    fireEvent.mouseDown(backdrop());
    fireEvent.click(backdrop());
    expect(confirm).toHaveBeenCalledTimes(1);
    expect(onClose).not.toHaveBeenCalled();
    expect(api.deleteWorkflowEditor).not.toHaveBeenCalled();

    confirm.mockReturnValue(true);
    fireEvent.click(screen.getByRole('button', { name: 'Close' }));
    expect(onClose).toHaveBeenCalledTimes(1);
    expect(api.deleteWorkflowEditor).toHaveBeenCalledWith('ed1');
  });

  it('ignores a text selection dragged out onto the backdrop', async () => {
    const { onClose } = await startEditor();
    fireEvent.mouseDown(screen.getByPlaceholderText('Describe the change you want…'));
    fireEvent.click(backdrop());
    expect(onClose).not.toHaveBeenCalled();
  });

  it('deletes the editor session when it is unmounted some other way', async () => {
    const { unmount } = await startEditor();
    unmount();
    expect(api.deleteWorkflowEditor).toHaveBeenCalledWith('ed1');
  });

  it('closes a stream that opens after the editor was closed', async () => {
    let resolve!: (unsub: () => void) => void;
    api.subscribeWorkflowEditor.mockImplementation(() => new Promise((r) => { resolve = r; }));
    const view = render(<WorkflowEditor onClose={vi.fn()} />);
    const start = await screen.findByRole('button', { name: 'Start editing' });
    await waitFor(() => expect((start as HTMLButtonElement).disabled).toBe(false));
    await act(async () => {
      fireEvent.click(start);
    });
    await waitFor(() => expect(api.subscribeWorkflowEditor).toHaveBeenCalled());
    view.unmount();
    await act(async () => {
      resolve(unsubscribe as unknown as () => void);
    });
    expect(unsubscribe).toHaveBeenCalledTimes(1);
  });
});

describe('list and JSON boxes (DSK-E-6)', () => {
  function ProviderHarness({ initial, onProvider }: { initial: Record<string, unknown>; onProvider: (p: unknown) => void }) {
    const [provider, setProvider] = useState(initial);
    return (
      <ProviderEditor
        provider={provider as never}
        onChange={(next) => {
          setProvider(next as never);
          onProvider(next);
        }}
      />
    );
  }

  it('keeps a trailing comma while arguments are typed, and an argument with a space whole', () => {
    const onProvider = vi.fn();
    render(<ProviderHarness initial={{ type: 'executable', command: 'echo', args: ['a'] }} onProvider={onProvider} />);
    const box = screen.getByPlaceholderText('arg1, arg2, arg3') as HTMLInputElement;
    fireEvent.change(box, { target: { value: 'a,' } });
    expect(box.value).toBe('a,');
    fireEvent.change(box, { target: { value: 'a, two words' } });
    expect(box.value).toBe('a, two words');
    expect(onProvider).toHaveBeenLastCalledWith(expect.objectContaining({ args: ['a', 'two words'] }));
  });

  it('keeps a partial JSON body as typed and sends it once it parses', () => {
    const onProvider = vi.fn();
    render(<ProviderHarness initial={{ type: 'rest', method: 'POST', url: 'http://example.com' }} onProvider={onProvider} />);
    const body = screen.getByPlaceholderText('{"key": "${value}"}') as HTMLTextAreaElement;
    fireEvent.change(body, { target: { value: '{' } });
    expect(body.value).toBe('{');
    expect(screen.getByRole('alert').textContent).toMatch(/Not valid JSON yet/);
    expect(onProvider).not.toHaveBeenCalled();
    fireEvent.change(body, { target: { value: '{"q": "${term}"}' } });
    expect(body.value).toBe('{"q": "${term}"}');
    expect(screen.queryByRole('alert')).toBeNull();
    expect(onProvider).toHaveBeenLastCalledWith(expect.objectContaining({ body: { q: '${term}' } }));
  });

  it('lets an End state get a second output parameter', () => {
    const onSave = vi.fn(async () => {});
    render(<WorkflowStateModal onClose={vi.fn()} onSave={onSave} initialData={{ ...stateB, outputParams: ['x'] } as StateConfig} />);
    fireEvent.click(screen.getByRole('button', { name: 'Configuration' }));
    const box = screen.getByPlaceholderText('param1, param2, param3') as HTMLInputElement;
    fireEvent.change(box, { target: { value: 'x,' } });
    expect(box.value).toBe('x,');
    fireEvent.change(box, { target: { value: 'x, y' } });
    fireEvent.click(screen.getByRole('button', { name: 'Update' }));
    return waitFor(() => expect(onSave).toHaveBeenCalledWith(expect.objectContaining({ outputParams: ['x', 'y'] })));
  });
});

describe('list rows keep their panels (DSK-E-18)', () => {
  function Transitions() {
    const [transitions, setTransitions] = useState([
      { name: 't1', target: 'a' },
      { name: 't2', target: 'a' },
      { name: 't3', target: 'a' },
    ]);
    return <TransitionEditor transitions={transitions} onChange={setTransitions} existingStates={['a']} />;
  }

  it('keeps the expanded row expanded when a row above it is removed', () => {
    render(<Transitions />);
    fireEvent.click(screen.getByText('t3'));
    expect((screen.getByPlaceholderText('transition_name') as HTMLInputElement).value).toBe('t3');
    fireEvent.click(screen.getByRole('button', { name: 'Remove transition t1' }));
    expect((screen.getByPlaceholderText('transition_name') as HTMLInputElement).value).toBe('t3');
  });

  it('moves the index with removals and swaps', () => {
    expect(indexAfterRemove(2, 0)).toBe(1);
    expect(indexAfterRemove(0, 2)).toBe(0);
    expect(indexAfterRemove(1, 1)).toBeNull();
    expect(indexAfterRemove(null, 0)).toBeNull();
    expect(indexAfterSwap(1, 1, 2)).toBe(2);
    expect(indexAfterSwap(2, 1, 2)).toBe(1);
    expect(indexAfterSwap(0, 1, 2)).toBe(0);
  });
});

describe('graph edges come from core (DSK-E-R8)', () => {
  it('reads a loosely written option and labels it as the user sees it', async () => {
    const { graphEdges } = await vi.importActual<typeof import('../../src/components/WorkflowGraphView')>(
      '../../src/components/WorkflowGraphView',
    );
    const hitl = {
      type: 'HumanInTheLoop',
      name: 'ask',
      description: '',
      prompt: 'ok?',
      options: [{ name: 'yes', label: 'Approve', target: 'b' }, { name: 'no', label: 'Reject', transition: 'a' }],
      errorTransition: 'a',
    } as unknown as StateConfig;
    expect(graphEdges(hitl).map((e) => [e.source, e.target, e.label])).toEqual([
      ['option', 'b', 'Approve'],
      ['option', 'a', 'Reject'],
      ['errorTransition', 'a', 'error'],
    ]);
    // Options on a state of another type are not edges, for ranking as for drawing.
    expect(graphEdges({ ...stateB, options: [{ name: 'x', transition: 'a' }] } as unknown as StateConfig)).toEqual([]);
  });
});
