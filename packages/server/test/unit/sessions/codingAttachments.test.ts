/**
 * Files attached to a message for a Claude Code, Codex, Antigravity or
 * Mistral Agents chat: images reach the runner's input with the message (a
 * first message, one queued or steered into a busy run, one alone without
 * text), the transcript records them so clients settle their own echo, and
 * audio, which no CLI takes, is named to the agent and the user as not sent.
 */
import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';

import type { CodingSessionParams, SessionEvent } from '@syndatis-agent/session-view';

import { ChatHistoryStore } from '../../../src/services/ChatHistoryStore.js';
import { claudeContent, type CodingInputItem, type CodingRun, type CodingRunner } from '../../../src/services/coding/runner.js';
import { CodingSession } from '../../../src/sessions/CodingSession.js';

const PNG = { data: 'iVBORw0KGgo=', mimeType: 'image/png', name: 'shot.png' };
const WAV = { data: 'UklGRg==', mimeType: 'audio/wav', name: 'note.wav' };

let dir: string;
let store: ChatHistoryStore;
const sessions: CodingSession[] = [];
beforeEach(async () => {
  dir = mkdtempSync(join(tmpdir(), 'coding-attachments-'));
  store = new ChatHistoryStore(join(dir, 'chat.db'));
  await store.initialize();
});
afterEach(async () => {
  await Promise.all(sessions.splice(0).map((s) => s.shutdown()));
  await store.close();
  rmSync(dir, { recursive: true, force: true });
});

function make(provider: CodingSessionParams['provider'], runner: CodingRunner) {
  const session = new CodingSession(`ca-${provider}-${sessions.length}`, { provider, projectDirectory: dir, projectId: 'general', taskId: 'general:default', access: 'workspace-write' }, store, undefined, runner);
  sessions.push(session);
  const events: SessionEvent[] = [];
  session.sseInstrumentation.setOnEventCallback((event) => { events.push(event as SessionEvent); });
  return { session, events };
}

/** A runner that reads its input until it closes (or, with `once`, ends after the first message). */
function cliRunner(seen: CodingInputItem[], runs: CodingRun[], options: { once?: boolean; onItem?: (item: CodingInputItem, emit: (e: SessionEvent) => void) => void } = {}): CodingRunner {
  return async (run, emit, _permission, signal) => {
    runs.push(run);
    for await (const item of run.input!.items()) {
      seen.push(item);
      options.onItem?.(item, emit);
      if (options.once || signal.aborted) break;
    }
  };
}
const userMessages = (events: SessionEvent[]) => events.filter((e) => e.type === 'message_user').map((e) => e.data as Record<string, any>);

describe('files attached to a coding chat message', () => {
  it.each(['claude-code', 'codex', 'antigravity', 'mistral-agents'] as const)('%s: the images go to the run with the message, and into the transcript', async (provider) => {
    const seen: CodingInputItem[] = [];
    const runs: CodingRun[] = [];
    const { session, events } = make(provider, cliRunner(seen, runs, { once: true }));
    await session.sendMessage('What is in it?', [PNG]);
    expect(seen).toHaveLength(1);
    expect(seen[0].images).toEqual([PNG]);
    expect(seen[0].text).toContain('What is in it?');
    expect(runs[0].images).toEqual([PNG]);
    expect(userMessages(events)).toEqual([expect.objectContaining({ content: 'What is in it?', images: [PNG] })]);
  });

  it('an image sent without text starts a turn', async () => {
    const seen: CodingInputItem[] = [];
    const { session, events } = make('claude-code', cliRunner(seen, [], { once: true }));
    await session.sendMessage('', [PNG]);
    expect(seen[0].images).toEqual([PNG]);
    expect(userMessages(events)).toEqual([expect.objectContaining({ content: '', images: [PNG] })]);
    expect(events.filter((e) => e.type === 'error')).toEqual([]);
  });

  it('audio is not sent: the agent is told in its text, the user in a notice, and the transcript keeps the clip', async () => {
    const seen: CodingInputItem[] = [];
    const { session, events } = make('claude-code', cliRunner(seen, [], { once: true }));
    await session.sendMessage('Transcribe this', [PNG, WAV]);
    expect(seen[0].images).toEqual([PNG]);
    expect(seen[0].text).toContain('Transcribe this\n[The user attached note.wav (audio/wav), which Claude Code cannot receive: it was not sent.]');
    expect(events.filter((e) => e.type === 'notice').map((e) => (e.data as Record<string, any>).message))
      .toContain('Claude Code takes images only: note.wav (audio/wav) was not sent.');
    expect(userMessages(events)).toEqual([expect.objectContaining({ content: 'Transcribe this', images: [PNG], audio: [WAV] })]);
  });

  it('a message with images sent to a busy run keeps them, steered or queued, and records them when delivered', async () => {
    const seen: CodingInputItem[] = [];
    const { session, events } = make('claude-code', cliRunner(seen, [], {
      onItem: (item, emit) => { if (item.priority === 'next') emit({ type: 'coding_delivered', data: { ids: [item.id], mode: 'steer' } }); },
    }));
    const running = session.sendMessage('Port the lexer');
    await vi.waitFor(() => expect(seen).toHaveLength(1));
    await session.sendMessage('like this', [PNG], { delivery: 'steer' });
    await session.sendMessage('and this', [PNG], { delivery: 'queue' });
    await vi.waitFor(() => expect(seen).toHaveLength(3));
    expect(seen.slice(1).map((i) => [i.priority, i.images])).toEqual([['next', [PNG]], ['later', [PNG]]]);
    expect(userMessages(events).at(-1)).toMatchObject({ content: 'like this', delivery: 'steer', images: [PNG] });
    session.interrupt();
    await running;
  });

  it('a queued message with images that waits for the next run starts it with them', async () => {
    const seen: CodingInputItem[] = [];
    const runs: CodingRun[] = [];
    let release!: () => void;
    const gate = new Promise<void>((resolve) => { release = resolve; });
    const runner: CodingRunner = async (run) => {
      runs.push(run);
      if (runs.length === 1) { await gate; return; }
      for await (const item of run.input!.items()) { seen.push(item); break; }
    };
    const { session, events } = make('codex', runner);
    const first = session.sendMessage('First');
    await vi.waitFor(() => expect(runs).toHaveLength(1));
    // The run closes its input before the message reaches it, so it waits for the next run.
    runs[0].input!.close();
    await session.sendMessage('then this', [PNG], { delivery: 'queue' });
    release();
    await first;
    await vi.waitFor(() => expect(seen).toHaveLength(1));
    expect(seen[0].images).toEqual([PNG]);
    expect(userMessages(events).at(-1)).toMatchObject({ content: 'then this', images: [PNG] });
  });
});

describe('Claude Code message content', () => {
  it('is the text alone without images', () => {
    expect(claudeContent('hello', undefined)).toBe('hello');
  });

  it('puts base64 image blocks ahead of the text, and leaves out an empty text block', () => {
    expect(claudeContent('What is in it?', [PNG])).toEqual([
      { type: 'image', source: { type: 'base64', media_type: 'image/png', data: PNG.data } },
      { type: 'text', text: 'What is in it?' },
    ]);
    expect(claudeContent('', [PNG])).toEqual([{ type: 'image', source: { type: 'base64', media_type: 'image/png', data: PNG.data } }]);
  });
});
