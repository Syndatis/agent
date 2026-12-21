import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { dirname, join, resolve } from 'node:path';

import { RoundRobinHardwareQueue, setHardwareQueueProvider } from '@syndatis-agent/core/services';
import type { CodingSessionParams, SessionMessage } from '@syndatis-agent/session-view';


import { ChatHistoryStore } from '../../../src/services/ChatHistoryStore.js';
import { runCodingAgent, type AskQuestionWithChoices, type CodingRunner } from '../../../src/services/coding/runner.js';
import { CodingSession } from '../../../src/sessions/CodingSession.js';

let dir: string;
let store: ChatHistoryStore;
const sessions: CodingSession[] = [];
beforeEach(async () => {
  dir = mkdtempSync(join(tmpdir(), 'coding-session-'));
  store = new ChatHistoryStore(join(dir, 'chat.db'));
  await store.initialize();
});
afterEach(async () => {
  vi.unstubAllEnvs();
  await Promise.all(sessions.splice(0).map((s) => s.shutdown()));
  await store.close();
  rmSync(dir, { recursive: true, force: true });
});
function make(id: string, runner: CodingRunner, access: CodingSessionParams['access'] = 'read-only', provider: CodingSessionParams['provider'] = 'codex') {
  const session = new CodingSession(id, { provider, projectDirectory: dir, projectId: 'general', taskId: 'general:default', access }, store, undefined, runner);
  sessions.push(session);
  return session;
}

test('persists provider identity, transcript and tool events and resumes the provider conversation', async () => {
  const first = make('one', async (_run, emit) => {
    emit({ type: 'provider_session', data: { id: 'provider-123' } });
    emit({ type: 'tool_call', data: { id: 'tool-1', name: 'command_execution', arguments: 'git status' } });
    emit({ type: 'tool_result', data: { id: 'tool-1', result: 'clean' } });
    emit({ type: 'message_assistant', data: { content: 'Verified the checkout.' } });
  });
  await first.persist();
  await first.sendMessage('Inspect this checkout');
  const saved = await store.getHistory('one');
  expect(saved.externalState?.providerSessionId).toBe('provider-123');
  expect(saved.activityStatus).toBe('completed');
  // Events are stored one by one in session_events, not as one JSON column.
  const stored = await store.readEvents('one');
  expect(JSON.stringify(stored)).toContain('git status');
  expect((await store.listActivity())[0]).toMatchObject({ kind: 'codex', summary: 'Verified the checkout.', status: 'completed' });
  const runner = vi.fn<CodingRunner>().mockResolvedValue(undefined);
  const resumed = new CodingSession('one', first.params, store, { messages: saved.messages as unknown as SessionMessage[], state: saved.externalState, events: await store.readEventTail('one', 100) }, runner);
  sessions.push(resumed);
  await resumed.sendMessage('Continue');
  expect(runner.mock.calls[0][0].providerSessionId).toBe('provider-123');
  expect((await store.getHistory('one')).messages.map((m) => m.content)).toEqual(['Inspect this checkout', 'Verified the checkout.', 'Continue']);
});

test('restarted active work becomes interrupted, never completed or silently relaunched', () => {
  const runner = vi.fn<CodingRunner>();
  const resumed = new CodingSession('restart', { provider: 'codex', projectDirectory: dir }, store, { messages: [], state: { status: 'running', providerSessionId: 'existing' } }, runner);
  sessions.push(resumed);
  expect(resumed.status).toBe('interrupted');
  expect(resumed.getSnapshot().error).toContain('restarted');
  expect(runner).not.toHaveBeenCalled();
});

