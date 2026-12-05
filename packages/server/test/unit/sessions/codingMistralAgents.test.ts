/**
 * A Mistral Agents chat through the real CodingSession and the runner's dispatch
 * (createCodingRunner), against the stand-in bridge: the session reads finished
 * between turns while the process stays, the next message goes to the same
 * process, a message sent while a turn runs is steered or queued, a later run
 * resumes the saved conversation, and a stop ends it.
 */
import { mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join, resolve } from 'node:path';

import { ConnectionService } from '@syndatis-agent/core/services';
import type { SessionEvent } from '@syndatis-agent/session-view';

import { ChatHistoryStore } from '../../../src/services/ChatHistoryStore.js';
import { runMistralAgents } from '../../../src/services/coding/mistral-agents-run.js';
import { createCodingRunner } from '../../../src/services/coding/runner.js';
import { nativePermissions } from '../../../src/services/NativePermissions.js';
import { CodingSession } from '../../../src/sessions/CodingSession.js';

const FAKE = resolve(__dirname, '../../fixtures/fake-mistral-agents-bridge.mjs');
let dir: string;
let project: string;
let logFile: string;
let store: ChatHistoryStore;
const sessions: CodingSession[] = [];

beforeEach(async () => {
  dir = mkdtempSync(join(tmpdir(), 'coding-mistral-'));
  project = join(dir, 'project');
  mkdirSync(project);
  logFile = join(dir, 'bridge.log');
  writeFileSync(logFile, '');
  store = new ChatHistoryStore(join(dir, 'chat.db'));
  await store.initialize();
  vi.stubEnv('SYNDATIS_MISTRAL_AGENTS_CMD', `"${process.execPath}" "${FAKE}"`);
  vi.stubEnv('SYNDATIS_MISTRAL_AGENTS_DIR', join(dir, 'home'));
  vi.stubEnv('SYNDATIS_MISTRAL_AGENTS_GRACE_MS', '100');
  vi.stubEnv('SYNDATIS_MISTRAL_AGENTS_IDLE_MS', '400');
  vi.stubEnv('MISTRAL_API_KEY', 'sk-test-key-0123456789');
  vi.stubEnv('FAKE_LOG', logFile);
  // A run with no connection looks through the saved ones: keep the user's own out of the test.
  vi.spyOn(ConnectionService, 'listConnections').mockResolvedValue([]);
});
afterEach(async () => {
  await Promise.all(sessions.splice(0).map((s) => s.shutdown()));
  await store.close();
  vi.unstubAllEnvs();
  vi.restoreAllMocks();
  rmSync(dir, { recursive: true, force: true });
});

const sent = () => readFileSync(logFile, 'utf8').trim().split('\n').filter(Boolean).map((line) => JSON.parse(line) as Record<string, any>);
const types = (events: SessionEvent[]) => events.map((e) => e.type);

async function make(access: 'read-only' | 'workspace-write' = 'workspace-write') {
  const runner = createCodingRunner({ 'mistral-agents': runMistralAgents });
  const session = new CodingSession(`ma-${sessions.length}`, { provider: 'mistral-agents', projectDirectory: project, projectId: 'general', taskId: 'general:default', access }, store, undefined, runner);
  sessions.push(session);
  const events: SessionEvent[] = [];
  session.sseInstrumentation.setOnEventCallback((event) => { events.push(event as SessionEvent); });
  return { session, events };
}
const status = (session: CodingSession) => session.getHead().status;

