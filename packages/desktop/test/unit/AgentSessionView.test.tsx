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
const cancelQueuedSpy = vi.fn(async (..._args: unknown[]) => undefined);
const listReflectionsSpy = vi.fn(async (_id: string): Promise<Array<{ id: string; title: string; status: string; updatedAt: string; createdAt: string }>> => []);
const reflectSpy = vi.fn(async (_id: string) => 'refl-1');
const earlierSpy = vi.fn(async (..._args: unknown[]): Promise<{ events: Array<{ seq: number; event: { type: string; data: unknown } }>; fromSeq: number; more: boolean }> => ({ events: [], fromSeq: 1, more: false }));
const deleteSpy = vi.fn(async (..._args: unknown[]) => undefined);
const switchConnectionSpy = vi.fn(async (..._args: unknown[]): Promise<{ ok: true; connectionId: string; model?: string; effort?: string; continued: boolean }> => ({ ok: true, connectionId: 'cc', model: 'haiku', effort: 'low', continued: false }));
const getSpy = vi.fn((..._args: unknown[]): unknown => undefined);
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
    delivery?: string,
  ) =>
    delivery !== undefined
      ? sendSpy(id, content, attachments, options, delivery)
      : attachments === undefined && options === undefined
        ? sendSpy(id, content)
        : sendSpy(id, content, attachments, options),
  cancelQueuedMessage: (id: string, queueId: string) => cancelQueuedSpy(id, queueId),
  getEarlierEvents: (...args: unknown[]) => earlierSpy(...args),
  listReflections: (id: string) => listReflectionsSpy(id),
  reflectOnSession: (id: string) => reflectSpy(id),
  listFollowups: async () => [],
  followupSession: async () => 'followup-1',
  getDefaultConnectionId: async () => null,
  provideSessionInput: (id: string, option: string | string[], params?: Record<string, unknown>) =>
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
  getConnections: async () => [],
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
import { act, cleanup, fireEvent, render, screen, waitFor, within } from '@testing-library/react';