test('requires an exact approval token, replays pending input, and cancels permission waits', async () => {
  let allowed: boolean | undefined;
  const session = make('approval', async (_run, _emit, permission) => { allowed = await permission('Bash', { command: 'pnpm test' }); });
  const turn = session.sendMessage('Test');
  await vi.waitFor(() => expect(session.status).toBe('waiting-input'));
  const pending = session.getPendingInput()!;
  expect(session.provideInput('allow:old-request')).toBe(false);
  const option = (pending.data as { options: Array<{ name: string }> }).options[0].name;
  expect(session.provideInput(option)).toBe(true);
  expect(session.provideInput(option)).toBe(false);
  await turn;
  expect(allowed).toBe(true);
  const second = session.sendMessage('Test again');
  await vi.waitFor(() => expect(session.status).toBe('waiting-input'));
  session.interrupt();
  await second;
  expect(allowed).toBe(false);
  expect(session.status).toBe('interrupted');
  expect(session.getPendingInput()).toBeUndefined();
});

test('relays a multiple-choice question and returns the chosen option to the runner', async () => {
  let answer: string | null | undefined;
  const session = make('question', async (_run, _emit, _permission, _signal, askQuestion) => {
    answer = await askQuestion!('Which library?', [
      { name: 'a', label: 'date-fns' },
      { name: 'b', label: 'luxon' },
    ]);
  });
  const turn = session.sendMessage('Ask me something');
  await vi.waitFor(() => expect(session.status).toBe('waiting-input'));
  const pending = session.getPendingInput()!;
  expect((pending.data as { prompt: string }).prompt).toBe('Which library?');
  expect((pending.data as { options: Array<{ label: string }> }).options.map((o) => o.label)).toEqual(['date-fns', 'luxon']);
  // A stale token is refused; the real option resolves the awaiting runner.
  expect(session.provideInput('nonexistent')).toBe(false);
  expect(session.provideInput('b')).toBe(true);
  await turn;
  expect(answer).toBe('b');
  expect(session.status).toBe('completed');
});

test('relays a several-choice question and returns every chosen option, in the order listed', async () => {
  let answer: string[] | null | undefined;
  const session = make('multi-question', async (_run, _emit, _permission, _signal, askQuestion) => {
    answer = await (askQuestion as AskQuestionWithChoices).choose('Which features?', [
      { name: 'a', label: 'lint' }, { name: 'b', label: 'types' }, { name: 'c', label: 'tests' },
    ]);
  });
  const turn = session.sendMessage('Ask me something');
  await vi.waitFor(() => expect(session.status).toBe('waiting-input'));
  expect((session.getPendingInput()!.data as { multiple?: boolean }).multiple).toBe(true);
  // Nothing, an unknown name and an empty list are refused; the question stays open.
  expect(session.provideChoices([])).toBe(false);
  expect(session.provideChoices(['a', 'nonexistent'])).toBe(false);
  expect(session.status).toBe('waiting-input');
  expect(session.provideChoices(['c', 'a'])).toBe(true);
  await turn;
  expect(answer).toEqual(['a', 'c']);
  expect(session.status).toBe('completed');
});

test('a single-choice question is answered by one option only, and a several-choice one takes a lone option as its only pick', async () => {
  const answers: Array<string | string[] | null> = [];
  const session = make('mixed', async (_run, _emit, _permission, _signal, askQuestion) => {
    const options = [{ name: 'a', label: 'one' }, { name: 'b', label: 'two' }];
    answers.push(await askQuestion!('Single?', options));
    answers.push(await (askQuestion as AskQuestionWithChoices).choose('Several?', options));
  });
  const turn = session.sendMessage('Ask me');
  await vi.waitFor(() => expect(session.getPendingInput()).toBeDefined());
  expect((session.getPendingInput()!.data as { multiple?: boolean }).multiple).toBeUndefined();
  expect(session.provideChoices(['a', 'b'])).toBe(false);
  expect(session.provideInput('b')).toBe(true);
  await vi.waitFor(() => expect((session.getPendingInput()?.data as { prompt?: string } | undefined)?.prompt).toBe('Several?'));
  // A client that knows nothing of several-choice questions answers with one option.
  expect(session.provideInput('b')).toBe(true);
  await turn;
  expect(answers).toEqual(['b', ['b']]);
});

