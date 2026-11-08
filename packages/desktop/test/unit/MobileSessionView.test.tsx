/**
 * @vitest-environment jsdom
 *
 * The phone's session screen against a mocked server: streamed events land
 * in the chat, a delegation folds into a card that opens the Steps tab,
 * a dictated sentence lands in the composer and is sent, and a question
 * from the run is answered with a tap.
 */
import React from 'react';
import { afterEach, describe, expect, it, vi } from 'vitest'; // eslint-disable-line import-x/order -- deferred imports below follow vi.mock()

const sendSpy = vi.fn(async (..._args: unknown[]) => undefined);
const answerSpy = vi.fn(async (..._args: unknown[]) => undefined);
const interruptSpy = vi.fn(async (..._args: unknown[]) => undefined);
let pushEvent: ((e: { type: string; data: unknown; seq?: number }) => void) | null = null;
const runEventsSpy = vi.fn(async (..._args: unknown[]) => ({ events: [] as unknown[], omitted: 0 }));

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
  sendSessionMessage: (id: string, content: string) => sendSpy(id, content),
  provideSessionInput: (id: string, option: string, params?: unknown) => answerSpy(id, option, params),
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
}));

/* eslint-disable import-x/order -- deferred until after vi.mock() above */
import { act, cleanup, fireEvent, render, screen } from '@testing-library/react';

import type { SpeechBackend, SpeechEvent } from '../../src/lib/speech';
import { MobileSessionView } from '../../src/mobile/MobileSessionView';
import { CHAT_PAGE } from '../../src/mobile/MobileTranscript';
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

async function mount(speech: SpeechBackend | null = null) {
  const view = render(
    <MobileSessionView
      sessionId="sess-1"
      speech={speech}
      showReasoning={false}
      onToggleReasoning={() => {}}
      onBack={() => {}}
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
  pushEvent = null;
});

describe('MobileSessionView', () => {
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
    });
    expect(screen.getByTestId('m-user').textContent).toContain('Refactor the parser.');
    expect(screen.getByTestId('m-assistant').textContent).toContain('three modules');

    fireEvent.change(screen.getByTestId('mobile-composer'), { target: { value: 'Now add tests.' } });
    await act(async () => {
      fireEvent.click(screen.getByTestId('mobile-send'));
    });
    expect(sendSpy).toHaveBeenCalledWith('sess-1', 'Now add tests.');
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
    expect((subscribeSession as unknown as { mock: { calls: unknown[][] } }).mock.calls.at(-1)?.[3]).toEqual({ outline: true });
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
});
