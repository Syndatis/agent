/**
 * @vitest-environment jsdom
 *
 * The phone's session screen against a mocked server: streamed events land
 * in the chat, a delegation folds into a card that opens the Steps tab,
 * a dictated sentence lands in the composer and is sent, and a question
 * from the run is answered with a tap. The TODO tab shows the session's list
 * and reloads when a TODO call finishes; photos and audio ride a message;
 * the Info tab renames, moves the working directory and deletes.
 */
import type { SessionInfo } from '@syndatis-agent/session-view';
import React from 'react';
import { afterEach, describe, expect, it, vi } from 'vitest'; // eslint-disable-line import-x/order -- deferred imports below follow vi.mock()

const sendSpy = vi.fn(async (..._args: unknown[]) => undefined);
const answerSpy = vi.fn(async (..._args: unknown[]) => undefined);
const interruptSpy = vi.fn(async (..._args: unknown[]) => undefined);
let pushEvent: ((e: { type: string; data: unknown; seq?: number }) => void) | null = null;
const runEventsSpy = vi.fn(async (..._args: unknown[]) => ({ events: [] as unknown[], omitted: 0 }));
const attachSpy = vi.fn((_attachments: unknown) => undefined);
const deliverySpy = vi.fn((_delivery: unknown) => undefined);
const cancelQueuedSpy = vi.fn(async (..._args: unknown[]) => undefined);
const reflectSpy = vi.fn(async (_id: string) => 'refl-1');
const earlierSpy = vi.fn(async (..._args: unknown[]) => ({
  events: [
    { seq: 10, event: { type: 'message_user', data: { content: 'Older question.' }, timestamp: '2026-11-24T09:00:00.000Z' } },
    { seq: 11, event: { type: 'message_assistant', data: { content: 'Older answer.' } } },
  ],
  fromSeq: 10,
  more: false,
}));
let sendFails = false;
let pushApprovals: ((s: { pending: unknown[] }) => void) | null = null;
/** What the server answers for the session's TODO list. */
let todoList: unknown = null;
const todoSpy = vi.fn(async (_sessionId: string) => todoList ?? snapshot([], { list: 'session:sess-1' }));
const titleSpy = vi.fn(async (_id: string, title: string) => title);
const generateSpy = vi.fn(async (_id: string) => 'Parser split into modules');
const dirSpy = vi.fn(async (_id: string, dir: string) => dir);
const deleteSpy = vi.fn(async (_id: string) => undefined);

const infoSpy = vi.fn(async (id: string): Promise<SessionInfo> => ({
  id, type: 'chat', startedAt: '2026-11-08T09:00:00.000Z', turns: 7, turnUnit: 'message',
  connection: { id: 'c-1', name: 'Team model' }, model: 'big-model',
  project: { id: 'general', name: 'General' }, task: { id: 'general:default', name: 'Default' },
}));

vi.mock('../../src/lib/api', () => ({
  getAgentSession: vi.fn(async (id: string) => ({
    id,
    type: 'chat',
    status: 'idle',
    createdAt: '2026-09-21T00:00:00.000Z',
    updatedAt: '2026-09-21T00:00:00.000Z',
    title: 'Parser refactor',
    messages: [],
    metadata: { projectDirectory: '/home/me/proj', projectId: 'parser-project' },
  })),
  subscribeSession: vi.fn(async (_id: string, onEvent: (e: { type: string; data: unknown }) => void) => {
    pushEvent = onEvent;
    return () => {
      pushEvent = null;
    };
  }),
  sendSessionMessage: async (id: string, content: string, attachments?: unknown, _options?: unknown, delivery?: unknown) => {
    attachSpy(attachments);
    deliverySpy(delivery);
    if (sendFails) throw new Error('Attachment too large');
    return sendSpy(id, content);
  },
  getTodoSnapshot: (sessionId: string) => todoSpy(sessionId),
  getTodoListSnapshot: vi.fn(async () => null),
  subscribeTodoList: vi.fn(async () => () => {}),
  setChatTitle: (id: string, title: string) => titleSpy(id, title),
  generateChatTitle: (id: string) => generateSpy(id),
  setSessionWorkingDirectory: (id: string, dir: string) => dirSpy(id, dir),
  deleteAgentSession: (id: string) => deleteSpy(id),
  getExecutorModels: vi.fn(async () => ({ models: [], efforts: [] })),
  listArtifacts: vi.fn(async () => ({ artifacts: [] })),
  artifactUrl: vi.fn(async (href: string) => href),
  deleteArtifact: vi.fn(),
  provideSessionInput: (id: string, option: string | string[], params?: unknown) => answerSpy(id, option, params),
  interruptSession: (id: string, reason?: string) => interruptSpy(id, reason),
  compactSession: vi.fn(async () => ({ ok: true, message: '' })),
  resumeSession: vi.fn(async () => undefined),
  getRunEvents: (...args: unknown[]) => runEventsSpy(...args),
  getSessionEvent: vi.fn(),
  listDeliverables: vi.fn(async () => ({
    folder: '/home/me/proj/.synagent/deliverables', folderHref: '', folderUrl: '',
    entries: [
      { path: 'report/index.html', size: 10, modified: '2026-11-08T10:00:00.000Z', href: '/api/deliverables/sess-1/t/report/index.html', url: '' },
      { path: 'report/style.css', size: 10, modified: '2026-11-08T10:00:00.000Z', href: '/api/deliverables/sess-1/t/report/style.css', url: '' },
      { path: 'plan.pdf', size: 10, modified: '2026-11-08T09:00:00.000Z', href: '/api/deliverables/sess-1/t/plan.pdf', url: '' },
    ],
  })),
  deliverableUrl: vi.fn(async (href: string) => `http://srv${href}`),
  cancelQueuedMessage: (id: string, queueId: string) => cancelQueuedSpy(id, queueId),
  listReflections: vi.fn(async () => []),
  getSessionInfo: (id: string) => infoSpy(id),
  getEarlierEvents: (...args: unknown[]) => earlierSpy(...args),
  reflectOnSession: (id: string) => reflectSpy(id),
  listFollowups: vi.fn(async () => []),
  followupSession: vi.fn(async () => 'followup-1'),
  getConnections: vi.fn(async () => []),
  getDefaultConnectionId: vi.fn(async () => null),
  listProjects: vi.fn(async () => []),
  subscribePermissionApprovals: async (onSnapshot: (s: { pending: unknown[] }) => void) => {
    pushApprovals = onSnapshot;
    return () => {};
  },
  decidePermission: vi.fn(async () => ({ ok: true })),
}));