test.each(['Codex asks asynchronously freeform', 'Codex needs input'])('relays %s through the real runner and session input', async (prompt) => {
  vi.stubEnv('SYNDATIS_CODEX_BIN', resolve(__dirname, '../../fixtures/fake-codex-app-server.mjs'));
  vi.stubEnv('SYNDATIS_CODEX_GRACE_MS', '20');
  const session = make('codex-question', runCodingAgent);
  const turn = session.sendMessage(prompt);
  await vi.waitFor(() => expect(session.getPendingInput()).toBeDefined());
  const first = session.getPendingInput()!.data as { prompt: string; options: Array<{ name: string; label: string }> };
  expect(first.prompt).toContain('Which limits?');
  if (prompt.includes('needs input')) {
    expect(session.provideInput(first.options[1].name)).toBe(true);
    await vi.waitFor(() => expect((session.getPendingInput()?.data as { prompt?: string } | undefined)?.prompt).toBe('Notes: Any constraints?'));
  }
  const pending = session.getPendingInput()!.data as { options: Array<{ name: string; label: string }> };
  const reply = pending.options.find((o) => o.label === 'Reply')!;
  expect(reply).toBeDefined();
  expect(session.provideInput(reply.name)).toBe(false);
  expect(session.provideInput(reply.name, { answer: '   ' })).toBe(false);
  expect(session.provideInput(reply.name, { answer: 'Preserve the logs' })).toBe(true);
  await turn;
  expect(session.getPendingInput()).toBeUndefined();
  expect(session.status, session.getSnapshot().error).toBe('completed');
  const saved = await store.getHistory(session.id);
  if (prompt.includes('asynchronously')) {
    expect(saved.messages.some((m) => m.role === 'user' && String(m.content).includes('Preserve the logs'))).toBe(true);
  }
});

test.each(['stop', 'exit'])('withdraws an async Codex question on %s and preserves the final status', async (action) => {
  vi.stubEnv('SYNDATIS_CODEX_BIN', resolve(__dirname, '../../fixtures/fake-codex-app-server.mjs'));
  vi.stubEnv('FAKE_TURN_MS', '200');
  const session = make('codex-question-ended', runCodingAgent);
  const turn = session.sendMessage(`Codex asks asynchronously${action === 'exit' ? ' and exits' : ''}`);
  await vi.waitFor(() => expect(session.getPendingInput()).toBeDefined());
  if (action === 'stop') session.interrupt();
  await turn;
  expect(session.getPendingInput()).toBeUndefined();
  expect(session.status).toBe(action === 'stop' ? 'interrupted' : 'error');
});

test('rejects a second turn in the same session, but lets another session share the directory with a notice', async () => {
  const wait: CodingRunner = async (_run, _emit, _permission, signal) => new Promise<void>((resolve) => {
    if (signal.aborted) resolve(); else signal.addEventListener('abort', () => resolve(), { once: true });
  });
  const first = make('writer', wait, 'workspace-write');
  const second = make('reader', async () => {});
  const notices: unknown[] = [];
  second.sseInstrumentation.setOnEventCallback((event) => {
    if ((event as { type?: string }).type === 'notice') notices.push((event as { data?: unknown }).data);
  });
  const turn = first.sendMessage('Change');
  expect(() => first.sendMessage('Again')).toThrow('already running');
  await second.sendMessage('Inspect');
  expect(second.status).toBe('completed');
  expect(notices).toContainEqual(expect.objectContaining({ level: 'info', message: expect.stringContaining('writer') }));
  first.interrupt();
  await turn;
});

test('persists runner failures and concurrent session writes without nested SQLite transactions', async () => {
  const first = make('a', async () => { throw new Error('Login required'); });
  const second = make('b', async (_run, emit) => { emit({ type: 'message_assistant', data: { content: 'Done' } }); });
  await Promise.all([first.sendMessage('A'), second.sendMessage('B')]);
  expect(first.status).toBe('error');
  expect((await store.getHistory('a')).externalState?.error).toBe('Login required');
  expect((await store.listActivity()).map((s) => s.id).sort()).toEqual(['a', 'b']);
});