import AgentSessionView from '../../src/components/AgentSessionView';
import { TODO_PANEL_STORAGE_KEY } from '../../src/hooks/useTodoPanel';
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
  cancelQueuedSpy.mockClear();
  earlierSpy.mockClear();
  provideSpy.mockClear();
  getSpy.mockReset();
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

  it('keeps the dashboard coordinator header compact after a delegation appears', async () => {
    localStorage.setItem(TODO_PANEL_STORAGE_KEY, 'open');
    const restart = vi.fn();
    render(<AgentSessionView sessionId="files-chat" session={folderSession({ coordinator: true })} dashboardChat={{ restart, restarting: false }} />);
    const restartButton = await screen.findByRole('button', { name: 'Restart chat' });
    await act(async () => {
      pushEvent!({ type: 'subagent_started', data: { runId: 'run-1', personaId: 'coder', personaName: 'Coder' } });
    });
    expect(screen.getByRole('button', { name: 'Change Connection' })).toBeTruthy();
    expect(screen.queryByRole('button', { name: /outline|todo|deliverables|goal|delete/i })).toBeNull();
    expect(screen.queryByRole('complementary', { name: /todo list/i })).toBeNull();
    expect(deliverablesSpy).not.toHaveBeenCalled();
    fireEvent.click(restartButton);
    expect(restart).toHaveBeenCalledOnce();
  });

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

    // An idle chat ignores how; a chat that turned busy unseen queues it rather than refusing it.
    expect(sendSpy).toHaveBeenCalledWith('sess-1', 'ping', undefined, undefined, 'queue');
  });

  it("asks for an outline, opens a closed run on demand, and reads a cut result whole", async () => {
    const { subscribeSession } = await import('../../src/lib/api');
    render(<AgentSessionView sessionId="sess-1" session={{
      id: 'sess-1', type: 'chat', status: 'idle', createdAt: '2026-10-25T00:00:00.000Z', updatedAt: '2026-10-25T00:00:00.000Z', title: 'Outline', messages: [],
    }} />);
    await act(async () => { await Promise.resolve(); });
    expect((subscribeSession as unknown as { mock: { calls: unknown[][] } }).mock.calls.at(-1)?.[3]).toEqual({ outline: true, window: 6, windowEvents: 2000 });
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

    expect(screen.queryByTestId('msg-user')).toBeNull();
    expect(screen.getByRole('alert').textContent).toContain('network unavailable');
    // The draft comes back for a retry.
    expect((screen.getByTestId('chat-input') as HTMLTextAreaElement).value).toBe('message that never reached the server');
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

  it('counts files still being read, and refuses a type or size the server would refuse', async () => {
    const view = render(
      <AgentSessionView
        sessionId="sess-cap2"
        session={{
          id: 'sess-cap2', type: 'chat', status: 'idle',
          createdAt: '2026-04-17T00:00:00.000Z', updatedAt: '2026-04-17T00:00:00.000Z', title: 'Cap chat', messages: [],
        }}
      />,
    );
    await act(async () => { await Promise.resolve(); });
    const fileInput = view.container.querySelector('input[type="file"]') as HTMLInputElement;
    const pngs = (from: number) => Array.from({ length: 6 }, (_, i) => new File([new Uint8Array([i])], `f${from + i}.png`, { type: 'image/png' }));
    const huge = new File([new Uint8Array([1])], 'huge.png', { type: 'image/png' });
    Object.defineProperty(huge, 'size', { value: 9 * 1024 * 1024 });
    const heic = new File([new Uint8Array([1])], 'photo.heic', { type: 'image/heic' });
    await act(async () => {
      // Two drops before either has been read.
      fireEvent.change(fileInput, { target: { files: pngs(0) } });
      fireEvent.change(fileInput, { target: { files: [...pngs(6), huge, heic] } });
      for (let i = 0; i < 20 && screen.queryAllByTitle(/^Remove f/).length < 10; i++) {
        await new Promise((resolve) => setTimeout(resolve, 5));
      }
    });
    expect(screen.getAllByTitle(/^Remove f/)).toHaveLength(10);
    const error = screen.getByText(/Up to 10 files per message\./).textContent ?? '';
    expect(error).toContain('huge.png is larger than 8 MB.');
    expect(error).toContain('photo.heic: image/heic is not accepted.');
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

  it("sends a question's parameters as their types, and says which one is missing or cannot be read", async () => {
    render(<AgentSessionView sessionId="sess-p" session={{
      id: 'sess-p', type: 'workflow', status: 'waiting-input',
      createdAt: '2026-11-26T00:00:00.000Z', updatedAt: '2026-11-26T00:00:00.000Z', title: 'Params', messages: [],
    }} />);
    await act(async () => { await Promise.resolve(); });
    await act(async () => {
      pushEvent!({ type: 'human_input_required', data: {
        prompt: 'How many rounds?',
        options: [{ name: 'go', label: 'Go', requiredParams: [
          { name: 'rounds', label: 'Rounds', type: 'number', required: true },
          { name: 'angles', label: 'Angles', type: 'array' },
        ] }],
      } });
    });
    fireEvent.click(screen.getByText('Go'));
    fireEvent.click(screen.getByText('Submit'));
    expect(screen.getByRole('alert').textContent).toBe('Fill in Rounds.');
    fireEvent.change(screen.getByLabelText('Rounds'), { target: { value: '3' } });
    fireEvent.change(screen.getByLabelText('Angles'), { target: { value: '[' } });
    fireEvent.click(screen.getByText('Submit'));
    expect(screen.getByRole('alert').textContent).toMatch(/^Workflow parameter 'Angles' must be valid JSON \(array\)/);
    expect(provideSpy).not.toHaveBeenCalled();
    fireEvent.change(screen.getByLabelText('Angles'), { target: { value: '["cost"]' } });
    await act(async () => { fireEvent.click(screen.getByText('Submit')); });
    expect(provideSpy).toHaveBeenCalledWith('sess-p', 'go', { rounds: 3, angles: ['cost'] });
  });

  it('shows the next question when it arrives before the answer request returns', async () => {
    render(
      <AgentSessionView
        sessionId="sess-cc"
        session={{
          id: 'sess-cc', type: 'chat', status: 'running',
          createdAt: '2026-11-26T00:00:00.000Z', updatedAt: '2026-11-26T00:00:00.000Z',
          title: 'Several questions', messages: [],
        }}
      />,
    );
    await act(async () => { await Promise.resolve(); });
    const question = (prompt: string) => ({
      type: 'human_input_required',
      data: { executionId: 'sess-cc', prompt, options: [{ name: 'o0', label: 'Yes' }, { name: 'o1', label: 'No' }] },
    });
    await act(async () => { pushEvent!(question('First question?')); });
    expect(screen.getAllByText('First question?').length).toBeGreaterThan(0);

    // The server settles the first answer and asks the second question on the
    // stream before the POST that carried the answer has returned.
    provideSpy.mockImplementationOnce(async () => {
      pushEvent!({ type: 'human_input_received', data: {} });
      pushEvent!(question('Second question?'));
      return undefined;
    });
    await act(async () => { fireEvent.click(screen.getAllByText('Yes')[0]); });

    expect(provideSpy).toHaveBeenCalledWith('sess-cc', 'o0', undefined);
    expect(screen.getAllByText('Second question?').length).toBeGreaterThan(0);
    expect(screen.getAllByText('Yes').length).toBeGreaterThan(0);
  });
});

describe('AgentSessionView: a question that takes several options', () => {
  it('shows checkboxes, holds Submit until one is ticked and answers with every ticked option', async () => {
    render(
      <AgentSessionView
        sessionId="sess-multi"
        session={{
          id: 'sess-multi', type: 'chat', status: 'running',
          createdAt: '2026-12-03T00:00:00.000Z', updatedAt: '2026-12-03T00:00:00.000Z',
          title: 'Several choices', messages: [],
        }}
      />,
    );
    await act(async () => { await Promise.resolve(); });
    await act(async () => {
      pushEvent!({
        type: 'human_input_required',
        data: {
          executionId: 'sess-multi', prompt: 'Which checks?', multiple: true,
          options: [{ name: 'o0', label: 'lint' }, { name: 'o1', label: 'types' }, { name: 'o2', label: 'tests' }],
        },
      });
    });
    const box = (name: string) => screen.getAllByRole('checkbox', { name: new RegExp(name) })[0];
    const submit = () => screen.getAllByRole('button', { name: /^Submit/ })[0] as HTMLButtonElement;
    expect(submit().disabled).toBe(true);

    // Ticked out of order and one ticked twice: the answer keeps the listed order.
    fireEvent.click(box('tests'));
    fireEvent.click(box('lint'));
    fireEvent.click(box('types'));
    fireEvent.click(box('types'));
    expect(box('tests').getAttribute('aria-checked')).toBe('true');
    expect(box('types').getAttribute('aria-checked')).toBe('false');
    expect(provideSpy).not.toHaveBeenCalled();
    await act(async () => { fireEvent.click(submit()); });
    expect(provideSpy).toHaveBeenCalledWith('sess-multi', ['o0', 'o2'], undefined);
  });
});

describe('AgentSessionView: messages to a busy chat', () => {
  const runningChat = {
    id: 'sess-q', type: 'chat' as const, status: 'running' as const,
    createdAt: '2026-11-24T00:00:00.000Z', updatedAt: '2026-11-24T00:00:00.000Z', title: 'Busy chat', messages: [],
  };
  const type = (value: string) => fireEvent.change(screen.getByTestId('chat-input'), { target: { value } });

  it('queues by default, steers one message when switched, and shows what waits', async () => {
    render(<AgentSessionView sessionId="sess-q" session={runningChat} />);
    await act(async () => { await Promise.resolve(); });

    // The composer stays open beside Stop.
    expect((screen.getByTestId('chat-input') as HTMLTextAreaElement).disabled).toBe(false);
    expect(screen.getByTestId('stop-button')).toBeTruthy();
    const toggle = screen.getByTestId('steer-toggle');
    expect(toggle.getAttribute('aria-pressed')).toBe('false');
    expect(screen.getByTestId('send-button').textContent).toBe('Queue');
    expect(screen.getByText('Ctrl/Cmd+Enter to queue')).toBeTruthy();

    type('also check the tests');
    await act(async () => { fireEvent.click(screen.getByTestId('send-button')); });
    expect(sendSpy).toHaveBeenLastCalledWith('sess-q', 'also check the tests', undefined, undefined, 'queue');
    // No echo: the strip shows it until it is delivered.
    expect(screen.queryByTestId('msg-user')).toBeNull();

    fireEvent.click(toggle);
    expect(toggle.getAttribute('aria-pressed')).toBe('true');
    expect(screen.getByTestId('send-button').textContent).toBe('Steer');
    expect(screen.getByText('Ctrl/Cmd+Enter to steer')).toBeTruthy();
    type('use the new API');
    await act(async () => {
      fireEvent.keyDown(screen.getByTestId('chat-input'), { key: 'Enter', ctrlKey: true });
    });
    expect(sendSpy).toHaveBeenLastCalledWith('sess-q', 'use the new API', undefined, undefined, 'steer');
    // One steered message, then back to the queue.
    expect(screen.getByTestId('steer-toggle').getAttribute('aria-pressed')).toBe('false');
    expect(screen.getByTestId('send-button').textContent).toBe('Queue');

    await act(async () => {
      pushEvent!({ type: 'message_queued', data: { id: 'q1', content: 'also check the tests', mode: 'queue', at: '2026-11-24T00:00:01Z' }, seq: 1 });
      pushEvent!({ type: 'message_queued', data: { id: 'q2', content: 'use the new API', mode: 'steer', at: '2026-11-24T00:00:02Z', from: 'reflection', cancellable: false }, seq: 2 });
    });
    const items = screen.getAllByTestId('queued-item');
    expect(items.map((i) => i.textContent)).toEqual([
      expect.stringContaining('queuedalso check the tests'),
      expect.stringContaining('steerfrom Reflection chatuse the new API'),
    ]);
    // Claude Code holds a message it was given: nothing to take back.
    expect(items[1].querySelector('button')).toBeNull();

    await act(async () => { fireEvent.click(screen.getByRole('button', { name: 'Take back: also check the tests' })); });
    expect(cancelQueuedSpy).toHaveBeenCalledWith('sess-q', 'q1');

    await act(async () => {
      pushEvent!({ type: 'message_unqueued', data: { id: 'q1', reason: 'cancelled', content: 'also check the tests' }, seq: 3 });
      pushEvent!({ type: 'message_user', data: { content: 'use the new API', queueId: 'q2', delivery: 'steer', from: 'reflection' }, timestamp: '2026-11-24T00:00:03Z', seq: 4 });
    });
    expect(screen.queryByTestId('queued-strip')).toBeNull();
    const delivered = screen.getByTestId('msg-user');
    expect(delivered.textContent).toContain('use the new API');
    expect(within(delivered).getByTestId('msg-delivery').textContent).toBe('from Reflection chatsteered in');
  });

  it('names the sending session on a queued and a delivered message, and never says You', async () => {
    render(<AgentSessionView sessionId="sess-q" session={runningChat} />);
    await act(async () => { await Promise.resolve(); });
    await act(async () => {
      pushEvent!({ type: 'message_queued', data: { id: 'q7', content: 'the parser fix landed', mode: 'queue', at: '2026-11-24T00:00:01Z', from: 'session', fromSessionId: 'sess-sender', hops: 1 }, seq: 1 });
    });
    const item = screen.getByTestId('queued-item');
    expect(item.textContent).toContain('sess-sender');
    expect(item.textContent).not.toMatch(/\byou\b/i);

    await act(async () => {
      pushEvent!({ type: 'message_user', data: { content: 'the parser fix landed', queueId: 'q7', delivery: 'queue', from: 'session', fromSessionId: 'sess-sender', hops: 1 }, timestamp: '2026-11-24T00:00:03Z', seq: 2 });
    });
    const delivered = screen.getByTestId('msg-user');
    expect(within(delivered).getByTestId('msg-delivery').textContent).toContain('sess-sender');
    expect(within(delivered).getByTestId('msg-delivery').textContent).not.toMatch(/\byou\b/i);
  });

  it('renders a followup\'s handoff note as markdown, not as an italic status line', async () => {
    render(<AgentSessionView sessionId="sess-q" session={runningChat} />);
    await act(async () => { await Promise.resolve(); });
    await act(async () => {
      pushEvent!({ type: 'notice', data: { level: 'info', markdown: true, message: 'Handoff note from OpenAI:\n\n## Goal\n\n- one' }, timestamp: '2026-11-24T00:00:05Z', seq: 1 });
    });
    const note = screen.getByTestId('msg-notice-info');
    expect(note.querySelector('h2')?.textContent).toBe('Goal');
    expect(note.querySelector('li')?.textContent).toBe('one');
  });

  it('marks a message delivered from the queue', async () => {
    render(<AgentSessionView sessionId="sess-q" session={runningChat} />);
    await act(async () => { await Promise.resolve(); });
    await act(async () => {
      pushEvent!({ type: 'message_user', data: { content: 'next please', queueId: 'q9', delivery: 'queue' }, timestamp: '2026-11-24T00:00:05Z', seq: 1 });
      pushEvent!({ type: 'message_user', data: { content: 'typed when idle' }, timestamp: '2026-11-24T00:00:06Z', seq: 2 });
    });
    const [queued, plain] = screen.getAllByTestId('msg-user');
    expect(within(queued).getByTestId('msg-delivery').textContent).toBe('sent from queue');
    expect(within(plain).queryByTestId('msg-delivery')).toBeNull();
  });

  it('keeps the draft and reports why when the server refuses a queued message', async () => {
    sendSpy.mockRejectedValueOnce(new Error('Session is busy or awaiting input.'));
    render(<AgentSessionView sessionId="sess-q" session={runningChat} />);
    await act(async () => { await Promise.resolve(); });
    type('later');
    await act(async () => { fireEvent.click(screen.getByTestId('send-button')); });
    expect(screen.getByRole('alert').textContent).toContain('Session is busy');
    expect((screen.getByTestId('chat-input') as HTMLTextAreaElement).value).toBe('later');
  });

  it('locks an iterative workflow’s composer while it runs, with no way to steer', async () => {
    render(<AgentSessionView sessionId="sess-it" session={{
      id: 'sess-it', type: 'workflow', status: 'waiting-input', awaitingInput: true,
      createdAt: '2026-11-24T00:00:00.000Z', updatedAt: '2026-11-24T00:00:00.000Z', title: 'Iterate', messages: [],
      metadata: { iterative: true },
    }} />);
    await act(async () => { await Promise.resolve(); });
    type('next iteration');
    await act(async () => { fireEvent.click(screen.getByTestId('send-button')); });
    expect(sendSpy).toHaveBeenLastCalledWith('sess-it', 'next iteration');
    expect((screen.getByTestId('chat-input') as HTMLTextAreaElement).disabled).toBe(true);
    expect(screen.queryByTestId('steer-toggle')).toBeNull();
    expect(screen.getByTestId('stop-button')).toBeTruthy();
  });
});

describe('AgentSessionView: opened at a window', () => {
  const chat = {
    id: 'sess-w', type: 'chat' as const, status: 'idle' as const, createdAt: '2026-11-24T00:00:00.000Z', updatedAt: '2026-11-24T00:00:00.000Z',
    title: 'Long chat', messages: [],
  };
  const user = (seq: number, content: string) => ({ type: 'message_user', data: { content }, timestamp: `2026-11-24T10:${String(seq).padStart(2, '0')}:00.000Z`, seq });
  const texts = () => screen.getAllByTestId(/^msg-(user|assistant)$/).map((n) => n.textContent?.trim());
  /** The server's order: the window marker, the replayed turns, then the end of the replay. */
  const replayAtWindow = async (...events: Array<Record<string, unknown>>) => {
    const { subscribeSession } = await import('../../src/lib/api');
    vi.mocked(subscribeSession).mockImplementationOnce(async (_id, onEvent) => {
      pushEvent = onEvent as typeof pushEvent;
      for (const event of [{ type: 'replay_window', data: { fromSeq: 40 } }, ...events, { type: 'replay_complete', data: {} }]) {
        onEvent(event as never);
      }
      return () => { pushEvent = null; };
    });
  };

  it('loads the turns before the window on request, keeping order and a live event that came meanwhile', async () => {
    let resolvePage: (page: Awaited<ReturnType<typeof earlierSpy>>) => void = () => {};
    earlierSpy.mockImplementationOnce(() => new Promise((resolve) => { resolvePage = resolve; }));
    await replayAtWindow(user(40, 'latest question'), { type: 'message_assistant', data: { content: 'latest answer' }, seq: 41 });
    render(<AgentSessionView sessionId="sess-w" session={chat} />);
    await act(async () => { await Promise.resolve(); });
    expect(texts()).toEqual(['latest question', 'latest answer']);

    await act(async () => { fireEvent.click(screen.getByRole('button', { name: 'Earlier messages not loaded — Load earlier' })); });
    expect(earlierSpy).toHaveBeenCalledWith('sess-w', 40, 10);
    expect(screen.getByRole('status').textContent).toBe('Loading earlier messages…');
    // The agent goes on while the page loads.
    await act(async () => { pushEvent!(user(42, 'live follow-up')); });

    await act(async () => {
      resolvePage({ events: [{ seq: 12, event: user(12, 'older question') }, { seq: 13, event: { type: 'message_assistant', data: { content: 'older answer' } } }], fromSeq: 12, more: true });
    });
    expect(texts()).toEqual(['older question', 'older answer', 'latest question', 'latest answer', 'live follow-up']);
    // More is stored before it.
    expect(screen.getByRole('button', { name: 'Earlier messages not loaded — Load earlier' })).toBeTruthy();

    earlierSpy.mockResolvedValueOnce({ events: [{ seq: 1, event: user(1, 'first question') }], fromSeq: 1, more: false });
    await act(async () => { fireEvent.click(screen.getByRole('button', { name: 'Earlier messages not loaded — Load earlier' })); });
    expect(earlierSpy).toHaveBeenLastCalledWith('sess-w', 12, 10);
    expect(texts()[0]).toBe('first question');
    expect(screen.queryByTestId('load-earlier')).toBeNull();
  });

  it('says why the earlier turns could not be loaded, and retries', async () => {
    earlierSpy.mockRejectedValueOnce(new Error('HTTP 502'));
    await replayAtWindow(user(40, 'latest question'));
    render(<AgentSessionView sessionId="sess-w" session={chat} />);
    await act(async () => { await Promise.resolve(); });
    await act(async () => { fireEvent.click(screen.getByRole('button', { name: 'Earlier messages not loaded — Load earlier' })); });
    expect(within(screen.getByTestId('load-earlier')).getByRole('alert').textContent).toBe('Could not load earlier messages: HTTP 502');
    await act(async () => { fireEvent.click(screen.getByRole('button', { name: 'Retry' })); });
    expect(earlierSpy).toHaveBeenCalledTimes(2);
    expect(screen.queryByTestId('load-earlier')).toBeNull();
  });
});

describe('AgentSessionView: reflection', () => {
  const chat = (id: string, metadata: Record<string, unknown> = {}, type: 'chat' | 'workflow' = 'chat') => ({
    id, type, status: 'idle' as const, createdAt: '2026-11-24T00:00:00.000Z', updatedAt: '2026-11-24T00:00:00.000Z',
    title: id, messages: [], metadata,
  });
  afterEach(() => {
    listReflectionsSpy.mockReset().mockResolvedValue([]);
    reflectSpy.mockClear();
  });

  it('opens a reflection on a chat and shows how many it has', async () => {
    const open = vi.fn();
    render(<AgentSessionView sessionId="target" session={chat('target')} onOpenSession={open} />);
    await act(async () => { await Promise.resolve(); });
    expect(listReflectionsSpy).toHaveBeenCalledWith('target');
    await act(async () => { fireEvent.click(screen.getByTestId('reflect-button')); });
    expect(reflectSpy).toHaveBeenCalledWith('target');
    expect(open).toHaveBeenCalledWith('refl-1');
    cleanup();

    listReflectionsSpy.mockResolvedValue([{ id: 'r1', title: 'Reflection: target', status: 'idle', updatedAt: '', createdAt: '' }]);
    render(<AgentSessionView sessionId="target" session={chat('target')} onOpenSession={open} />);
    expect(await screen.findByRole('button', { name: 'Reflections (1)' })).toBeTruthy();
  });

  it('offers Reflect on a workflow run too', async () => {
    render(<AgentSessionView sessionId="wf" session={chat('wf', {}, 'workflow')} />);
    await act(async () => { await Promise.resolve(); });
    expect(screen.getByTestId('reflect-button')).toBeTruthy();
  });

  it('marks a reflection chat and links the session it reflects on', async () => {
    const open = vi.fn();
    render(<AgentSessionView sessionId="mirror" session={chat('mirror', { reflectionOf: { id: 'target', title: 'Parser refactor' } })} onOpenSession={open} />);
    await act(async () => { await Promise.resolve(); });
    expect(screen.getByTestId('reflection-badge').textContent).toContain('Reflection');
    expect(screen.getByTestId('reflection-banner').textContent).toBe('Reflection onParser refactor');
    // No reflection on a reflection.
    expect(screen.queryByTestId('reflect-button')).toBeNull();
    fireEvent.click(screen.getByRole('link', { name: 'Parser refactor' }));
    expect(open).toHaveBeenCalledWith('target');
  });
});

describe("AgentSessionView: the session's state comes from the shared model", () => {
  const chat = (over: Record<string, unknown> = {}) => ({
    id: 'sess-s', type: 'chat' as const, status: 'idle' as const,
    createdAt: '2026-11-26T00:00:00.000Z', updatedAt: '2026-11-26T00:00:00.000Z', title: 'State', messages: [],
    ...over,
  });
  const push = async (...events: Array<{ type: string; data: unknown; seq?: number }>) => {
    await act(async () => { for (const event of events) pushEvent!(event); });
  };
  const badge = () => screen.getByText(/^(idle|running|waiting-input|completed|interrupted|error)$/);

  it('a Claude Code run that fails or is stopped reads as failed or stopped, not completed', async () => {
    render(<AgentSessionView sessionId="sess-s" session={chat({ status: 'running', metadata: { externalProvider: 'claude-code' } })} />);
    await act(async () => { await Promise.resolve(); });
    expect(badge().textContent).toBe('running');
    await push({ type: 'error', data: { error: 'The CLI exited' } }, { type: 'done', data: { status: 'error' } });
    expect(badge().textContent).toBe('error');
    await push({ type: 'session_status', data: { status: 'running' } }, { type: 'done', data: { status: 'interrupted' } });
    expect(badge().textContent).toBe('interrupted');
  });

  it('a native chat is running from its first token, so a move offers to carry the turn over', async () => {
    render(<AgentSessionView sessionId="sess-s" session={chat({ metadata: { connectionId: 'a' } })} />);
    await act(async () => { await Promise.resolve(); });
    await push({ type: 'message_user', data: { content: 'go' } }, { type: 'token', data: { delta: 'Work' } });
    fireEvent.click(screen.getByRole('button', { name: 'Change Connection' }));
    expect(await screen.findByText('Its running turn is stopped, and it carries on on the new connection.')).toBeTruthy();
    await push({ type: 'message_assistant', data: { content: 'Working' } }, { type: 'done', data: { status: 'idle' } });
    expect(screen.queryByText('Its running turn is stopped, and it carries on on the new connection.')).toBeNull();
  });

  it("looks up the chat's deliverables again at the end of every turn", async () => {
    render(<AgentSessionView sessionId="sess-s" session={chat({ metadata: { projectDirectory: '/work/project' } })} />);
    await screen.findByRole('button', { name: 'Deliverables (2)' });
    const calls = deliverablesSpy.mock.calls.length;
    for (const turn of [1, 2]) {
      await push({ type: 'message_user', data: { content: `turn ${turn}` } }, { type: 'token', data: { delta: 'ok' } });
      await push({ type: 'message_assistant', data: { content: 'ok' } }, { type: 'done', data: { status: 'idle' } });
      await waitFor(() => expect(deliverablesSpy).toHaveBeenCalledTimes(calls + turn));
    }
  });

  it('drops a question the replayed log left open when the server says nobody is waiting', async () => {
    render(<AgentSessionView sessionId="sess-s" session={chat()} />);
    await act(async () => { await Promise.resolve(); });
    await push({ type: 'human_input_required', data: { prompt: 'Run the tests?', options: [{ name: 'yes', label: 'Yes' }] } });
    expect(screen.getByText('Run the tests?')).toBeTruthy();
    expect(screen.queryByTestId('chat-input')).toBeNull();
    await push({ type: 'replay_complete', data: { status: 'idle' } });
    expect(screen.queryByText('Run the tests?')).toBeNull();
    expect(screen.getByTestId('chat-input')).toBeTruthy();
  });

  it("takes the goal the end of the replay reports, over the snapshot's", async () => {
    render(<AgentSessionView sessionId="sess-s" session={chat()} />);
    await act(async () => { await Promise.resolve(); });
    expect(screen.getByRole('button', { name: /Set goal/ })).toBeTruthy();
    await push({ type: 'replay_complete', data: { status: 'idle', goal: { text: 'Ship it', state: 'paused', setAt: '', updatedAt: '', reminders: 0, idleReminders: 0 } } });
    expect(screen.getByRole('button', { name: /Goal · paused/ })).toBeTruthy();
  });

  it.each([['claude-code', true], ['codex', true], ['antigravity', false], ['mistral-agents', true]] as const)('a %s chat offers a goal: %s', async (externalProvider, offered) => {
    render(<AgentSessionView sessionId="sess-s" session={chat({ metadata: { externalProvider } })} />);
    await act(async () => { await Promise.resolve(); });
    expect(!!screen.queryByRole('button', { name: /Set goal/ })).toBe(offered);
    // The badge names the agent itself, never Claude Code by default.
    const names = { 'claude-code': 'Claude Code', codex: 'Codex', antigravity: 'Antigravity', 'mistral-agents': 'Mistral Agents' };
    expect(screen.getAllByText(names[externalProvider]).length).toBeGreaterThan(0);
    if (externalProvider !== 'claude-code') expect(screen.queryByText('Claude Code')).toBeNull();
  });

  it('shows the token count the shared model holds, in the header and the inspector', async () => {
    render(<AgentSessionView sessionId="sess-s" session={chat({ type: 'workflow', status: 'running' })} />);
    await act(async () => { await Promise.resolve(); });
    await push({ type: 'token_usage_updated', data: { usage: { inputTokens: 70, outputTokens: 10, totalTokens: 80 }, maxContextSize: 100 } });
    expect(screen.getAllByText('80 / 100 tk (80%)')).toHaveLength(2);
    await push({ type: 'token_usage_updated', data: { kind: 'calibration_sample', usage: { totalTokens: 5 } } });
    expect(screen.getAllByText('80 / 100 tk (80%)')).toHaveLength(2);
  });

  it("a finished workflow's output is offered from the stream, and from the snapshot of one that had finished", async () => {
    const payload = JSON.stringify({ __output: { report: 'ready' }, __successMessage: 'Report written.' });
    render(<AgentSessionView sessionId="sess-s" session={chat({ type: 'workflow', status: 'running' })} />);
    await act(async () => { await Promise.resolve(); });
    expect(screen.queryByText('Report written.')).toBeNull();
    await push({ type: 'workflow_completed', data: { result: { content: payload } } });
    expect(screen.getByText('Report written.')).toBeTruthy();
    expect(badge().textContent).toBe('completed');
    cleanup();

    render(<AgentSessionView sessionId="sess-s" session={chat({ type: 'workflow', status: 'completed', result: { content: payload } })} />);
    await act(async () => { await Promise.resolve(); });
    expect(screen.getByText('Report written.')).toBeTruthy();
  });

  it('follows a streamed answer down while the reader is at the bottom', async () => {
    render(<AgentSessionView sessionId="sess-s" session={chat()} />);
    await act(async () => { await Promise.resolve(); });
    const transcript = screen.getByTestId('transcript');
    let height = 500;
    let top = 0;
    Object.defineProperty(transcript, 'scrollHeight', { configurable: true, get: () => height });
    Object.defineProperty(transcript, 'clientHeight', { configurable: true, get: () => 400 });
    Object.defineProperty(transcript, 'scrollTop', { configurable: true, get: () => top, set: (value: number) => { top = value; } });
    await push({ type: 'message_user', data: { content: 'long answer please' } }, { type: 'token', data: { delta: 'First line. ' } });
    expect(top).toBe(500);
    // The same bubble grows: no entry is added, and the view still follows it.
    height = 900;
    await push({ type: 'token', data: { delta: 'Many more lines. ' } });
    expect(top).toBe(900);
  });

  it('says why a session could not be opened instead of calling it missing', async () => {
    getSpy.mockImplementation(() => Promise.reject(new Error('401 Unauthorized')));
    render(<AgentSessionView sessionId="sess-s" />);
    expect((await screen.findByRole('alert')).textContent).toBe('401 Unauthorized');
    expect(screen.queryByText('Session not found.')).toBeNull();
  });

  it('opened without a snapshot, as the app opens it: the replay lands first and the late snapshot does not undo it', async () => {
    const { subscribeSession } = await import('../../src/lib/api');
    let resolveSnapshot: (s: unknown) => void = () => {};
    getSpy.mockImplementation(() => new Promise((resolve) => { resolveSnapshot = resolve; }));
    vi.mocked(subscribeSession).mockImplementationOnce(async (_id, onEvent) => {
      pushEvent = onEvent as typeof pushEvent;
      onEvent({ type: 'message_user', data: { content: 'Earlier question' }, seq: 1 } as never);
      onEvent({ type: 'token', data: { delta: 'Still answering' }, seq: 2 } as never);
      onEvent({ type: 'replay_complete', data: { status: 'running' } } as never);
      return () => { pushEvent = null; };
    });
    render(<AgentSessionView sessionId="sess-s" />);
    await act(async () => { await Promise.resolve(); });
    await act(async () => { resolveSnapshot(chat({ status: 'idle' })); });
    expect(await screen.findByText('Earlier question')).toBeTruthy();
    expect(screen.getByText(/Still answering/)).toBeTruthy();
    // The replay said the turn is still going; the snapshot fetched before it ended does not unlock the composer.
    expect(screen.getByTestId('stop-button')).toBeTruthy();
  });
});
