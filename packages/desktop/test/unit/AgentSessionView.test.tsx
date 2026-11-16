/**
 * @vitest-environment jsdom
 *
 * Rendering test for AgentSessionView — mocks api.ts's session plumbing
 * and asserts that:
 *   - a `message_assistant` event streamed via subscribeSession lands
 *     in the rendered transcript
 *   - a `human_input_required` event reveals the human-input form
 *   - clicking Send calls `sendSessionMessage(sessionId, content)`
 *
 * The @testing-library/react + jsdom dependencies are resolved via the
 * monorepo root node_modules (they're already installed at the workspace
 * root for other packages). If the test fails to import them, pnpm
 * hoisting is off — in that case the core behavior is still exercised
 * by sessionEventReducer.test.ts, which runs under node.
 */
import type { SessionAttachment } from '@syndatis-agent/session-view';
import React from 'react';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';

import type { ArtifactList } from '../../src/lib/api';

// react-resizable-panels v4 requires ResizeObserver, which jsdom does not implement.
if (typeof globalThis.ResizeObserver === 'undefined') {
  globalThis.ResizeObserver = class {
    observe() {}
    unobserve() {}
    disconnect() {}
  } as unknown as typeof ResizeObserver;
}

// Mock api.ts before importing the component so the stubs are captured.
const sendSpy = vi.fn(async (..._args: unknown[]) => undefined);
const provideSpy = vi.fn(async (..._args: unknown[]) => undefined);
const interruptSpy = vi.fn(async (..._args: unknown[]) => undefined);
const deleteSpy = vi.fn(async (..._args: unknown[]) => undefined);
const switchConnectionSpy = vi.fn(async (..._args: unknown[]): Promise<{ ok: true; connectionId: string; model?: string; effort?: string; continued: boolean }> => ({ ok: true, connectionId: 'cc', model: 'haiku', effort: 'low', continued: false }));
const getSpy = vi.fn((..._args: unknown[]) => undefined);
const workflowProjectSpy = vi.fn(async (_executionId: string) => 'general');
let pushEvent: ((e: { type: string; data: unknown; timestamp?: string; seq?: number }) => void) | null = null;
const runEventsSpy = vi.fn(async (..._args: unknown[]) => ({ events: [] as unknown[], omitted: 0 }));
const sessionEventSpy = vi.fn(async (..._args: unknown[]) => ({ seq: 0, event: { type: '', data: {} } }));
const deliverablesSpy = vi.fn(async (_id: string) => ({
  folder: '/work/project/.synagent/deliverables', folderHref: '/api/deliverables/s/tok/',
  entries: ['report/index.html', 'report/chart.png', 'notes.md'].map((path) => ({
    path, size: 10, modified: '2026-11-15T00:00:00Z', href: `/api/deliverables/s/tok/${path}`, url: '',
  })),
}));
const artifactsSpy = vi.fn<(...args: unknown[]) => Promise<ArtifactList>>();
const artifactUrlSpy = vi.fn(async (href: string) => `http://srv${href}`);
const projectFilesSpy = vi.fn(async (..._args: unknown[]) => ({ entries: [] }));

vi.mock('../../src/lib/api', () => ({
  DELIVERABLES_DIR: '.synagent/deliverables',
  listDeliverables: (id: string) => deliverablesSpy(id),
  deliverableUrl: async (href: string) => `http://srv${href}`,
  listArtifacts: (...args: unknown[]) => artifactsSpy(...args),
  artifactUrl: (href: string) => artifactUrlSpy(href),
  listProjectFiles: (...args: unknown[]) => projectFilesSpy(...args),
  getWorkflowProjectId: (id: string) => workflowProjectSpy(id),
  sendSessionMessage: (
    id: string,
    content: string,
    attachments?: SessionAttachment[],
    options?: Record<string, unknown>,
  ) =>
    attachments === undefined && options === undefined
      ? sendSpy(id, content)
      : sendSpy(id, content, attachments, options),
  provideSessionInput: (id: string, option: string, params?: Record<string, unknown>) =>
    provideSpy(id, option, params),
  interruptSession: (id: string, reason?: string) => interruptSpy(id, reason),
  deleteAgentSession: (id: string) => deleteSpy(id),
  getAgentSession: (id: string) => getSpy(id),
  // The CLI's own catalogue, for a chat that runs Claude Code or Codex.
  getExecutorModels: async () => ({
    defaultModel: 'fable', efforts: ['low', 'high'],
    models: [{ id: 'fable', name: 'Fable', efforts: ['low', 'high'] }, { id: 'haiku', name: 'Haiku', efforts: ['low'] }],
  }),
  switchSessionConnection: (...args: unknown[]) => switchConnectionSpy(...args),
  getRunEvents: (...args: unknown[]) => runEventsSpy(...args),
  getSessionEvent: (...args: unknown[]) => sessionEventSpy(...args),
  // The TODO panel beside the session: an empty list and a stream that says nothing
  // (AgentSessionViewTodo.test.tsx covers the panel).
  getTodoSnapshot: async (sessionId: string) => ({
    list: `session:${sessionId}`, scope: 'session', ownerId: sessionId, rev: 0,
    counts: { total: 0, open: 0, finished: 0, blocked: 0 }, elements: [], derived: {},
  }),
  getTodoListSnapshot: async (list: string) => ({
    list, scope: 'task', ownerId: list, rev: 0,
    counts: { total: 0, open: 0, finished: 0, blocked: 0 }, elements: [], derived: {},
  }),
  subscribeTodoList: async () => () => {},
  subscribeSession: vi.fn(
    async (_id: string, onEvent: (e: { type: string; data: unknown }) => void) => {
      pushEvent = onEvent;
      // The real server ends its history replay with this marker; the view
      // gates the transcript on it, so deliver it as the server would.
      onEvent({ type: 'replay_complete', data: {} });
      return () => {
        pushEvent = null;
      };
    },
  ),
}));