test('the status is announced when it changes, not after every event', async () => {
  // After every event, one delegate's log held 25,000 identical "running" announcements.
  const runner = vi.fn<CodingRunner>(async (_run, emit) => {
    for (let i = 0; i < 20; i++) {
      emit({ type: 'tool_call', data: { id: `t${i}`, name: 'command_execution', arguments: { command: 'ls' } } });
      emit({ type: 'tool_result', data: { id: `t${i}`, name: 'command_execution', result: 'ok' } });
    }
  });
  const session = make('status', runner);
  await session.sendMessage('go');
  const statuses = session.sseInstrumentation.exportLog()
    .map((b) => b.event as { type: string; data?: { status?: string } })
    .filter((e) => e.type === 'session_status')
    .map((e) => e.data?.status);
  expect(statuses.filter((s) => s === 'running')).toHaveLength(1);
  expect(statuses.length).toBeLessThanOrEqual(3);
});

test('while a run waits on background work the session is answerable, and a reply joins the same run', async () => {
  const received: string[] = [];
  const runner = vi.fn<CodingRunner>(async (run, emit) => {
    for await (const text of run.input!) {
      received.push(text);
      if (received.length === 1) {
        emit({ type: 'message_assistant', data: { content: 'Launched a reviewer.' } });
        emit({ type: 'coding_turn_end', data: { background: ['Review the PR'] } });
      } else {
        emit({ type: 'message_assistant', data: { content: 'Still reviewing.' } });
        run.input!.close();
      }
    }
  });
  const session = make('background', runner);
  const run = session.sendMessage('Launch a reviewer');
  await vi.waitFor(() => expect(session.status).toBe('completed'));
  // Saved at the next checkpoint (CHECKPOINT_MS, 2 s).
  await vi.waitFor(async () => expect((await store.getHistory('background')).externalState?.background).toEqual(['Review the PR']), { timeout: 5_000 });

  // Not "already running": the reply goes into the live run.
  await session.sendMessage('Is it done?');
  await run;
  expect(runner).toHaveBeenCalledTimes(1);
  expect(received).toEqual(['Launch a reviewer', 'Is it done?']);
  expect(session.recentMessages(Infinity).map((m) => m.content)).toEqual([
    'Launch a reviewer', 'Launched a reviewer.', 'Is it done?', 'Still reviewing.',
  ]);
  expect(session.status).toBe('completed');
  expect((await store.getHistory('background')).externalState?.background).toBeUndefined();
});

test('a background task waking the agent makes the session busy again', async () => {
  let wake!: () => void;
  const woken = new Promise<void>((resolve) => { wake = resolve; });
  const session = make('wake', async (_run, emit) => {
    emit({ type: 'coding_turn_end', data: { background: ['Review the PR'] } });
    await woken;
    emit({ type: 'coding_turn_start', data: {} });
    emit({ type: 'message_assistant', data: { content: 'The review is in.' } });
  });
  const run = session.sendMessage('Launch');
  await vi.waitFor(() => expect(session.status).toBe('completed'));
  wake();
  await vi.waitFor(() => expect(session.recentMessages(1)[0]?.content).toBe('The review is in.'));
  await run;
  expect(session.status).toBe('completed');
});

test('background work lost to a server restart is reported, not silently dropped', () => {
  const resumed = new CodingSession('lost', { provider: 'claude-code', projectDirectory: dir }, store, {
    messages: [], state: { status: 'completed', providerSessionId: 'p', background: ['Review the PR'] },
  }, vi.fn<CodingRunner>());
  sessions.push(resumed);
  expect(resumed.status).toBe('interrupted');
  expect(resumed.getSnapshot().error).toContain('Review the PR');
});

test('an unattended session hands its runs the idle limit; an attended one does not', async () => {
  const seen: Array<number | undefined> = [];
  const runner: CodingRunner = async (run) => { seen.push(run.idleEndMs); };
  const attended = make('attended', runner);
  await attended.sendMessage('Go');
  const unattended = make('unattended', runner);
  unattended.endIdleRunsAfter(20 * 60_000);
  await unattended.sendMessage('Go');
  expect(seen).toEqual([undefined, 20 * 60_000]);
});