describe('a Mistral Agents chat', () => {
  it('answers, reads finished between turns, takes the next message in the same process, and keeps the conversation for a later run', async () => {
    const { session, events } = await make();
    void session.sendMessage('First question');
    await vi.waitFor(() => expect(status(session)).toBe('completed'), { timeout: 10_000 });
    expect(session.recentMessages(10).map((m) => [m.role, m.content.split('\n')[0]])).toEqual([['user', 'First question'], ['assistant', 'did: First question']]);
    const id = session.getHead().metadata?.providerSessionId as string;
    expect(id).toMatch(/^[0-9a-f-]{36}$/);

    // The run is still open: this goes to the same bridge.
    void session.sendMessage('Second question');
    await vi.waitFor(() => expect(session.recentMessages(10)).toHaveLength(4), { timeout: 10_000 });
    expect(sent().filter((m) => m.type === 'start')).toHaveLength(1);
    expect(session.lastAssistantText()).toBe('did: Second question');

    // Once the idle wait has passed the run is over; the next message starts a new one that replays the saved conversation.
    await vi.waitFor(() => expect(sent().some((m) => m.type === 'shutdown')).toBe(true), { timeout: 10_000 });
    await vi.waitFor(() => expect(types(events).filter((t) => t === 'done').length).toBeGreaterThanOrEqual(3), { timeout: 10_000 });
    void session.sendMessage('Third question');
    await vi.waitFor(() => expect(session.recentMessages(10)).toHaveLength(6), { timeout: 10_000 });
    const starts = sent().filter((m) => m.type === 'start');
    expect(starts).toHaveLength(2);
    expect(starts[1].history.filter((e: { type: string; role?: string }) => e.type === 'message' && e.role === 'user')).toHaveLength(2);
    expect(session.getHead().metadata?.providerSessionId).toBe(id);
    expect(types(events).filter((t) => t === 'error')).toEqual([]);
  }, 30_000); // three bridge runs and an idle wait: the 5 s default is too tight under load

  it('shows the running state while a turn runs and finished after it', async () => {
    vi.stubEnv('FAKE_TURN_MS', '300');
    const { session, events } = await make();
    void session.sendMessage('Slow one');
    await vi.waitFor(() => expect(status(session)).toBe('running'));
    await vi.waitFor(() => expect(status(session)).toBe('completed'), { timeout: 10_000 });
    expect(events.filter((e) => e.type === 'session_status').map((e) => (e.data as { status: string }).status).slice(0, 2)).toEqual(['running', 'completed']);
  });

  it('a message sent while a turn runs is steered into it or queued behind it, as the sender chose', async () => {
    vi.stubEnv('FAKE_TURN_MS', '500');
    const { session, events } = await make();
    void session.sendMessage('Main task');
    await vi.waitFor(() => expect(sent().some((m) => m.type === 'message')).toBe(true), { timeout: 10_000 });
    await session.sendMessage('with this too', undefined, { delivery: 'steer' });
    await session.sendMessage('and afterwards that', undefined, { delivery: 'queue' });
    await vi.waitFor(() => expect(session.lastAssistantText()).toBe('did: and afterwards that'), { timeout: 15_000 });
    const users = events.filter((e) => e.type === 'message_user').map((e) => e.data as Record<string, any>);
    expect(users.map((u) => [u.content.split('\n')[0], u.delivery])).toEqual([['Main task', undefined], ['with this too', 'steer'], ['and afterwards that', 'queue']]);
    expect(sent().filter((m) => m.type === 'start')).toHaveLength(1);
    expect(session.queuedMessages()).toEqual([]);
  });

  it('a read-only chat offers the reading tools only', async () => {
    const { session } = await make('read-only');
    void session.sendMessage('Look around');
    await vi.waitFor(() => expect(status(session)).toBe('completed'), { timeout: 10_000 });
    expect(sent()[0].tools.map((t: { name: string }) => t.name)).toEqual(['fs_read', 'fs_search', 'fs_glob']);
  });

  it('a stop ends the run and hands back what was queued', async () => {
    vi.stubEnv('FAKE_TURN_MS', '2000');
    const { session, events } = await make();
    const running = session.sendMessage('Long task');
    await vi.waitFor(() => expect(sent().some((m) => m.type === 'message')).toBe(true), { timeout: 10_000 });
    await session.sendMessage('queued one', undefined, { delivery: 'queue' });
    session.interrupt();
    await running;
    await vi.waitFor(() => expect(status(session)).toBe('interrupted'), { timeout: 10_000 });
    expect(events.filter((e) => e.type === 'message_unqueued').map((e) => (e.data as Record<string, unknown>).reason)).toEqual(['stopped']);
  });

  it('runs its file and shell tools under the native permission settings, without asking the user, when they allow the call', async () => {
    const authorize = vi.spyOn(nativePermissions, 'authorize');
    const { session, events } = await make();
    void session.sendMessage('This needs shell');
    await vi.waitFor(() => expect(status(session)).toBe('completed'), { timeout: 10_000 });
    expect(session.lastAssistantText()).toContain('hi-from-shell');
    expect(authorize).toHaveBeenCalledWith(expect.objectContaining({ name: 'shell_exec', arguments: { command: 'echo hi-from-shell' }, description: expect.any(String) }), expect.anything(), expect.anything());
    expect(types(events)).not.toContain('human_input_required');
  });

  it('refuses a call the permission settings deny, with no question to the user', async () => {
    vi.spyOn(nativePermissions, 'authorize').mockResolvedValue({ allowed: false, reason: 'No shell in this pack.' });
    const { session, events } = await make();
    void session.sendMessage('This needs shell');
    await vi.waitFor(() => expect(status(session)).toBe('completed'), { timeout: 10_000 });
    expect(session.lastAssistantText()).toContain('The user refused this call.');
    expect(types(events)).not.toContain('human_input_required');
  });

  it('a missing key is the chat\'s error, in plain words', async () => {
    vi.stubEnv('MISTRAL_API_KEY', '');
    vi.stubEnv('SYNDATIS_MISTRAL_AGENTS_CMD', '');
    vi.stubEnv('SYNDATIS_UV_BIN', process.execPath);
    const { session, events } = await make();
    await session.sendMessage('Hello').catch(() => {});
    await vi.waitFor(() => expect(status(session)).toBe('error'), { timeout: 10_000 });
    expect(events.find((e) => e.type === 'error')?.data).toMatchObject({ message: expect.stringContaining('No Mistral API key') });
  });
});