/* eslint-disable import-x/order -- deferred until after vi.mock() above */
import { act, cleanup, fireEvent, render, screen, within } from '@testing-library/react';

import { PermissionApprovalsProvider } from '../../src/components/PermissionApprovals';
import { getAgentSession } from '../../src/lib/api';
import type { SpeechBackend, SpeechEvent } from '../../src/lib/speech';
import { MobileSessionView } from '../../src/mobile/MobileSessionView';
import { CHAT_PAGE } from '../../src/mobile/MobileTranscript';

import { element, note, snapshot } from './todoFixtures';
/* eslint-enable import-x/order */

let seq = 0;
const push = (type: string, data: unknown) => pushEvent?.({ type, data, seq: ++seq });

/** A recogniser the test drives by hand. */
function fakeSpeech() {
  let sink: ((e: SpeechEvent) => void) | undefined;
  const backend: SpeechBackend = {
    kind: 'native',
    availability: async () => ({ available: true }),
    start: async (_o, onEvent) => {
      sink = onEvent;
      sink({ type: 'ready' });
    },
    stop: async () => {
      sink?.({ type: 'result', text: 'add a unit test for the lexer' });
      sink?.({ type: 'end', cancelled: false });
    },
    cancel: async () => {
      sink?.({ type: 'end', cancelled: true });
    },
  };
  return { backend, fire: (e: SpeechEvent) => sink?.(e) };
}

async function mount(speech: SpeechBackend | null = null, onDeleted?: () => void) {
  const view = render(
    <MobileSessionView
      sessionId="sess-1"
      speech={speech}
      showReasoning={false}
      onToggleReasoning={() => {}}
      onBack={() => {}}
      onDeleted={onDeleted}
    />,
  );
  await act(async () => {
    await Promise.resolve();
    await Promise.resolve();
  });
  // The server marks the end of its replay; until then the screen is a
  // replay in progress and the composer is disabled.
  await act(async () => {
    push('replay_complete', { replayed: 0, since: 0 });
  });
  return view;
}

afterEach(() => {
  cleanup();
  sendSpy.mockClear();
  answerSpy.mockClear();
  interruptSpy.mockClear();
  attachSpy.mockClear();
  deliverySpy.mockClear();
  cancelQueuedSpy.mockClear();
  todoSpy.mockClear();
  titleSpy.mockClear();
  generateSpy.mockClear();
  dirSpy.mockClear();
  deleteSpy.mockClear();
  sendFails = false;
  todoList = null;
  pushEvent = null;
  pushApprovals = null;
  vi.restoreAllMocks();
});

/** A picked file whose bytes the reader can turn into base64. */
function file(name: string, type: string, text = 'bytes'): File {
  return new File([text], name, { type });
}