test('what a run took on the hardware queue it gives back when the run ends', async () => {
  const queue = new RoundRobinHardwareQueue();
  setHardwareQueueProvider(queue);
  try {
    // The agent takes the GPU through the knowledge bridge, under this
    // session's id, and ends its run without releasing it.
    const runner = vi.fn<CodingRunner>().mockImplementation(async (run) => {
      await queue.acquire(run.sessionId!, 'gpu');
    });
    const session = make('held', runner);
    await session.sendMessage('benchmark it');
    expect(runner).toHaveBeenCalled();
    expect(queue.status('gpu')[0].inUse).toBe(0);
  } finally {
    setHardwareQueueProvider(undefined);
  }
});

test('a read-only Claude Code session says once that it has no shell', async () => {
  const noticesOf = (session: CodingSession) => {
    const seen: string[] = [];
    session.sseInstrumentation.setOnEventCallback((event) => {
      const { type, data } = event as { type?: string; data?: { message?: string } };
      if (type === 'notice') seen.push(String(data?.message));
    });
    return seen;
  };
  const reader = make('claude-reader', async () => {}, 'read-only', 'claude-code');
  const readerNotices = noticesOf(reader);
  await reader.sendMessage('Inspect');
  await reader.sendMessage('And again');
  expect(readerNotices).toEqual(['Read-only: Claude Code has Read, Glob, Grep only, and no shell, so it cannot run commands.']);
  expect(reader.getHead().metadata).toMatchObject({ access: 'read-only', externalProvider: 'claude-code' });

  const writer = make('claude-writer', async () => {}, 'workspace-write', 'claude-code');
  const writerNotices = noticesOf(writer);
  await writer.sendMessage('Change');
  const codex = make('codex-reader', async () => {});
  const codexNotices = noticesOf(codex);
  await codex.sendMessage('Inspect');
  expect(writerNotices).toEqual([]);
  expect(codexNotices).not.toContain(expect.stringContaining('no shell'));
});

test.each(['automatic', 'environment', 'session'] as const)('assembles the Codex %s decision and emits one persisted notice per run', async (source) => {
  vi.stubEnv('GIT_CEILING_DIRECTORIES', dirname(dir));
  vi.stubEnv('SYNDATIS_CODEX_SKIP_GIT_CHECK', source === 'environment' ? '1' : '');
  const runner = vi.fn<CodingRunner>().mockResolvedValue(undefined);
  const session = make('git-check', runner);
  if (source === 'session') session.params.skipGitRepoCheck = true;
  await session.sendMessage('Answer');
  await session.sendMessage('Again');
  expect(runner.mock.calls.map(([run]) => run.skipGitRepoCheck)).toEqual([true, true]);
  const notices = (await store.readEvents(session.id)).map((e) => e.event).filter((e) => e.type === 'notice');
  expect(notices).toHaveLength(2);
  const reason = { automatic: 'not inside a Git repository', environment: 'SYNDATIS_CODEX_SKIP_GIT_CHECK=1', session: 'session operator' }[source];
  expect(notices[0].data).toMatchObject({ message: expect.stringContaining(reason) });
  expect(notices[1].data).toEqual(notices[0].data);
  expect((await store.getHistory(session.id)).agentConfig?.skipGitRepoCheck).toBe(source === 'session' ? true : undefined);
});