/* eslint-disable import-x/order -- these imports are deliberately deferred until after vi.mock('../../src/lib/api') above so the component picks up the mocked api. */
import { act, cleanup, fireEvent, render, screen, waitFor } from '@testing-library/react';

import AgentSessionView from '../../src/components/AgentSessionView';
/* eslint-enable import-x/order */

beforeEach(() => {
  artifactsSpy.mockReset().mockResolvedValue({ artifacts: [] });
});

afterEach(() => {
  // Unmount between tests: without this the previous test's transcript is still
  // in the document and `screen` queries match ITS nodes, so a later assertion
  // silently reads the wrong render.
  cleanup();
  sendSpy.mockClear();
  provideSpy.mockClear();
  deliverablesSpy.mockClear();
  artifactUrlSpy.mockClear();
  projectFilesSpy.mockClear();
  localStorage.clear();
  pushEvent = null;
});

describe('AgentSessionView', () => {
  const folderSession = (metadata: Record<string, unknown> = {}) => ({
    id: 'files-chat', type: 'chat' as const, status: 'completed' as const,
    createdAt: '2026-11-15T00:00:00Z', updatedAt: '2026-11-15T00:00:00Z', messages: [],
    metadata: { projectDirectory: '/work/project', projectId: 'engine', ...metadata },
  });
  const openDeliverables = async () => {
    fireEvent.click(await screen.findByRole('button', { name: 'Deliverables (2)' }));
    return screen.findByRole('tab', { name: 'Deliverables' });
  };

  it('opens the panel on Deliverables with both linked tabs and preserves the published files and count', async () => {
    render(<AgentSessionView sessionId="files-chat" session={folderSession()} />);
    const tab = await openDeliverables();
    expect(screen.getByRole('tablist', { name: 'Session files' })).toBeTruthy();
    expect(tab.getAttribute('aria-selected')).toBe('true');
    expect(document.activeElement).toBe(tab);
    expect(screen.getByRole('tab', { name: 'Artifacts' }).getAttribute('aria-selected')).toBe('false');
    const panel = screen.getByRole('tabpanel', { name: 'Deliverables' });
    expect(tab.getAttribute('aria-controls')).toBe(panel.id);
    expect(panel.getAttribute('aria-labelledby')).toBe(tab.id);
    for (const name of ['report/index.html', 'report/chart.png', 'notes.md']) {
      expect(await screen.findByRole('button', { name: new RegExp(`${name}$`) })).toBeTruthy();
    }
    expect(artifactsSpy).not.toHaveBeenCalled();
    fireEvent.click(screen.getByRole('button', { name: 'Hide Deliverables' }));
    expect(screen.getByRole('button', { name: 'Deliverables (2)' })).toBeTruthy();
  });

  it.each([undefined, 'engine:rendering'])('loads artifacts for the session project and task %s and resolves their links', async (taskId) => {
    artifactsSpy.mockResolvedValue({ artifacts: [{
      id: 'task:engine:rendering:status', name: 'Build status', scope: 'task', projectId: 'engine', taskId: 'engine:rendering',
      createdAt: '', updatedAt: '', modified: '2026-11-15T00:00:00Z', path: '/artifacts/status/files',
      fileCount: 1, size: 100, href: '/api/artifacts/status/token/', url: 'http://wrong-origin/status/',
    }], total: 25, truncated: true });
    render(<AgentSessionView sessionId="files-chat" session={folderSession({ taskId })} />);
    await openDeliverables();
    const calls = deliverablesSpy.mock.calls.length;
    fireEvent.click(screen.getByRole('tab', { name: 'Artifacts' }));
    const row = await screen.findByRole('link', { name: 'Build status' });
    expect(artifactsSpy).toHaveBeenCalledExactlyOnceWith({ projectId: 'engine', taskId, limit: 20 });
    expect(artifactUrlSpy).toHaveBeenCalledWith('/api/artifacts/status/token/');
    expect(row.getAttribute('href')).toBe('http://srv/api/artifacts/status/token/');
    expect(row.getAttribute('target')).toBe('_blank');
    expect(screen.getByRole('tab', { name: 'Artifacts (25)' }).getAttribute('aria-selected')).toBe('true');
    expect(screen.getByRole('tabpanel', { name: 'Artifacts (25)' })).toBeTruthy();
    fireEvent.click(screen.getByRole('tab', { name: 'Deliverables' }));
    expect(screen.getByRole('button', { name: /report\/index.html$/ })).toBeTruthy();
    expect(deliverablesSpy).toHaveBeenCalledTimes(calls);
  });

  it('distinguishes an empty artifacts list from a failed request and can retry', async () => {
    render(<AgentSessionView sessionId="files-chat" session={folderSession()} />);
    await openDeliverables();
    fireEvent.click(screen.getByRole('tab', { name: 'Artifacts' }));
    expect(await screen.findByText(/No artifacts yet/)).toBeTruthy();
    expect(screen.queryByRole('alert')).toBeNull();
    expect(screen.getByRole('tab', { name: 'Artifacts (0)' })).toBeTruthy();
    artifactsSpy.mockRejectedValueOnce(new Error('Service unavailable'));
    fireEvent.click(screen.getByRole('button', { name: 'Refresh' }));
    expect((await screen.findByRole('alert')).textContent).toBe('Could not load artifacts: Service unavailable');
    expect(screen.queryByText(/No artifacts yet/)).toBeNull();
    fireEvent.click(screen.getByRole('button', { name: 'Refresh' }));
    expect(await screen.findByText(/No artifacts yet/)).toBeTruthy();
    expect(screen.queryByRole('alert')).toBeNull();
  });

  it('moves focus with arrow keys, Home and End, and remembers the selected tab when reopened', async () => {
    render(<AgentSessionView sessionId="files-chat" session={folderSession()} />);
    const deliverables = await openDeliverables();
    fireEvent.keyDown(deliverables, { key: 'ArrowLeft' });
    const artifacts = await screen.findByRole('tab', { name: 'Artifacts (0)' });
    expect(document.activeElement).toBe(artifacts);
    expect(artifacts.tabIndex).toBe(0);
    expect(deliverables.tabIndex).toBe(-1);
    fireEvent.keyDown(artifacts, { key: 'ArrowRight' });
    expect(document.activeElement).toBe(deliverables);
    fireEvent.keyDown(deliverables, { key: 'End' });
    expect(document.activeElement).toBe(artifacts);
    fireEvent.keyDown(artifacts, { key: 'Home' });
    expect(document.activeElement).toBe(deliverables);
    fireEvent.keyDown(deliverables, { key: 'ArrowRight' });
    fireEvent.click(screen.getByRole('button', { name: 'Hide Deliverables' }));
    expect(screen.queryByRole('tablist')).toBeNull();
    await openDeliverables();
    const reopened = screen.getByRole('tab', { name: 'Artifacts (0)' });
    expect(reopened.getAttribute('aria-selected')).toBe('true');
    expect(document.activeElement).toBe(reopened);
    await screen.findByText(/No artifacts yet/);
  });

  it('keeps Show Files working and refreshes the grouped deliverable count after a turn ends on Artifacts', async () => {
    render(<AgentSessionView sessionId="files-chat" session={folderSession()} />);
    await screen.findByRole('button', { name: 'Deliverables (2)' });
    fireEvent.click(screen.getByRole('button', { name: 'Show Files' }));
    expect(await screen.findByText('Project files')).toBeTruthy();
    expect(screen.queryByRole('tablist')).toBeNull();
    expect(projectFilesSpy).toHaveBeenCalledWith('/work/project', 'files-chat');
    await openDeliverables();
    fireEvent.click(screen.getByRole('tab', { name: 'Artifacts' }));
    await screen.findByText(/No artifacts yet/);
    const calls = deliverablesSpy.mock.calls.length;
    await act(async () => { pushEvent!({ type: 'session_status', data: { status: 'running' } }); });
    expect(deliverablesSpy).toHaveBeenCalledTimes(calls);
    deliverablesSpy.mockResolvedValueOnce({
      folder: '/work/project/.synagent/deliverables', folderHref: '/api/deliverables/s/tok/',
      entries: ['new/index.html', 'new/chart.png'].map((path) => ({
        path, size: 10, modified: '2026-11-15T00:00:00Z', href: `/api/deliverables/s/tok/${path}`, url: '',
      })),
    });
    await act(async () => { pushEvent!({ type: 'session_status', data: { status: 'completed' } }); });
    await waitFor(() => expect(deliverablesSpy).toHaveBeenCalledTimes(calls + 1));
    fireEvent.click(screen.getByRole('button', { name: 'Hide Deliverables' }));
    expect(screen.getByRole('button', { name: 'Deliverables (1)' })).toBeTruthy();
  });

  it.each([undefined, 'codex', 'claude-code'])('links the session to its project dashboard for %s', async (externalProvider) => {
    const open = vi.fn();
    render(<AgentSessionView sessionId="project-chat" onOpenProject={open} session={{
      id: 'project-chat', type: 'chat', status: 'completed', createdAt: '2026-09-27T12:00:00Z', updatedAt: '2026-09-27T12:00:00Z',
      metadata: { projectId: 'demo-project', externalProvider }, messages: [],
    }} />);
    const link = screen.getByRole('link', { name: 'Project dashboard' });
    expect(link.getAttribute('href')).toBe('/?project=demo-project');
    fireEvent.click(link, { ctrlKey: true });
    expect(open).not.toHaveBeenCalled();
    fireEvent.click(link);
    expect(open).toHaveBeenCalledWith('demo-project');
    await act(async () => { await Promise.resolve(); });
  });

  it('shows what a CLI chat runs on and changes its model and effort from the bar', async () => {
    render(<AgentSessionView sessionId="cli-chat" session={{
      id: 'cli-chat', type: 'chat', status: 'running', createdAt: '2026-11-15T12:00:00Z', updatedAt: '2026-11-15T12:00:00Z',
      metadata: { externalProvider: 'claude-code', provider: 'claude-code', connectionId: 'cc', model: 'fable', effort: 'high' }, messages: [],
    }} />);
    // The model by its name, once the CLI's catalogue has loaded.
    fireEvent.click(await screen.findByRole('button', { name: 'Claude Code · Fable · high' }));
    // A chat on a CLI keeps its connection: there is no move to another one.
    expect(screen.queryByRole('button', { name: 'Change Connection' })).toBeNull();
    const form = screen.getByRole('form', { name: 'Change model and effort' });
    expect(form.textContent).toContain('The change applies from the next turn.');
    fireEvent.change(form.querySelectorAll('select')[0], { target: { value: 'haiku' } });
    fireEvent.click(screen.getByRole('button', { name: 'Change' }));
    await screen.findByRole('button', { name: 'Claude Code · Haiku · low' });
    expect(switchConnectionSpy).toHaveBeenCalledWith('cli-chat', undefined, { model: 'haiku', effort: 'low' });
    expect(screen.queryByRole('form', { name: 'Change model and effort' })).toBeNull();
  });

  it('shows a cleared effort as cleared, not the one the chat opened with', async () => {
    switchConnectionSpy.mockResolvedValueOnce({ ok: true, connectionId: 'cc', model: 'fable', continued: false });
    render(<AgentSessionView sessionId="cli-chat" session={{
      id: 'cli-chat', type: 'chat', status: 'completed', createdAt: '2026-11-15T12:00:00Z', updatedAt: '2026-11-15T12:00:00Z',
      metadata: { externalProvider: 'claude-code', provider: 'claude-code', connectionId: 'cc', model: 'fable', effort: 'high' }, messages: [],
    }} />);
    fireEvent.click(await screen.findByRole('button', { name: 'Claude Code · Fable · high' }));
    const form = screen.getByRole('form', { name: 'Change model and effort' });
    fireEvent.change(form.querySelectorAll('select')[1], { target: { value: '' } });
    fireEvent.click(screen.getByRole('button', { name: 'Change' }));
    await screen.findByRole('button', { name: 'Claude Code · Fable' });
    expect(switchConnectionSpy).toHaveBeenLastCalledWith('cli-chat', undefined, { effort: null });
  });

  it('resolves a restored workflow project through its execution ID', async () => {
    workflowProjectSpy.mockResolvedValueOnce('workflow-project');
    render(<AgentSessionView sessionId="workflow-view" session={{
      id: 'workflow-view', type: 'workflow', status: 'completed', createdAt: '2026-09-27T12:00:00Z', updatedAt: '2026-09-27T12:00:00Z',
      metadata: { executionId: 'execution-42' },
    }} />);
    expect((await screen.findByRole('link', { name: 'Project dashboard' })).getAttribute('href')).toBe('/?project=workflow-project');
    expect(workflowProjectSpy).toHaveBeenCalledWith('execution-42');
  });

  it('shows a launch as soon as its result arrives, without a final assistant message, and restores it on replay', async () => {
    const open = vi.fn();
    const snapshot = {
      id: 'sess-coordinator', type: 'chat' as const, status: 'idle' as const,
      createdAt: '2026-09-27T12:00:00Z', updatedAt: '2026-09-27T12:00:00Z',
      metadata: { hasEventLog: true }, messages: [],
    };
    const events = [
      { seq: 1, type: 'tool_call', data: { id: 'launch-1', name: 'workspace_launch', arguments: { kind: 'claude-code', title: 'Review the parser' } } },
      { seq: 2, type: 'tool_result', data: { id: 'launch-1', name: 'workspace_launch', result: JSON.stringify({ sessionId: 'sess-child', status: 'running' }) } },
    ];
    const view = render(<AgentSessionView sessionId={snapshot.id} session={snapshot} onOpenSession={open} />);
    await act(async () => { await Promise.resolve(); });
    await act(async () => { pushEvent!(events[0]); });
    expect(screen.queryByRole('link', { name: 'Open session: Review the parser' })).toBeNull();
    await act(async () => { pushEvent!(events[1]); });
    expect(screen.getByText('Session started · Claude Code')).toBeTruthy();
    fireEvent.click(screen.getByRole('link', { name: 'Open session: Review the parser' }));
    expect(open).toHaveBeenCalledWith('sess-child');
    view.unmount();
    render(<AgentSessionView sessionId={snapshot.id} session={snapshot} onOpenSession={open} />);
    await act(async () => { await Promise.resolve(); });
    await act(async () => { for (const event of [...events, ...events]) pushEvent!(event); });
    expect(screen.getAllByRole('link', { name: 'Open session: Review the parser' })).toHaveLength(1);
  });

  it('restores a launch from a legacy saved transcript without an event log', async () => {
    render(<AgentSessionView sessionId="sess-legacy" session={{
      id: 'sess-legacy', type: 'chat', status: 'idle', createdAt: '2026-09-27T12:00:00Z', updatedAt: '2026-09-27T12:00:00Z',
      messages: [{ role: 'assistant', content: '', timestamp: '2026-09-27T12:00:00Z', toolCalls: [{
        id: 'launch-old', name: 'workspace_launch', arguments: { kind: 'chat', title: 'Investigate failure' },
        result: JSON.stringify({ sessionId: 'sess-native', status: 'idle' }),
      }] }],
    }} />);
    await act(async () => { await Promise.resolve(); });
    expect(screen.getByText('Session started · Syndatis')).toBeTruthy();
    expect(screen.getByRole('link', { name: 'Open session: Investigate failure' }).getAttribute('href')).toBe('/?session=sess-native');
  });

  it('renders assistant messages streamed over SSE and calls sendSessionMessage on submit', async () => {
    render(
      <AgentSessionView
        sessionId="sess-1"
        session={{
          id: 'sess-1',
          type: 'chat',
          status: 'idle',
          createdAt: '2026-04-17T00:00:00.000Z',
          updatedAt: '2026-04-17T00:00:00.000Z',
          title: 'Test chat',
          messages: [],
        }}
      />,
    );

    // Wait a tick for subscribeSession's promise to resolve.
    await act(async () => {
      await Promise.resolve();
    });
    expect(pushEvent).not.toBeNull();

    await act(async () => {
      pushEvent!({
        type: 'message_assistant',
        data: { content: 'Hello from the agent' },
        timestamp: '2026-04-17T00:00:01.000Z',
      });
    });

    expect(screen.getByText(/Hello from the agent/)).toBeTruthy();

    const input = screen.getByTestId('chat-input') as HTMLTextAreaElement;
    fireEvent.change(input, { target: { value: 'ping' } });
    const sendBtn = screen.getByTestId('send-button');
    await act(async () => {
      fireEvent.click(sendBtn);
    });

    expect(sendSpy).toHaveBeenCalledWith('sess-1', 'ping');
  });

  it("asks for an outline, opens a closed run on demand, and reads a cut result whole", async () => {
    const { subscribeSession } = await import('../../src/lib/api');
    render(<AgentSessionView sessionId="sess-1" session={{
      id: 'sess-1', type: 'chat', status: 'idle', createdAt: '2026-10-25T00:00:00.000Z', updatedAt: '2026-10-25T00:00:00.000Z', title: 'Outline', messages: [],
    }} />);
    await act(async () => { await Promise.resolve(); });
    expect((subscribeSession as unknown as { mock: { calls: unknown[][] } }).mock.calls.at(-1)?.[3]).toEqual({ outline: true });
    const run = { runId: 'r1', personaId: 'coder' };
    runEventsSpy.mockResolvedValueOnce({
      events: [
        { seq: 3, event: { type: 'subagent_started', data: { ...run, personaName: 'Coder++', instruction: 'Do it.' } } },
        { seq: 4, event: { type: 'subagent_tool_call', data: { ...run, id: 'c1', name: 'fs_read', arguments: { path: 'a.txt', wfDescription: 'Read the notes' } } } },
        { seq: 5, event: { type: 'subagent_tool_result', data: { ...run, id: 'c1', name: 'fs_read', result: 'short' } } },
      ],
      omitted: 0,
    });
    await act(async () => {
      pushEvent!({ type: 'subagent_started', data: { ...run, personaName: 'Coder++', instruction: 'Do it.' }, seq: 3 });
      pushEvent!({ type: 'subagent_finished', data: { ...run, ok: true, collapsed: { fromSeq: 3, toSeq: 9 } }, seq: 9 });
      pushEvent!({ type: 'tool_call', data: { id: 't9', name: 'fs_read', arguments: { path: 'big.txt', wfDescription: 'Read the big file' } }, seq: 10 });
      pushEvent!({ type: 'tool_result', data: { id: 't9', name: 'fs_read', result: 'start…', truncated: { length: 9000, seq: 11 } }, seq: 11 });
    });
    await act(async () => { fireEvent.click(screen.getByRole('button', { name: /Show this run/ })); });
    expect(runEventsSpy).toHaveBeenCalledWith('sess-1', 'r1', 3, 9);
    expect(screen.getByText('Read the notes')).toBeTruthy();

    sessionEventSpy.mockResolvedValueOnce({ seq: 11, event: { type: 'tool_result', data: { id: 't9', name: 'fs_read', result: 'the whole file' } } });
    fireEvent.click(screen.getByText('Read the big file'));
    await act(async () => { fireEvent.click(screen.getByRole('button', { name: 'Show all 9,000 characters' })); });
    expect(sessionEventSpy).toHaveBeenCalledWith('sess-1', 11);
    expect(screen.getByText(/the whole file/)).toBeTruthy();
  });

  it('keeps rendering as events arrive in SEPARATE ticks, not just batched', async () => {
    // The tests below (and the ones this file shipped with) push every event
    // inside ONE act(), which React batches into a single render — so they all
    // passed while the live transcript froze at its first entry. Real SSE
    // delivers one event per tick, which is what this reproduces: the shared
    // reducer mutates and returns the same object, so without a fresh identity
    // per dispatch React skips the re-render entirely.
    render(
      <AgentSessionView
        sessionId="sess-5"
        session={{
          id: 'sess-5',
          type: 'chat',
          status: 'running',
          createdAt: '2026-04-17T00:00:00.000Z',
          updatedAt: '2026-04-17T00:00:00.000Z',
          title: 'Streaming chat',
          messages: [],
        }}
      />,
    );
    await act(async () => {
      await Promise.resolve();
    });

    // One event per tick, exactly as EventSource delivers them.
    for (const [i, content] of ['FIRST-MSG', 'SECOND-MSG', 'THIRD-MSG'].entries()) {
      await act(async () => {
        pushEvent!({
          type: 'message_assistant',
          data: { content },
          timestamp: `2026-04-17T00:00:0${i + 1}.000Z`,
        });
      });
    }
    expect(screen.getByText(/FIRST-MSG/)).toBeTruthy();
    expect(screen.getByText(/SECOND-MSG/)).toBeTruthy();
    expect(screen.getByText(/THIRD-MSG/)).toBeTruthy();
  });

  it('keeps a streaming bubble growing as token deltas land in separate ticks', async () => {
    // The entry object is mutated in place (`bubble.content += delta`), so a
    // React.memo on it could never invalidate and the bubble froze on its
    // first delta.
    render(
      <AgentSessionView
        sessionId="sess-6"
        session={{
          id: 'sess-6',
          type: 'chat',
          status: 'running',
          createdAt: '2026-04-17T00:00:00.000Z',
          updatedAt: '2026-04-17T00:00:00.000Z',
          title: 'Token stream',
          messages: [],
        }}
      />,
    );
    await act(async () => {
      await Promise.resolve();
    });
    for (const delta of ['AAA-', 'BBB-', 'CCC']) {
      await act(async () => {
        pushEvent!({ type: 'token', data: { delta }, timestamp: '2026-04-17T00:00:01.000Z' });
      });
    }
    expect(screen.getByText(/AAA-BBB-CCC/)).toBeTruthy();
  });

  it('shows the user\u2019s message immediately, before the server echoes it', async () => {
    render(
      <React.StrictMode>
        <AgentSessionView
          sessionId="sess-7"
          session={{
            id: 'sess-7',
            type: 'chat',
            status: 'idle',
            createdAt: '2026-04-17T00:00:00.000Z',
            updatedAt: '2026-04-17T00:00:00.000Z',
            title: 'Echo chat',
            messages: [],
          }}
        />
      </React.StrictMode>,
    );
    await act(async () => {
      await Promise.resolve();
    });
    const input = screen.getByTestId('chat-input') as HTMLTextAreaElement;
    fireEvent.change(input, { target: { value: 'my question' } });
    await act(async () => {
      fireEvent.click(screen.getByTestId('send-button'));
    });
    // No message_user event has come back from the server yet.
    expect(screen.getAllByText(/my question/)).toHaveLength(1);
  });

  it('removes a pending optimistic message when the send request fails', async () => {
    sendSpy.mockRejectedValueOnce(new Error('network unavailable'));
    render(
      <AgentSessionView
        sessionId="sess-failed-send"
        session={{
          id: 'sess-failed-send',
          type: 'chat',
          status: 'idle',
          createdAt: '2026-04-17T00:00:00.000Z',
          updatedAt: '2026-04-17T00:00:00.000Z',
          title: 'Failed send',
          messages: [],
        }}
      />,
    );
    await act(async () => {
      await Promise.resolve();
    });
    fireEvent.change(screen.getByTestId('chat-input'), {
      target: { value: 'message that never reached the server' },
    });
    await act(async () => {
      fireEvent.click(screen.getByTestId('send-button'));
    });

    expect(screen.queryByText(/message that never reached the server/)).toBeNull();
    expect(screen.getByRole('alert').textContent).toContain('network unavailable');
  });

  it('attaches a picked image and sends it with the message', async () => {
    const view = render(
      <AgentSessionView
        sessionId="sess-attach"
        session={{
          id: 'sess-attach',
          type: 'chat',
          status: 'idle',
          createdAt: '2026-04-17T00:00:00.000Z',
          updatedAt: '2026-04-17T00:00:00.000Z',
          title: 'Attachment chat',
          messages: [],
        }}
      />,
    );
    await act(async () => {
      await Promise.resolve();
    });

    const fileInput = view.container.querySelector(
      'input[type="file"]',
    ) as HTMLInputElement;
    expect(fileInput).toBeTruthy();
    const file = new File([new Uint8Array([0x89, 0x50, 0x4e, 0x47])], 'pic.png', {
      type: 'image/png',
    });
    await act(async () => {
      fireEvent.change(fileInput, { target: { files: [file] } });
      // FileReader resolves its load event on a later task; poll briefly
      // rather than assuming a single macrotask is enough.
      for (let i = 0; i < 20 && !screen.queryByText('pic.png'); i++) {
        await new Promise((resolve) => setTimeout(resolve, 5));
      }
    });

    // The pending chip shows the file name and a remove control.
    expect(screen.getByText('pic.png')).toBeTruthy();
    expect(screen.getByTitle('Remove pic.png')).toBeTruthy();

    fireEvent.change(screen.getByTestId('chat-input'), {
      target: { value: 'look at this' },
    });
    await act(async () => {
      fireEvent.click(screen.getByTestId('send-button'));
    });

    const call = sendSpy.mock.calls[0] as unknown as [
      string,
      string,
      Array<{ data: string; mimeType: string; name?: string }>,
    ];
    expect(call[0]).toBe('sess-attach');
    expect(call[1]).toBe('look at this');
    expect(call[2]).toHaveLength(1);
    expect(call[2][0]).toMatchObject({ mimeType: 'image/png', name: 'pic.png' });
    expect(call[2][0].data.length).toBeGreaterThan(0);

    // Cleared after a successful send, and the optimistic echo carries the
    // image into the transcript as a real <img> (not Markdown).
    expect(screen.queryByTitle('Remove pic.png')).toBeNull();
    expect((screen.getByAltText('pic.png') as HTMLImageElement).getAttribute('src')).toBe(
      `data:image/png;base64,${call[2][0].data}`,
    );
  });

  it('caps attachments at 10 files with a visible error', async () => {
    const view = render(
      <AgentSessionView
        sessionId="sess-cap"
        session={{
          id: 'sess-cap',
          type: 'chat',
          status: 'idle',
          createdAt: '2026-04-17T00:00:00.000Z',
          updatedAt: '2026-04-17T00:00:00.000Z',
          title: 'Cap chat',
          messages: [],
        }}
      />,
    );
    await act(async () => {
      await Promise.resolve();
    });

    const fileInput = view.container.querySelector(
      'input[type="file"]',
    ) as HTMLInputElement;
    const files = Array.from(
      { length: 11 },
      (_, i) => new File([new Uint8Array([i])], `f${i}.png`, { type: 'image/png' }),
    );
    await act(async () => {
      fireEvent.change(fileInput, { target: { files } });
      for (let i = 0; i < 20 && screen.queryAllByTitle(/^Remove f/).length < 10; i++) {
        await new Promise((resolve) => setTimeout(resolve, 5));
      }
    });

    expect(screen.getByText('Up to 10 files per message.')).toBeTruthy();
    expect(screen.getAllByTitle(/^Remove f/)).toHaveLength(10);
  });

  it('settles the optimistic echo against the server message_user event without doubling', async () => {
    // The trap the shared reducer guards: the echo carries the SAME
    // attachments the server event will, so settlement matches on content
    // AND attachment counts. A mismatch would leave the echo pending and
    // push a second bubble for the same message.
    const view = render(
      <AgentSessionView
        sessionId="sess-settle"
        session={{
          id: 'sess-settle',
          type: 'chat',
          status: 'idle',
          createdAt: '2026-04-17T00:00:00.000Z',
          updatedAt: '2026-04-17T00:00:00.000Z',
          title: 'Settle chat',
          messages: [],
        }}
      />,
    );
    await act(async () => {
      await Promise.resolve();
    });

    const fileInput = view.container.querySelector(
      'input[type="file"]',
    ) as HTMLInputElement;
    await act(async () => {
      fireEvent.change(fileInput, {
        target: { files: [new File([new Uint8Array([9, 9])], 'echo.png', { type: 'image/png' })] },
      });
      for (let i = 0; i < 20 && !screen.queryByText('echo.png'); i++) {
        await new Promise((resolve) => setTimeout(resolve, 5));
      }
    });
    fireEvent.change(screen.getByTestId('chat-input'), {
      target: { value: 'same caption' },
    });
    await act(async () => {
      fireEvent.click(screen.getByTestId('send-button'));
    });
    const sent = sendSpy.mock.calls[0] as unknown as [
      string,
      string,
      Array<{ data: string; mimeType: string; name?: string }>,
    ];

    await act(async () => {
      pushEvent!({
        type: 'message_user',
        data: {
          content: 'same caption',
          images: [{ data: sent[2][0].data, mimeType: 'image/png', name: 'echo.png' }],
        },
        timestamp: '2026-04-17T00:00:03.000Z',
      });
    });

    expect(screen.getAllByTestId('msg-user')).toHaveLength(1);
    expect(screen.getAllByAltText('echo.png')).toHaveLength(1);
  });

  it('renders attached images and audio from a message_user event', async () => {
    render(
      <AgentSessionView
        sessionId="sess-render-attach"
        session={{
          id: 'sess-render-attach',
          type: 'chat',
          status: 'idle',
          createdAt: '2026-04-17T00:00:00.000Z',
          updatedAt: '2026-04-17T00:00:00.000Z',
          title: 'Render attachments',
          messages: [],
        }}
      />,
    );
    await act(async () => {
      await Promise.resolve();
    });

    await act(async () => {
      pushEvent!({
        type: 'message_user',
        data: {
          content: 'see this',
          images: [{ data: 'iVBORw==', mimeType: 'image/png', name: 'pic.png' }],
          audio: [{ data: 'AAAA', mimeType: 'audio/wav', name: 'clip.wav' }],
        },
        timestamp: '2026-04-17T00:00:02.000Z',
      });
    });

    const img = screen.getByAltText('pic.png') as HTMLImageElement;
    expect(img.getAttribute('src')).toBe('data:image/png;base64,iVBORw==');
    expect(screen.getByText('clip.wav')).toBeTruthy();
  });

  it('renders a failed tool call\u2019s error text', async () => {
    // The shared model puts failures in `error`; ToolCallPanel reads `result`.
    render(
      <AgentSessionView
        sessionId="sess-8"
        session={{
          id: 'sess-8',
          type: 'chat',
          status: 'running',
          createdAt: '2026-04-17T00:00:00.000Z',
          updatedAt: '2026-04-17T00:00:00.000Z',
          title: 'Failing tool',
          messages: [],
        }}
      />,
    );
    await act(async () => {
      await Promise.resolve();
    });
    await act(async () => {
      pushEvent!({ type: 'tool_call', data: { id: 't1', name: 'fs_write' } });
    });
    await act(async () => {
      pushEvent!({
        type: 'tool_result',
        data: { id: 't1', name: 'fs_write', error: 'EACCES: permission denied' },
      });
    });
    // Ordinary tool panels render collapsed; open it the way a user would.
    await act(async () => {
      fireEvent.click(screen.getByText(/fs_write/));
    });
    expect(screen.getByText(/EACCES: permission denied/)).toBeTruthy();
  });

  it('renders each delegation to the same persona as its own group box', async () => {
    // End-to-end proof that the desktop transcript runs on the SHARED model:
    // per-run subagent boxes are a `session-view` behaviour, and before the
    // desktop was wired onto it this component could not render subagent
    // activity at all — its local reducer had no `subagent_*` handling.
    render(
      <AgentSessionView
        sessionId="sess-3"
        session={{
          id: 'sess-3',
          type: 'chat',
          status: 'running',
          createdAt: '2026-04-17T00:00:00.000Z',
          updatedAt: '2026-04-17T00:00:00.000Z',
          title: 'Delegating chat',
          messages: [],
        }}
      />,
    );
    await act(async () => {
      await Promise.resolve();
    });

    const push = (type: string, data: unknown) =>
      pushEvent!({ type, data, timestamp: '2026-04-17T00:00:01.000Z' });

    await act(async () => {
      // First delegation, which finishes.
      push('subagent_started', { personaId: 'researcher', personaName: 'Researcher' });
      push('subagent_tool_call', { personaId: 'researcher', id: 'a1', name: 'fetch_content' });
      push('subagent_finished', { personaId: 'researcher', ok: true, report: 'one' });
      // The orchestrator speaks, then delegates to the SAME persona again.
      push('message_assistant', { content: 'now the code study' });
      push('subagent_started', { personaId: 'researcher', personaName: 'Researcher' });
      push('subagent_tool_call', { personaId: 'researcher', id: 'b1', name: 'fs_read' });
    });

    const boxes = screen.getAllByTestId('group-box');
    expect(boxes.map((b) => b.getAttribute('data-group'))).toEqual([
      'researcher',
      'researcher~2',
    ]);
    // The second run's work is in the SECOND box, not folded into the first.
    expect(boxes[1].textContent).toContain('fs_read');
    expect(boxes[0].textContent).not.toContain('fs_read');
  });

  it("labels a subagent's tool call with its wfDescription, keeping the name in the hover", async () => {
    // The panel printed `call.name` alone, so a delegated Coder++ run read as
    // a column of `shell_exec` though every call carried a description.
    render(
      <AgentSessionView
        sessionId="sess-5"
        session={{
          id: 'sess-5',
          type: 'chat',
          status: 'running',
          createdAt: '2026-04-17T00:00:00.000Z',
          updatedAt: '2026-04-17T00:00:00.000Z',
          title: 'Delegating chat',
          messages: [],
        }}
      />,
    );
    await act(async () => {
      await Promise.resolve();
    });
    await act(async () => {
      pushEvent!({ type: 'subagent_started', data: { personaId: 'coder', personaName: 'Coder++' } });
      pushEvent!({
        type: 'subagent_tool_call',
        data: {
          personaId: 'coder',
          id: 'c1',
          name: 'shell_exec',
          arguments: { wfDescription: 'Rebuild llama-bench', command: 'cmake --build build' },
        },
      });
    });

    const label = screen.getByText('Rebuild llama-bench');
    expect(label.getAttribute('title')).toBe('shell_exec');
  });

  it('nests a sub-workflow\u2019s work in its own box via the group path', async () => {
    // The desktop used to thread sub-workflow detail into its triggering tool
    // call by hand (SubworkflowPanel). On the shared model the nesting rides on
    // each entry's group path instead, so this pins that the detail is still
    // reachable rather than silently dropped by the swap.
    render(
      <AgentSessionView
        sessionId="sess-4"
        session={{
          id: 'sess-4',
          type: 'chat',
          status: 'running',
          createdAt: '2026-04-17T00:00:00.000Z',
          updatedAt: '2026-04-17T00:00:00.000Z',
          title: 'Chat delegating to a workflow',
          messages: [],
        }}
      />,
    );
    await act(async () => {
      await Promise.resolve();
    });

    await act(async () => {
      pushEvent!({ type: 'tool_call', data: { id: 'w1', name: 'run_review_workflow' } });
      pushEvent!({ type: 'subworkflow_started', data: { workflowId: 'wf' } });
      pushEvent!({
        type: 'subworkflow_transition',
        data: { fromState: 'plan', toState: 'code' },
      });
      pushEvent!({
        type: 'subworkflow_agent_message',
        data: { source: 'coder', content: 'patching the file' },
      });
    });

    const boxes = screen.getAllByTestId('group-box');
    const keys = boxes.map((b) => b.getAttribute('data-group'));
    expect(keys).toContain('subworkflow');
    expect(keys).toContain('subworkflow/code');
    expect(screen.getByText(/patching the file/)).toBeTruthy();
  });

  it('shows the human-input form when a human_input_required event arrives on a workflow session', async () => {
    render(
      <AgentSessionView
        sessionId="sess-wf"
        session={{
          id: 'sess-wf',
          type: 'workflow',
          status: 'running',
          createdAt: '2026-04-17T00:00:00.000Z',
          updatedAt: '2026-04-17T00:00:00.000Z',
          title: 'Test workflow',
          messages: [],
        }}
      />,
    );

    await act(async () => {
      await Promise.resolve();
    });
    expect(pushEvent).not.toBeNull();

    await act(async () => {
      pushEvent!({
        type: 'human_input_required',
        data: {
          prompt: 'Approve the plan?',
          options: [
            { name: 'approve', label: 'Approve' },
            { name: 'reject', label: 'Reject' },
          ],
        },
      });
    });

    expect(screen.getAllByText('Approve the plan?')).toHaveLength(2);
    expect(screen.getByText('Approve')).toBeTruthy();
    expect(screen.getByText('Reject')).toBeTruthy();
  });
});
