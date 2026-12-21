/**
 * A Mistral Agents chat through the real CodingSession and the runner's
 * dispatch (createCodingRunner), against the fake `vibe-acp`: turns complete
 * and the session reads finished, a read-only chat refuses edits and commands
 * without asking and allows a read, a workspace-write chat puts its calls to
 * the user's permission packs (allowed by default, a deny refused, an ask rule
 * waiting for the user), a stop cancels the turn and hands queued
 * messages back, a later run resumes the saved provider session with
 * `session/resume`, deleting a session leaves any legacy Mistral Agents
 * history directory alone, and a missing binary is the session's error.
 */
import { existsSync, mkdirSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';

import { setWorkspaceRegistry, WorkspaceRegistry } from '@syndatis-agent/core/services';
import { defaultSettings } from '@syndatis-agent/permissions';
import type { SessionEvent } from '@syndatis-agent/session-view';

import { ChatHistoryStore } from '../../../src/services/ChatHistoryStore.js';
import { createCodingRunner } from '../../../src/services/coding/runner.js';
import { nativePermissions } from '../../../src/services/NativePermissions.js';
import { CodingSession } from '../../../src/sessions/CodingSession.js';
import { SessionManager } from '../../../src/sessions/SessionManager.js';
import { fakeVibe } from '../../fixtures/vibe-test.js';

let fake: ReturnType<typeof fakeVibe>;
let dir: string;
let project: string;
let store: ChatHistoryStore;
const sessions: CodingSession[] = [];

beforeEach(async () => {
  fake = fakeVibe();
  dir = fake.dir;
  project = join(dir, 'project');
  mkdirSync(project);
  store = new ChatHistoryStore(join(dir, 'chat.db'));
  await store.initialize();
});
afterEach(async () => {
  await Promise.all(sessions.splice(0).map((s) => s.shutdown()));
  await store.close();
  await nativePermissions.saveSettings(defaultSettings());
  fake.close();
  setWorkspaceRegistry(null);
  rmSync(dir, { recursive: true, force: true });
});

function make(access: 'read-only' | 'workspace-write' = 'workspace-write') {
  const runner = createCodingRunner();
  const session = new CodingSession(`vibe-${sessions.length}`, { provider: 'mistral-agents', projectDirectory: project, projectId: 'general', taskId: 'general:default', access }, store, undefined, runner);
  sessions.push(session);
  const events: SessionEvent[] = [];
  session.sseInstrumentation.setOnEventCallback((event) => { events.push(event as SessionEvent); });
  return { session, events };
}
const status = (session: CodingSession) => session.getHead().status;
const outcomes = () => fake.logged().flatMap((entry) => entry.result?.outcome ? [entry.result.outcome] : []);
const requestMethods = () => fake.requests().map(({ method }) => method);

describe('a Mistral Agents chat on vibe-acp', () => {
  it('answers a turn and finishes with the session status completed', async () => {
    const { session, events } = make();
    await session.sendMessage('Hello Vibe');
    await vi.waitFor(() => expect(status(session)).toBe('completed'), { timeout: 10_000 });
    expect(session.recentMessages(10).map((m) => [m.role, m.content])).toEqual([['user', 'Hello Vibe'], ['assistant', 'did: Hello Vibe']]);
    expect(session.getHead().metadata?.providerSessionId).toBe('sess-new');
    expect(events.filter((e) => e.type === 'error')).toEqual([]);
  });

  it('a read-only chat allows a read and refuses an edit and a command without asking the user', async () => {
    const { session, events } = make('read-only');
    await session.sendMessage('tool kind=read at=inside.txt effect=file_read');
    await session.sendMessage('tool kind=edit at=inside.txt');
    await session.sendMessage('tool kind=execute');
    await vi.waitFor(() => expect(status(session)).toBe('completed'), { timeout: 10_000 });
    expect(outcomes()).toEqual([
      { outcome: 'selected', optionId: 'allow_once' },
      { outcome: 'selected', optionId: 'reject_once' },
      { outcome: 'selected', optionId: 'reject_once' },
    ]);
    expect(events.filter((e) => e.type === 'human_input_required')).toEqual([]);
    expect(events.filter((e) => e.type === 'notice').map((e) => (e.data as Record<string, unknown>).message))
      .toContain('This run is read-only. Edits and commands are refused.');
  });

  it('a workspace-write chat runs commands and edits the default permission pack allows, without asking', async () => {
    const { session, events } = make('workspace-write');
    await session.sendMessage('tool kind=execute name=bash');
    await session.sendMessage('tool kind=edit name=edit at=inside.txt');
    await vi.waitFor(() => expect(status(session)).toBe('completed'), { timeout: 10_000 });
    expect(outcomes()).toEqual([
      { outcome: 'selected', optionId: 'allow_once' },
      { outcome: 'selected', optionId: 'allow_once' },
    ]);
    expect(events.filter((e) => e.type === 'human_input_required')).toEqual([]);
  });

  it('a workspace-write chat follows the active pack: a denied command is refused, an ask rule waits for the user', async () => {
    const settings = defaultSettings();
    settings.packs.push({ id: 'vibe-test', name: 'Vibe test', description: 'Deny the shell, ask before edits.', rules: [
      { tool: 'shell_exec', effect: 'deny', reason: 'No shell here.' },
      { tool: 'fs_edit', effect: 'ask', reason: 'Edits need a look.' },
    ] });
    settings.activePackId = 'vibe-test';
    await nativePermissions.saveSettings(settings);
    const { session, events } = make('workspace-write');
    await session.sendMessage('tool kind=execute name=bash');
    await vi.waitFor(() => expect(status(session)).toBe('completed'), { timeout: 10_000 });
    expect(events.filter((e) => e.type === 'human_input_required')).toEqual([]);

    const asked = session.sendMessage('tool kind=edit name=edit at=inside.txt');
    await vi.waitFor(() => expect(status(session)).toBe('waiting-input'), { timeout: 10_000 });
    const pending = nativePermissions.snapshot().pending;
    expect(pending.map((row) => [row.sessionId, row.tool.name, row.tool.arguments.vibeTool, row.tool.arguments.path]))
      .toEqual([[session.id, 'fs_edit', 'edit', 'inside.txt']]);
    const options = (session.getPendingInput()!.data as { options: Array<{ name: string; label: string }> }).options;
    expect(session.provideInput(options.find((o) => o.label === 'Allow once')!.name)).toBe(true);
    await asked;
    await vi.waitFor(() => expect(status(session)).toBe('completed'), { timeout: 10_000 });

    expect(outcomes()).toEqual([
      { outcome: 'selected', optionId: 'reject_once' },
      { outcome: 'selected', optionId: 'allow_once' },
    ]);
    expect(nativePermissions.snapshot().pending).toEqual([]);
  });

  it('a stop cancels the turning session and hands the queued message back undelivered', async () => {
    vi.stubEnv('FAKE_TURN_MS', '3000');
    const { session, events } = make();
    const running = session.sendMessage('Long task');
    await vi.waitFor(() => expect(requestMethods()).toContain('session/prompt'), { timeout: 10_000 });
    await session.sendMessage('queued one', undefined, { delivery: 'queue' });
    await vi.waitFor(() => expect(session.queuedMessages()).toHaveLength(1));
    session.interrupt();
    await running;
    await vi.waitFor(() => expect(status(session)).toBe('interrupted'), { timeout: 10_000 });
    expect(requestMethods()).toContain('session/cancel');
    expect(fake.requests().filter(({ method }) => method === 'session/prompt')).toHaveLength(1);
    expect(events.filter((e) => e.type === 'message_unqueued').map((e) => (e.data as Record<string, unknown>).reason)).toEqual(['stopped']);
    expect(session.queuedMessages()).toEqual([]);
  });

  it('resumes the saved provider session with session/resume on the next run', async () => {
    const { session } = make();
    await session.sendMessage('First');
    await vi.waitFor(() => expect(status(session)).toBe('completed'), { timeout: 10_000 });
    expect(session.getHead().metadata?.providerSessionId).toBe('sess-new');
    await session.sendMessage('Second');
    await vi.waitFor(() => expect(status(session)).toBe('completed'), { timeout: 10_000 });
    expect(fake.requests().filter(({ method }) => method === 'session/resume').map(({ params }) => params.sessionId)).toEqual(['sess-new']);
    expect(requestMethods().filter((method) => method === 'session/new')).toHaveLength(1);
    expect(session.lastAssistantText()).toBe('did: Second');
  });

  it('deleting a session leaves a legacy Mistral Agents history directory untouched', async () => {
    const home = join(dir, 'home');
    mkdirSync(join(home, '.synagent'), { recursive: true });
    vi.stubEnv('HOME', home);
    const registry = new WorkspaceRegistry(join(dir, 'workspace.json'));
    registry.ensureDefaults();
    setWorkspaceRegistry(registry);
    const chats = new ChatHistoryStore(join(dir, 'delete-chat.db'));
    await chats.initialize();
    const manager = new SessionManager({} as never, chats);
    try {
      const first = await manager.createCodingSession({ provider: 'mistral-agents', projectDirectory: project, access: 'read-only' });
      expect(await manager.deleteSession(first)).toBe(true);
      expect(existsSync(join(home, '.synagent', 'mistral-agents'))).toBe(false);

      const legacy = join(home, '.synagent', 'mistral-agents', 'conversations', 'old-chat.jsonl');
      mkdirSync(join(legacy, '..'), { recursive: true });
      writeFileSync(legacy, '{"type":"message","role":"user","content":"old"}\n');
      const second = await manager.createCodingSession({ provider: 'mistral-agents', projectDirectory: project, access: 'read-only' });
      expect(await manager.deleteSession(second)).toBe(true);
      expect(existsSync(legacy)).toBe(true);
      expect(readFileSync(legacy, 'utf8')).toContain('old');
    } finally {
      await manager.shutdown();
      await chats.close();
    }
  });

  it('a missing vibe-acp binary is the session error, naming vibe-acp and not an API key', async () => {
    vi.stubEnv('SYNDATIS_VIBE_BIN', join(dir, 'missing-vibe-acp'));
    const { session, events } = make();
    await session.sendMessage('Hello').catch(() => {});
    await vi.waitFor(() => expect(status(session)).toBe('error'), { timeout: 10_000 });
    const error = events.find((e) => e.type === 'error')?.data as { message: string };
    expect(error.message).toContain('vibe-acp');
    expect(error.message).not.toMatch(/No Mistral API key/);
  });
});