test.each(['codex', 'claude-code'] as const)('applies skills to %s coding delegations, scopes and materializes in the destination, with no extra model run', async (provider) => {
  const knowledge = await import('@syndatis-agent/core/services/knowledge/index');
  const { writeSkill } = await import('@syndatis-agent/core/plugins/builtin/knowledge-base/skills-store');
  const { InMemoryKnowledgeStore } = await import(new URL('../../../../core/test/unit/knowledgeStoreFake.ts', import.meta.url).href);
  const { createSubagentsPlugin } = await import('@syndatis-agent/core/plugins/builtin/subagents/index');
  const { runWithSubagentHost } = await import('@syndatis-agent/core/lib/subagent-host');
  const { runWithWorkspaceScope } = await import('@syndatis-agent/core/services/workspace/scope-context');
  const { readFileSync } = await import('node:fs');
  knowledge.configureKnowledgeBase(knowledge.resolveKnowledgeConfig({}, {})); knowledge.setKnowledgeStoreForTests(new InMemoryKnowledgeStore());
  try {
    await writeSkill((await knowledge.openKnowledgeBase()).kb!, { name: 'review-contract', summary: 'Review an API contract.', when: 'When verifying API behavior.',
      keywords: ['contract'], body: 'Check argument types and exact wire results.', scope: 'project', scopeId: 'general', files: [{ path: 'fixtures/example.txt', text: 'example\n' }] });
    const runner = vi.fn<CodingRunner>(async (run) => {
      expect(run.prompt).toContain('Check argument types and exact wire results.');
      const fileDir = run.prompt.match(/Files: ([^\n]+)/)![1];
      expect(fileDir.startsWith(dir)).toBe(true);
      expect(readFileSync(join(fileDir, 'fixtures/example.txt'), 'utf8')).toBe('example\n');
      expect(run.access).toBe('read-only');
    });
    const session = make(`skills-${provider}`, runner, 'read-only', provider); const askModel = vi.fn();
    const delegate = vi.fn(async (request: { instruction: string }) => { await session.sendMessage(request.instruction); return { ok: true, report: 'verified', sessionId: session.id }; });
    const tool = createSubagentsPlugin().tools.find((t) => t.name === 'run_coding_agent')!;
    const result = await runWithWorkspaceScope({ projectId: 'general', taskId: 'general:default' }, () => runWithSubagentHost({ emit: () => {}, askModel, runCodingAgent: delegate }, () => tool.executor({ provider, instruction: '/skill review-contract' })));
    expect(JSON.parse(result as string).ok).toBe(true); expect(runner).toHaveBeenCalledTimes(1); expect(askModel).not.toHaveBeenCalled();
    expect(session.sseInstrumentation.getRecentEvents(100).filter((e) => e.type === 'executor_notice' && (e.data as any).kind === 'skill_applied')).toHaveLength(1);
    const second = vi.fn<CodingRunner>().mockResolvedValue(undefined);
    const other = new CodingSession('skills-other', { provider, projectDirectory: dir, projectId: 'other', taskId: 'other:default' }, store, undefined, second); sessions.push(other);
    await other.sendMessage('/skill review-contract'); expect(second.mock.calls[0][0].prompt).toBe('/skill review-contract');
    await session.shutdown();
  } finally { knowledge.setKnowledgeStoreForTests(null); }
});

test('matches a follow-up user message inside the same live Claude run', async () => {
  const knowledge = await import('@syndatis-agent/core/services/knowledge/index');
  const { writeSkill } = await import('@syndatis-agent/core/plugins/builtin/knowledge-base/skills-store');
  const { InMemoryKnowledgeStore } = await import(new URL('../../../../core/test/unit/knowledgeStoreFake.ts', import.meta.url).href);
  knowledge.configureKnowledgeBase(knowledge.resolveKnowledgeConfig({}, {})); knowledge.setKnowledgeStoreForTests(new InMemoryKnowledgeStore());
  try {
    await writeSkill((await knowledge.openKnowledgeBase()).kb!, { name: 'review-contract', summary: 'Review an API contract.', when: 'When verifying API behavior.',
      keywords: ['contract'], body: 'Check follow-up input.', scope: 'project', scopeId: 'general' });
    const received: string[] = []; const runner = vi.fn<CodingRunner>(async (run, emit) => {
      for await (const prompt of run.input!) {
        received.push(prompt);
        if (received.length === 1) emit({ type: 'coding_turn_end', data: { background: ['Review contract'] } });
        else break;
      }
    });
    const session = make('skills-followup', runner, 'read-only', 'claude-code');
    const first = session.sendMessage('Hello');
    await vi.waitFor(() => expect(session.status).toBe('completed'));
    const next = session.sendMessage('/skill review-contract');
    await Promise.all([first, next]);
    expect(received[0]).not.toContain('Check follow-up input.'); expect(received[1]).toContain('Check follow-up input.'); expect(runner).toHaveBeenCalledTimes(1);
  } finally { knowledge.setKnowledgeStoreForTests(null); }
});