describe('MobileSessionView', () => {
  it('opens the dashboard chat without the session tabs', async () => {
    const restart = vi.fn();
    render(<MobileSessionView sessionId="sess-1" speech={null} showReasoning={false} onToggleReasoning={() => {}} dashboardChat={{ restart, restarting: false, error: '' }} />);
    expect(await screen.findByRole('button', { name: 'Change connection' })).toBeTruthy();
    expect(screen.queryByRole('tablist')).toBeNull();
    expect(todoSpy).not.toHaveBeenCalled();
    fireEvent.click(screen.getByRole('button', { name: 'Restart chat' }));
    expect(restart).toHaveBeenCalledOnce();
  });

  it('opens the project dashboard from the session header', async () => {
    const open = vi.fn();
    render(<MobileSessionView sessionId="sess-1" speech={null} showReasoning={false} onToggleReasoning={() => {}} onBack={() => {}} onOpenProject={open} />);
    const link = await screen.findByRole('link', { name: 'Project dashboard' });
    expect(link.getAttribute('href')).toBe('/?project=parser-project');
    fireEvent.click(link);
    expect(open).toHaveBeenCalledWith('parser-project');
  });

  it('shows the replay overlay until the server says the replay is over', async () => {
    render(
      <MobileSessionView sessionId="sess-1" speech={null} showReasoning={false} onToggleReasoning={() => {}} onBack={() => {}} />,
    );
    await act(async () => {
      await Promise.resolve();
      await Promise.resolve();
    });
    await act(async () => {
      push('message_user', { role: 'user', content: 'earlier' });
    });
    expect(screen.getByTestId('mobile-replaying').textContent).toContain('Replaying conversation history');
    expect((screen.getByTestId('mobile-composer') as HTMLTextAreaElement).disabled).toBe(true);
    await act(async () => {
      push('replay_complete', { replayed: 1, since: 0 });
    });
    expect(screen.queryByTestId('mobile-replaying')).toBeNull();
    expect((screen.getByTestId('mobile-composer') as HTMLTextAreaElement).disabled).toBe(false);
  });

  it('draws a replay once it is over, not once per replayed event', async () => {
    render(
      <MobileSessionView sessionId="sess-1" speech={null} showReasoning={false} onToggleReasoning={() => {}} onBack={() => {}} />,
    );
    await act(async () => {
      await Promise.resolve();
      await Promise.resolve();
    });
    await act(async () => {
      for (let i = 0; i < 5; i++) push('message_user', { role: 'user', content: `earlier ${i}` });
    });
    // Within the batching window nothing replayed is drawn yet.
    expect(screen.queryAllByTestId('m-user')).toHaveLength(0);
    await act(async () => {
      push('replay_complete', { replayed: 5, since: 0 });
    });
    expect(screen.getAllByTestId('m-user').map((n) => n.textContent)).toEqual([0, 1, 2, 3, 4].map((i) => `earlier ${i}`));
  });

  it('draws the latest page of a long chat and loads earlier pages on request', async () => {
    await mount();
    await act(async () => {
      for (let i = 0; i < CHAT_PAGE + 5; i++) push('message_user', { role: 'user', content: `m${i}` });
    });
    const shown = () => screen.getAllByTestId('m-user').map((n) => n.textContent);
    expect(shown()).toHaveLength(CHAT_PAGE);
    expect(shown().at(-1)).toBe(`m${CHAT_PAGE + 4}`);
    expect(shown()[0]).toBe('m5');
    await act(async () => {
      fireEvent.click(screen.getByTestId('m-show-earlier'));
    });
    expect(shown()).toHaveLength(CHAT_PAGE + 5);
    expect(shown()[0]).toBe('m0');
    expect(screen.queryByTestId('m-show-earlier')).toBeNull();
  });

  it('shows streamed messages in the chat and sends the composer text', async () => {
    await mount();
    await act(async () => {
      push('message_user', { role: 'user', content: 'Refactor the parser.' });
      push('message_assistant', { content: 'Splitting it into three modules.' });
      push('done', { status: 'idle' });
    });
    expect(screen.getByTestId('m-user').textContent).toContain('Refactor the parser.');
    expect(screen.getByTestId('m-assistant').textContent).toContain('three modules');

    fireEvent.change(screen.getByTestId('mobile-composer'), { target: { value: 'Now add tests.' } });
    await act(async () => {
      fireEvent.click(screen.getByTestId('mobile-send'));
    });
    expect(sendSpy).toHaveBeenCalledWith('sess-1', 'Now add tests.');
    // An idle chat ignores how; one that turned busy unseen queues it rather than refusing it.
    expect(deliverySpy).toHaveBeenLastCalledWith('queue');
    // The echo is on screen before the server confirms it.
    expect(screen.getAllByTestId('m-user').map((n) => n.textContent)).toContain('Now add tests.');
  });

  it('folds a delegation into one card that opens the Steps tab on it', async () => {
    await mount();
    const run = { runId: 'r1', personaId: 'coder' };
    await act(async () => {
      push('subagent_started', { ...run, personaName: 'Coder++', instruction: 'Do it.' });
      push('subagent_transition', { ...run, source: 'council', to: 'explore', name: 'start' });
      push('subagent_tool_call', { ...run, source: 'council', id: 't1', name: 'fs_read', arguments: {} });
      push('subagent_transition', { ...run, source: 'council', from: 'explore', to: 'plan', name: 'next' });
      push('subagent_tool_call', { ...run, source: 'council', id: 't2', name: 'fs_write', arguments: {} });
    });
    const card = screen.getByTestId('m-delegation');
    expect(card.textContent).toContain('Coder++');
    expect(card.textContent).toContain('2 steps');
    // The chat never lists the steps themselves.
    expect(screen.queryByTestId('m-node')).toBeNull();

    fireEvent.click(card);
    const nodes = screen.getAllByTestId('m-node');
    expect(nodes[0].dataset.key).toBe('coder');
    // Opened on the card's box, whose steps are still folded.
    expect(nodes.map((n) => n.dataset.key)).toEqual(['coder', 'coder/explore', 'coder/plan']);
    expect(nodes[1].querySelector('button')?.getAttribute('aria-expanded')).toBe('false');
    fireEvent.click(nodes[1].querySelector('button')!);
    expect(screen.getByTestId('m-tools-pill').textContent).toContain('1 tool call');
  });

  it("asks for an outline, and loads a closed run's steps when it is opened", async () => {
    const { subscribeSession } = await import('../../src/lib/api');
    await mount();
    expect((subscribeSession as unknown as { mock: { calls: unknown[][] } }).mock.calls.at(-1)?.[3]).toEqual({ outline: true, window: 3, windowEvents: 800 });
    const run = { runId: 'r9', personaId: 'coder' };
    runEventsSpy.mockResolvedValueOnce({
      events: [
        { seq: 3, event: { type: 'subagent_started', data: { ...run, personaName: 'Coder++', instruction: 'Do it.' } } },
        { seq: 4, event: { type: 'subagent_tool_call', data: { ...run, id: 't1', name: 'fs_read', arguments: {} } } },
        { seq: 5, event: { type: 'subagent_tool_result', data: { ...run, id: 't1', name: 'fs_read', result: 'ok' } } },
      ],
      omitted: 0,
    });
    await act(async () => {
      push('subagent_started', { ...run, personaName: 'Coder++', instruction: 'Do it.' });
      push('subagent_finished', { ...run, ok: true, collapsed: { fromSeq: 3, toSeq: 9 } });
    });
    fireEvent.click(screen.getByTestId('m-delegation'));
    const box = screen.getAllByTestId('m-node')[0];
    if (box.querySelector('button')?.getAttribute('aria-expanded') === 'false') fireEvent.click(box.querySelector('button')!);
    await act(async () => {
      fireEvent.click(screen.getByRole('button', { name: /Show this run/ }));
    });
    expect(runEventsSpy).toHaveBeenCalledWith('sess-1', 'r9', 3, 9);
    expect((await screen.findByTestId('m-tools-pill')).textContent).toContain('1 tool call');
  });

  it('dictates into the composer and sends the recognised sentence', async () => {
    const speech = fakeSpeech();
    await mount(speech.backend);
    const mic = screen.getByTestId('mic-button');
    await act(async () => {
      fireEvent.click(mic);
    });
    expect(mic.dataset.state).toBe('listening');
    await act(async () => {
      speech.fire({ type: 'partial', text: 'add a unit' });
    });
    expect((screen.getByTestId('mobile-composer') as HTMLTextAreaElement).value).toBe('add a unit');
    await act(async () => {
      fireEvent.click(mic); // stop → result → end
    });
    expect(mic.dataset.state).toBe('idle');
    expect((screen.getByTestId('mobile-composer') as HTMLTextAreaElement).value).toBe('add a unit test for the lexer');
    await act(async () => {
      fireEvent.click(screen.getByTestId('mobile-send'));
    });
    expect(sendSpy).toHaveBeenCalledWith('sess-1', 'add a unit test for the lexer');
  });

  it('hides the microphone when there is no recogniser', async () => {
    await mount(null);
    expect(screen.queryByTestId('mic-button')).toBeNull();
  });

  it('queues or steers a message while the chat works, lists what waits, and marks what was delivered', async () => {
    await mount();
    await act(async () => {
      push('session_status', { status: 'running' });
    });
    const composer = screen.getByTestId('mobile-composer') as HTMLTextAreaElement;
    expect(composer.disabled).toBe(false);
    const toggle = screen.getByTestId('m-steer-toggle');
    expect(toggle.getAttribute('aria-pressed')).toBe('false');
    // Nothing typed: the composer offers Stop.
    expect(within(screen.getByTestId('mobile-session')).getByRole('button', { name: 'Stop' })).toBeTruthy();

    fireEvent.change(composer, { target: { value: 'Also run the linter.' } });
    expect(screen.getByTestId('mobile-send').textContent).toBe('Queue');
    await act(async () => {
      fireEvent.click(screen.getByTestId('mobile-send'));
    });
    expect(sendSpy).toHaveBeenLastCalledWith('sess-1', 'Also run the linter.');
    expect(deliverySpy).toHaveBeenLastCalledWith('queue');
    // No echo: it waits in the strip until it is delivered.
    expect(screen.queryAllByTestId('m-user')).toHaveLength(0);

    fireEvent.click(toggle);
    expect(toggle.getAttribute('aria-pressed')).toBe('true');
    fireEvent.change(composer, { target: { value: 'Keep the old API.' } });
    expect(screen.getByTestId('mobile-send').getAttribute('aria-label')).toBe('Steer');
    await act(async () => {
      fireEvent.click(screen.getByTestId('mobile-send'));
    });
    expect(deliverySpy).toHaveBeenLastCalledWith('steer');
    // One steered message, then back to the queue.
    expect(screen.getByTestId('m-steer-toggle').getAttribute('aria-pressed')).toBe('false');

    await act(async () => {
      push('message_queued', { id: 'q1', content: 'Also run the linter.', mode: 'queue', at: '2026-11-24T10:00:00Z' });
      push('message_queued', { id: 'q2', content: 'Keep the old API.', mode: 'steer', at: '2026-11-24T10:00:01Z', from: 'reflection', cancellable: false });
    });
    const items = screen.getAllByTestId('m-queued-item');
    expect(items.map((i) => i.textContent)).toEqual(['queuedAlso run the linter.×', 'steerfrom Reflection chatKeep the old API.sent']);
    await act(async () => {
      fireEvent.click(screen.getByRole('button', { name: 'Take back: Also run the linter.' }));
    });
    expect(cancelQueuedSpy).toHaveBeenCalledWith('sess-1', 'q1');

    await act(async () => {
      push('message_unqueued', { id: 'q1', reason: 'cancelled', content: 'Also run the linter.' });
      push('message_user', { content: 'Keep the old API.', queueId: 'q2', delivery: 'steer', from: 'reflection' });
    });
    expect(screen.queryByTestId('m-queued')).toBeNull();
    expect(screen.getByTestId('m-user-delivery').textContent).toBe('from Reflection chatsteered in');
  });

  it('opens at the last turns and loads the earlier ones above them on request', async () => {
    const api = await import('../../src/lib/api');
    render(<MobileSessionView sessionId="sess-1" speech={null} showReasoning={false} onToggleReasoning={() => {}} onBack={() => {}} />);
    await act(async () => {
      await Promise.resolve();
      await Promise.resolve();
    });
    expect(vi.mocked(api.subscribeSession).mock.calls.at(-1)?.[3]).toEqual({ outline: true, window: 3, windowEvents: 800 });
    await act(async () => {
      push('replay_window', { fromSeq: 40 });
      push('message_user', { content: 'Latest question.' });
      push('message_assistant', { content: 'Latest answer.' });
    });
    // Nothing is offered, or fetched, while the window replays: the
    // half-drawn chat left the top in view and loaded the page at once.
    expect(screen.queryByTestId('m-load-earlier')).toBeNull();
    expect(earlierSpy).not.toHaveBeenCalled();
    await act(async () => {
      push('replay_complete', { replayed: 3, since: 0 });
    });
    const load = within(screen.getByTestId('m-load-earlier')).getByRole('button', { name: 'Earlier messages not loaded — Load earlier' });
    await act(async () => {
      fireEvent.click(load);
    });
    expect(earlierSpy).toHaveBeenCalledWith('sess-1', 40, 10, 800);
    const rows = screen.getAllByTestId(/^m-(user|assistant)$/).map((n) => n.textContent);
    expect(rows[0]).toContain('Older question.');
    expect(rows[1]).toContain('Older answer.');
    expect(rows[2]).toContain('Latest question.');
    // Nothing is stored before the page: no more to load.
    expect(screen.queryByTestId('m-load-earlier')).toBeNull();
  });

  it('shows when the session started, its turns and its connection by name in the Info tab', async () => {
    render(<MobileSessionView sessionId="sess-1" speech={null} showReasoning={false} onToggleReasoning={() => {}} onBack={() => {}} />);
    await act(async () => {
      await Promise.resolve();
      await Promise.resolve();
    });
    await act(async () => { fireEvent.click(screen.getByRole('tab', { name: 'Info' })); });
    expect(infoSpy).toHaveBeenCalledWith('sess-1');
    const value = (label: string) => screen.getByText(label, { selector: 'dt' }).nextElementSibling?.textContent;
    expect(value('Started')).toContain('2026');
    expect(value('Turns')).toBe('7');
    expect(value('Connection')).toBe('Team model · big-model');
  });

  it('opens a reflection from the Info tab, through the shell', async () => {
    const open = vi.fn();
    render(<MobileSessionView sessionId="sess-1" speech={null} showReasoning={false} onToggleReasoning={() => {}} onBack={() => {}} onOpenSession={open} />);
    await act(async () => {
      await Promise.resolve();
      await Promise.resolve();
    });
    fireEvent.click(screen.getByRole('tab', { name: 'Info' }));
    await act(async () => {
      fireEvent.click(screen.getByTestId('reflect-button'));
    });
    expect(reflectSpy).toHaveBeenCalledWith('sess-1');
    expect(open).toHaveBeenCalledWith('refl-1');
  });

  it('marks a reflection chat and links the session it reflects on', async () => {
    const api = await import('../../src/lib/api');
    vi.mocked(api.getAgentSession).mockResolvedValueOnce({
      id: 'sess-1', type: 'chat', status: 'idle', createdAt: '2026-11-24T00:00:00.000Z', updatedAt: '2026-11-24T00:00:00.000Z',
      title: 'Reflection: Parser refactor', messages: [], metadata: { reflectionOf: { id: 'target', title: 'Parser refactor' } },
    } as Awaited<ReturnType<typeof api.getAgentSession>>);
    const open = vi.fn();
    render(<MobileSessionView sessionId="sess-1" speech={null} showReasoning={false} onToggleReasoning={() => {}} onBack={() => {}} onOpenSession={open} />);
    await act(async () => {
      await Promise.resolve();
      await Promise.resolve();
    });
    expect(screen.getByTestId('reflection-mark')).toBeTruthy();
    expect(screen.getByTestId('reflection-banner').textContent).toBe('Reflection onParser refactor');
    fireEvent.click(screen.getByRole('link', { name: 'Parser refactor' }));
    expect(open).toHaveBeenCalledWith('target');
    // No reflection on a reflection.
    fireEvent.click(screen.getByRole('tab', { name: 'Info' }));
    expect(screen.queryByTestId('reflect-button')).toBeNull();
  });

  it('answers a question from the run with a tap, and offers Stop while it runs', async () => {
    await mount();
    await act(async () => {
      push('workflow_started', {});
      push('human_input_required', {
        prompt: 'Apply the plan?',
        options: [
          { name: 'yes', label: 'Apply' },
          { name: 'no', label: 'Skip' },
        ],
        executionId: 'x',
      });
    });
    expect(screen.getByTestId('mobile-question').textContent).toContain('Apply the plan?');
    await act(async () => {
      fireEvent.click(screen.getByText('Apply'));
    });
    expect(answerSpy).toHaveBeenCalledWith('sess-1', 'yes', undefined);

    await act(async () => {
      push('human_input_received', {});
    });
    await act(async () => {
      fireEvent.click(screen.getByLabelText('Stop the run'));
    });
    expect(interruptSpy).toHaveBeenCalledWith('sess-1', 'User interrupt');
  });

  it('answers a question that takes several options with every ticked one', async () => {
    await mount();
    await act(async () => {
      push('workflow_started', {});
      push('human_input_required', {
        prompt: 'Which checks?', multiple: true, executionId: 'x',
        options: [{ name: 'o0', label: 'lint' }, { name: 'o1', label: 'types' }, { name: 'o2', label: 'tests' }],
      });
    });
    const question = screen.getByTestId('mobile-question');
    const submit = () => screen.getByRole('button', { name: /^Submit/ }) as HTMLButtonElement;
    expect(submit().disabled).toBe(true);
    await act(async () => {
      fireEvent.click(screen.getByRole('checkbox', { name: /tests/ }));
      fireEvent.click(screen.getByRole('checkbox', { name: /lint/ }));
    });
    expect(screen.getByRole('checkbox', { name: /lint/ }).getAttribute('aria-checked')).toBe('true');
    expect(screen.getByRole('checkbox', { name: /types/ }).getAttribute('aria-checked')).toBe('false');
    expect(question.textContent).toContain('Submit (2)');
    expect(answerSpy).not.toHaveBeenCalled();
    await act(async () => { fireEvent.click(submit()); });
    expect(answerSpy).toHaveBeenCalledWith('sess-1', ['o0', 'o2'], undefined);
  });

  it('drives an iterative workflow from the composer: no form for its question, and no files', async () => {
    vi.mocked(getAgentSession).mockImplementationOnce(async (id: string) => ({
      id, type: 'workflow', status: 'waiting-input', createdAt: '2026-11-27T00:00:00.000Z', updatedAt: '2026-11-27T00:00:00.000Z',
      title: '', messages: [], metadata: { iterative: true, workflowId: 'echo-iterative', workflowConfig: { name: 'Echo iterative' } },
    }) as unknown as Awaited<ReturnType<typeof getAgentSession>>);
    await mount();
    await act(async () => {
      push('human_input_required', {
        prompt: 'What next?',
        options: [{ name: 'ask', label: 'Submit request', requiredParams: [{ name: 'query', type: 'text', label: 'Your request', required: true }] }],
        executionId: 'wf-1',
      });
    });
    expect(screen.queryByTestId('mobile-question')).toBeNull();
    expect(screen.queryByTestId('m-attach')).toBeNull();
    fireEvent.change(screen.getByTestId('mobile-composer'), { target: { value: 'Say hello' } });
    await act(async () => {
      fireEvent.click(screen.getByTestId('mobile-send'));
    });
    expect(sendSpy).toHaveBeenCalledWith('sess-1', 'Say hello');
    // The iteration's answer sits in its step, and the chat shows it under the step's card.
    await act(async () => {
      push('human_input_received', {});
      push('state_changed', { fromState: 'awaitQuery', toState: 'reply', state: 'reply' });
      push('message_assistant', { content: 'Hello, phone!' });
      push('human_input_required', { prompt: 'What next?', options: [{ name: 'ask', label: 'Submit request' }], executionId: 'wf-1' });
    });
    expect(screen.getByTestId('m-delegation')).toBeTruthy();
    expect(screen.getByText('Hello, phone!')).toBeTruthy();
    expect(screen.getByText('Echo iterative')).toBeTruthy();
  });

  it("opens a finished workflow's output from the chat and its graph from the Info tab, each closed by Back", async () => {
    vi.mocked(getAgentSession).mockImplementationOnce(async (id: string) => ({
      id, type: 'workflow', status: 'running', createdAt: '2026-11-27T00:00:00.000Z', updatedAt: '2026-11-27T00:00:00.000Z',
      title: '', messages: [],
      metadata: { workflowId: 'w', workflowConfig: { name: 'Research', initialState: 'plan', states: [
        { name: 'plan', type: 'SimpleTask', transitions: [{ name: 'go', nextState: 'write' }] },
        { name: 'write', type: 'SimpleTask', transitions: [{ name: 'done', nextState: 'end' }] },
        { name: 'end', type: 'End' },
      ] } },
    }) as unknown as Awaited<ReturnType<typeof getAgentSession>>);
    await mount();
    expect(screen.queryByRole('button', { name: 'View output' })).toBeNull();
    await act(async () => {
      push('state_changed', { fromState: 'plan', toState: 'write', state: 'write' });
      push('workflow_completed', { result: JSON.stringify({ __output: { report: 'Forty-two.' }, __successMessage: 'Report written.' }) });
    });
    expect(screen.getByText('Report written.')).toBeTruthy();
    fireEvent.click(screen.getByRole('button', { name: 'View output' }));
    const output = await screen.findByTestId('m-output');
    expect(output.textContent).toContain('report');
    expect(output.textContent).toContain('Forty-two.');
    expect(output.textContent).not.toContain('__output');
    fireEvent.click(within(output).getByRole('button', { name: 'Show raw' }));
    expect(output.textContent).toContain('__output');
    await act(async () => { window.dispatchEvent(new PopStateEvent('popstate')); });
    expect(screen.queryByTestId('m-output')).toBeNull();

    fireEvent.click(screen.getByRole('tab', { name: 'Info' }));
    fireEvent.click(screen.getByRole('button', { name: 'Workflow graph' }));
    expect((await screen.findByTestId('m-graph')).textContent).toContain('at write');
    await act(async () => { window.dispatchEvent(new PopStateEvent('popstate')); });
    expect(screen.queryByTestId('m-graph')).toBeNull();
  });

  it('asks a tool approval put off with Not now inline: tool, reason, arguments, then Allow once', async () => {
    render(
      <PermissionApprovalsProvider>
        <MobileSessionView sessionId="sess-1" speech={null} showReasoning={false} onToggleReasoning={() => {}} onBack={() => {}} />
      </PermissionApprovalsProvider>,
    );
    await act(async () => {
      await Promise.resolve();
      await Promise.resolve();
    });
    const row = {
      id: 'ap-1', sessionId: 'sess-1', sessionTitle: 'Parser refactor', reason: 'Risk thresholds exceeded: accidentalRemoval.',
      tool: { name: 'shell_exec', arguments: { command: 'rm -f build.log' } },
      scores: { malicious: 0, accidentalRemoval: 0.75, credentialLeak: 0, unwantedPublicActionInNameOfUser: 0, privacyLeak: 0, financialCost: 0, needsMoreContext: 0 },
      thresholds: { malicious: 0.3, accidentalRemoval: 0.3, credentialLeak: 0.3, unwantedPublicActionInNameOfUser: 0.3, privacyLeak: 0.3, financialCost: 0.3, needsMoreContext: 0.4 },
      createdAt: '2026-11-27T00:00:00.000Z',
    };
    await act(async () => {
      push('replay_complete', { replayed: 0, since: 0 });
      push('human_input_required', {
        kind: 'tool-permission', executionId: 'sess-1', prompt: 'shell_exec\nRisk thresholds exceeded: accidentalRemoval.\n{}',
        options: [{ name: 'permission:allow:ap-1', label: 'Allow once' }, { name: 'permission:deny:ap-1', label: 'Deny' }],
      });
      pushApprovals?.({ pending: [row] });
    });
    // The dialog asks first; the session does not ask twice.
    expect(screen.getByRole('alertdialog')).toBeTruthy();
    expect(screen.queryByTestId('mobile-question')).toBeNull();
    await act(async () => {
      fireEvent.click(screen.getByRole('button', { name: 'Not now' }));
    });
    const question = await screen.findByTestId('mobile-question');
    expect(question.textContent).toContain('Approve shell_exec?');
    expect(within(question).getByLabelText('Arguments').textContent).toContain('rm -f build.log');
    expect(question.textContent).toContain('accidentalRemoval 0.75 > 0.3');
    await act(async () => {
      fireEvent.click(within(question).getByRole('button', { name: 'Allow once' }));
    });
    expect(answerSpy).toHaveBeenCalledWith('sess-1', 'permission:allow:ap-1', undefined);
  });

  it("lists the session's deliverables in the Info tab, a folder as one row", async () => {
    await mount();
    await act(async () => {
      fireEvent.click(screen.getByRole('tab', { name: 'Info' }));
    });
    const section = await screen.findByTestId('m-deliverables');
    await screen.findByText('report/');
    expect(section.querySelector('h3')?.textContent).toBe('Deliverables (2)');
    const links = Array.from(section.querySelectorAll('a')).map((a) => [a.textContent, a.getAttribute('href')]);
    expect(links).toEqual([
      ['report/', 'http://srv/api/deliverables/sess-1/t/report/index.html'],
      ['plan.pdf', 'http://srv/api/deliverables/sess-1/t/plan.pdf'],
    ]);
  });

  it("shows the session's TODO list in its own tab, notes folded, and reloads it when a TODO call finishes", async () => {
    todoList = snapshot([
      element(1, 'Rewrite the parser', { status: 'in_progress', notes: [note(1, 'Tokenizer done.')] }),
      element(2, 'Cover it with tests'),
    ], { list: 'session:sess-1' });
    await mount();
    const tab = screen.getByRole('tab', { name: /TODO/ });
    // The tab counts what is open on the list.
    expect(tab.textContent).toBe('TODO2');
    await act(async () => {
      fireEvent.click(tab);
    });
    const panel = screen.getByTestId('m-todo');
    expect(panel.textContent).toContain('Rewrite the parser');
    expect(panel.textContent).toContain('Cover it with tests');
    expect(screen.queryByText('Tokenizer done.')).toBeNull();
    fireEvent.click(screen.getByTestId('todo-notes-toggle'));
    expect(screen.getByText('Tokenizer done.')).toBeTruthy();

    const loads = todoSpy.mock.calls.length;
    vi.useFakeTimers();
    try {
      await act(async () => {
        push('tool_call', { id: 'call-1', name: 'todo_update', arguments: {} });
        push('tool_result', { id: 'call-1', result: '{"ok":true}' });
      });
      await act(async () => {
        await vi.advanceTimersByTimeAsync(300);
      });
    } finally {
      vi.useRealTimers();
    }
    expect(todoSpy.mock.calls.length).toBeGreaterThan(loads);
  });

  it('attaches images and audio from the phone, sends them with the message and shows them in the bubble', async () => {
    await mount();
    fireEvent.click(screen.getByTestId('m-attach'));
    const input = screen.getByTestId('m-attach-input') as HTMLInputElement;
    await act(async () => {
      fireEvent.change(input, { target: { files: [file('shot.png', 'image/png'), file('memo.ogg', 'audio/ogg')] } });
    });
    await screen.findByText('shot.png');
    expect(screen.getByText('memo.ogg')).toBeTruthy();
    // Nothing typed: the files alone can be sent.
    await act(async () => {
      fireEvent.click(screen.getByTestId('mobile-send'));
    });
    expect(sendSpy).toHaveBeenCalledWith('sess-1', '');
    const sent = attachSpy.mock.calls[0][0] as Array<{ mimeType: string; name: string; data: string }>;
    expect(sent.map((a) => [a.mimeType, a.name])).toEqual([['image/png', 'shot.png'], ['audio/ogg', 'memo.ogg']]);
    expect(sent[0].data).toBe(btoa('bytes'));
    expect(screen.queryByTestId('m-attachments')).toBeNull();
    const bubble = screen.getAllByTestId('m-user-files').at(-1)!;
    expect(bubble.querySelector('img')?.getAttribute('src')).toBe(`data:image/png;base64,${btoa('bytes')}`);
    expect(bubble.textContent).toContain('memo.ogg');
  });

  it('refuses audio the server would refuse, saying what it takes, and keeps the files when the send fails', async () => {
    await mount();
    fireEvent.click(screen.getByTestId('m-attach'));
    await act(async () => {
      fireEvent.change(screen.getByTestId('m-attach-input'), { target: { files: [file('call.m4a', 'audio/mp4'), file('a.png', 'image/png')] } });
    });
    await screen.findByText('a.png');
    expect(screen.getByTestId('m-attach-error').textContent).toContain('audio as audio/mp4 is not accepted');

    sendFails = true;
    fireEvent.change(screen.getByTestId('mobile-composer'), { target: { value: 'Look at this.' } });
    await act(async () => {
      fireEvent.click(screen.getByTestId('mobile-send'));
    });
    // The failure gives the files and the text back for a retry.
    expect(screen.getByText('a.png')).toBeTruthy();
    expect((screen.getByTestId('mobile-composer') as HTMLTextAreaElement).value).toBe('Look at this.');
  });

  it('renames the chat, titles it from its transcript and moves its working directory from the Info tab', async () => {
    await mount();
    await act(async () => {
      fireEvent.click(screen.getByRole('tab', { name: 'Info' }));
    });
    const title = screen.getByTestId('m-title-editor');
    fireEvent.click(within(title).getByRole('button', { name: 'Rename' }));
    fireEvent.change(within(title).getByLabelText('Title'), { target: { value: 'Lexer work' } });
    await act(async () => {
      fireEvent.click(within(title).getByRole('button', { name: 'Save' }));
    });
    expect(titleSpy).toHaveBeenCalledWith('sess-1', 'Lexer work');
    // The header follows.
    expect(document.querySelector('header')?.textContent).toContain('Lexer work');

    await act(async () => {
      fireEvent.click(within(title).getByRole('button', { name: 'Title from transcript' }));
    });
    expect(generateSpy).toHaveBeenCalledWith('sess-1');
    expect(document.querySelector('header')?.textContent).toContain('Parser split into modules');

    const dir = screen.getByTestId('m-directory-editor');
    expect(dir.textContent).toContain('/home/me/proj');
    fireEvent.click(within(dir).getByRole('button', { name: 'Change directory' }));
    fireEvent.change(within(dir).getByLabelText('Working directory'), { target: { value: 'relative/path' } });
    await act(async () => {
      fireEvent.click(within(dir).getByRole('button', { name: 'Save' }));
    });
    expect(dirSpy).not.toHaveBeenCalled();
    expect(dir.textContent).toContain('Give the full path');
    fireEvent.change(within(dir).getByLabelText('Working directory'), { target: { value: '/home/me/lexer' } });
    await act(async () => {
      fireEvent.click(within(dir).getByRole('button', { name: 'Save' }));
    });
    expect(dirSpy).toHaveBeenCalledWith('sess-1', '/home/me/lexer');
    expect(dir.textContent).toContain('/home/me/lexer');
  });

  it('deletes the session after asking, and only where the screen can be left', async () => {
    const deleted = vi.fn();
    await mount(null, deleted);
    await act(async () => {
      fireEvent.click(screen.getByRole('tab', { name: 'Info' }));
    });
    vi.spyOn(window, 'confirm').mockReturnValueOnce(false);
    fireEvent.click(screen.getByTestId('m-delete-session'));
    expect(deleteSpy).not.toHaveBeenCalled();
    vi.spyOn(window, 'confirm').mockReturnValueOnce(true);
    await act(async () => {
      fireEvent.click(screen.getByTestId('m-delete-session'));
    });
    expect(deleteSpy).toHaveBeenCalledWith('sess-1');
    expect(deleted).toHaveBeenCalled();
    cleanup();

    // The Ask tab's chat has nowhere to go back to: no Delete.
    await mount();
    await act(async () => {
      fireEvent.click(screen.getByRole('tab', { name: 'Info' }));
    });
    expect(screen.queryByTestId('m-delete-session')).toBeNull();
  });
});