test('retains prepared skills and records input once when a live run closes during selection', async () => {
  const knowledge = await import('@syndatis-agent/core/services/knowledge/index');
  const { writeSkill } = await import('@syndatis-agent/core/plugins/builtin/knowledge-base/skills-store');
  const { InMemoryKnowledgeStore } = await import(new URL('../../../../core/test/unit/knowledgeStoreFake.ts', import.meta.url).href);
  knowledge.configureKnowledgeBase(knowledge.resolveKnowledgeConfig({}, {})); knowledge.setKnowledgeStoreForTests(new InMemoryKnowledgeStore());
  try {
    const kb = (await knowledge.openKnowledgeBase()).kb!;
    await writeSkill(kb, { name: 'review-contract', summary: 'Review an API contract.', when: 'When verifying API behavior.',
      keywords: ['contract'], body: 'Retain this prepared procedure.', scope: 'project', scopeId: 'general' });
    let finishRun!: () => void;
    const finishing = new Promise<void>((resolve) => { finishRun = resolve; });
    const runner = vi.fn<CodingRunner>(async (run, emit) => {
      if (run.prompt.startsWith('Hello')) {
        emit({ type: 'coding_turn_end', data: { background: ['Background work'] } });
        await finishing;
      }
    });
    const session = make('skills-closing', runner, 'read-only', 'claude-code');
    const first = session.sendMessage('Hello');
    await vi.waitFor(() => expect(session.status).toBe('completed'));
    let finishRead!: () => void;
    const reading = new Promise<void>((resolve) => { finishRead = resolve; });
    const get = kb.get.bind(kb); const blocked = vi.spyOn(kb, 'get').mockImplementation(async (id) => { await reading; return get(id); });
    const next = session.sendMessage('/skill review-contract');
    await vi.waitFor(() => expect(blocked).toHaveBeenCalled());
    finishRun(); await first; finishRead(); await next;
    expect(runner).toHaveBeenCalledTimes(2);
    expect(runner.mock.calls[1][0].prompt).toContain('Retain this prepared procedure.');
    await session.persist();
    expect((await store.getHistory(session.id)).messages.map((m) => m.content)).toEqual(['Hello', '/skill review-contract']);
    expect(session.sseInstrumentation.getRecentEvents(100).filter((e) => e.type === 'executor_notice' && (e.data as any).kind === 'skill_applied')).toHaveLength(1);
  } finally { knowledge.setKnowledgeStoreForTests(null); }
});

test('the working directory moves from the next run on, except while a run is live or a Claude Code conversation exists', async () => {
  const other = mkdtempSync(join(tmpdir(), 'coding-session-other-'));
  try {
    const directories: string[] = [];
    let release: (() => void) | undefined;
    const codex = make('wd-codex', async (run, emit) => {
      directories.push(run.projectDirectory);
      emit({ type: 'provider_session', data: { id: 'thread-1' } });
      if (directories.length === 1) await new Promise<void>((resolve) => { release = resolve; });
    });
    const first = codex.sendMessage('First');
    await vi.waitFor(() => expect(release).toBeDefined());
    expect(() => codex.setWorkingDirectory(other)).toThrow(/running/);
    release!();
    await first;
    // A Codex thread resumes in any directory.
    codex.setWorkingDirectory(other);
    await codex.sendMessage('Second');
    expect(directories).toEqual([dir, other]);

    const claude = make('wd-claude', async (_run, emit) => { emit({ type: 'provider_session', data: { id: 'claude-1' } }); }, 'read-only', 'claude-code');
    claude.setWorkingDirectory(other);
    expect(claude.params.projectDirectory).toBe(other);
    claude.setWorkingDirectory(dir);
    await claude.sendMessage('Go');
    expect(() => claude.setWorkingDirectory(other)).toThrow(/keeps this conversation/);
    expect(claude.params.projectDirectory).toBe(dir);
  } finally {
    rmSync(other, { recursive: true, force: true });
  }
});

test('a stop that arrives while a child is still starting still cancels it', async () => {
  const session = make('stop-latch', async () => {});
  session.interrupt();
  const child = vi.fn();
  session.onInterrupt(child);
  expect(child).toHaveBeenCalledTimes(1);
  // A new turn lifts the stop: a child started in it is left alone.
  const later = vi.fn();
  session.onInterrupt(later);
  expect(later).toHaveBeenCalledTimes(1);
});

describe('a save that fails mid-run', () => {
  const locked = () => Object.assign(new Error('SQLITE_BUSY: database is locked'), { code: 'SQLITE_BUSY' });
  /** A run held open until stopped, with a handle to emit events into it once it is under way. */
  function heldRun() {
    let emitNow!: Parameters<CodingRunner>[1];
    let ready!: () => void;
    const started = new Promise<void>((resolve) => { ready = resolve; });
    const runner: CodingRunner = async (_run, emit, _permission, signal) => {
      emitNow = emit;
      ready();
      await new Promise<void>((resolve) => {
        if (signal.aborted) resolve(); else signal.addEventListener('abort', () => resolve(), { once: true });
      });
    };
    return { runner, started, emit: (event: Parameters<Parameters<CodingRunner>[1]>[0]) => emitNow(event) };
  }
  afterEach(() => { vi.useRealTimers(); vi.restoreAllMocks(); });

  test('is retried, and the run carries on', async () => {
    const held = heldRun();
    const session = make('save-retry', held.runner);
    const notices: string[] = [];
    session.sseInstrumentation.setOnEventCallback((event) => {
      const { type, data } = event as { type?: string; data?: { message?: string } };
      if (type === 'notice') notices.push(String(data?.message));
    });
    const turn = session.sendMessage('Work');
    await held.started;
    vi.useFakeTimers({ toFake: ['setTimeout', 'clearTimeout'] });
    vi.spyOn(store, 'appendEvents').mockResolvedValue(undefined);
    let failing = true;
    const write = vi.spyOn(store, 'write').mockImplementation(async () => { if (failing) throw locked(); });
    held.emit({ type: 'tool_call', data: { id: 't1', name: 'command_execution', arguments: 'ls' } });
    await vi.advanceTimersByTimeAsync(2_000);
    expect(write).toHaveBeenCalledTimes(1);
    expect(session.status).toBe('running');
    expect(notices).toContainEqual(expect.stringContaining('Could not save this session'));
    failing = false;
    await vi.advanceTimersByTimeAsync(4_000);
    expect(write).toHaveBeenCalledTimes(2);
    expect(notices).toContain('Saving this session works again.');
    expect(session.status).toBe('running');
    vi.useRealTimers();
    session.interrupt();
    await turn;
  });

  test('stops the run when saving keeps failing', async () => {
    const held = heldRun();
    const session = make('save-fails', held.runner);
    // The run's last save fails too, so the turn rejects: handled from the start, as callers do.
    const turn = session.sendMessage('Work').catch((error: unknown) => error);
    await held.started;
    vi.useFakeTimers({ toFake: ['setTimeout', 'clearTimeout'] });
    vi.spyOn(store, 'appendEvents').mockResolvedValue(undefined);
    const write = vi.spyOn(store, 'write').mockImplementation(async () => { throw locked(); });
    held.emit({ type: 'tool_call', data: { id: 't1', name: 'command_execution', arguments: 'ls' } });
    await vi.advanceTimersByTimeAsync(2_000 + 4_000 + 8_000 + 16_000);
    expect(write).toHaveBeenCalledTimes(4);
    expect(session.status).toBe('running');
    await vi.advanceTimersByTimeAsync(32_000);
    vi.useRealTimers();
    expect(String(await turn)).toContain('SQLITE_BUSY');
    expect(session.status).toBe('interrupted');
    expect(session.getSnapshot().error).toContain('Could not save the coding task');
  });
});
