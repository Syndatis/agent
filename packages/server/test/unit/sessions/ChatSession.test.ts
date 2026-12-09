import { mkdirSync, mkdtempSync, readFileSync, realpathSync, rmSync } from 'fs';
import { tmpdir } from 'os';
import { join } from 'path';

import { getSubagentHost } from '@syndatis-agent/core/lib/subagent-host';
import { getEffectiveWorkingDirectory } from '@syndatis-agent/core/lib/working-directory';
import { createFileSystemPlugin } from '@syndatis-agent/core/plugins/builtin/file-system/index';
import { ConnectionService, FileService, getRulesStore, getWorkspaceScope, RoundRobinHardwareQueue, RulesStore, setHardwareQueueProvider, setRulesStore, setWorkspaceRegistry, WorkspaceRegistry } from '@syndatis-agent/core/services';

import { isEphemeralEvent } from '../../../src/instrumentation/event-log.js';
import { SSEStreamInstrumentation } from '../../../src/instrumentation/SSEStreamInstrumentation.js';
import { ChatSession } from '../../../src/sessions/ChatSession.js';
import { endedMidTurn } from '../../../src/sessions/SessionManager.js';

let testSynagentDir: string;
const projectDirs: string[] = [];

/** A project boundary keeps the enclosing checkout's guidance out of prompt fixtures. */
function projectDir(prefix: string): string {
  const dir = mkdtempSync(join(tmpdir(), prefix));
  projectDirs.push(dir);
  mkdirSync(join(dir, '.git'));
  return dir;
}

afterEach(() => {
  for (const dir of projectDirs.splice(0)) rmSync(dir, { recursive: true, force: true });
});

beforeAll(() => {
  testSynagentDir = mkdtempSync(join(tmpdir(), 'chat-session-synagent-'));
  vi.spyOn(FileService, 'getSynagentDir').mockReturnValue(testSynagentDir);
});

afterAll(() => {
  vi.restoreAllMocks();
  rmSync(testSynagentDir, { recursive: true, force: true });
});

function fakeExecutor(overrides: Partial<{
  executeStreaming: (
    p: string,
    h: (chunk: { delta: string; reasoning_delta?: string; finishReason?: string | null }) => void,
  ) => Promise<{ content: string; thinking?: string; tool_calls?: any[] }>;
  setSystemPrompt: (p: string) => void;
  interrupt: (r?: string) => void;
  clearInterrupt: () => void;
  setInstrumentation: (i: unknown) => void;
  /**
   * The executor's own wire history. `persist` stores it alongside the
   * display transcript so a resume starts from the COMPACTED history, so a
   * double that omits it no longer stands in for a real executor.
   */
  getMessages: () => unknown[];
}> = {}) {
  const tools = new Map<string, { name: string }>();
  return {
    executeStreaming:
      overrides.executeStreaming ?? vi.fn().mockResolvedValue({ content: 'ok' }),
    setSystemPrompt: overrides.setSystemPrompt ?? vi.fn(),
    interrupt: overrides.interrupt ?? vi.fn(),
    clearInterrupt: overrides.clearInterrupt ?? vi.fn(),
    setInstrumentation: overrides.setInstrumentation ?? vi.fn(),
    getMessages: overrides.getMessages ?? vi.fn(() => []),
    getTool: (name: string) => tools.get(name),
    addTool: (tool: { name: string }) => { tools.set(tool.name, tool); },
    removeTool: (name: string) => tools.delete(name),
  } as any;
}

describe('ChatSession', () => {
  test('canonicalises missing and duplicate provider tool ids without losing results', async () => {
    let instrumentation: any;
    const executor = fakeExecutor({
      setInstrumentation: vi.fn((value) => { instrumentation = value; }),
      executeStreaming: vi.fn().mockImplementation(async () => {
        instrumentation.emit({ type: 'tool_call_requested', data: { id: 'duplicate', name: 'read', arguments: { path: 'a' } } });
        instrumentation.emit({ type: 'tool_call_requested', data: { id: 'duplicate', name: 'read', arguments: { path: 'b' } } });
        instrumentation.emit({ type: 'tool_call_finished', data: { toolCall: { id: 'duplicate', name: 'read' }, result: 'A' } });
        instrumentation.emit({ type: 'tool_call_finished', data: { toolCall: { id: 'duplicate', name: 'read' }, result: 'B' } });
        instrumentation.emit({ type: 'tool_call_requested', data: { name: 'search' } });
        instrumentation.emit({ type: 'tool_call_finished', data: { toolCall: { name: 'search' }, result: 'found' } });
        return { content: 'done' };
      }),
    });
    const session = new ChatSession('tool-ids', executor, new SSEStreamInstrumentation());

    await session.sendMessage('go');

    const tools = session.recentMessages(Infinity).find((message) => message.role === 'assistant')?.toolCalls ?? [];
    expect(tools).toHaveLength(3);
    expect(new Set(tools.map((tool) => tool.id)).size).toBe(3);
    expect(tools.map((tool) => [tool.arguments, tool.result])).toEqual([
      [{ path: 'a' }, 'A'],
      [{ path: 'b' }, 'B'],
      [undefined, 'found'],
    ]);
  });

  test('applies system prompt and records it in message history', () => {
    const executor = fakeExecutor();
    const sse = new SSEStreamInstrumentation();
    const session = new ChatSession('s1', executor, sse, {
      systemPrompt: 'You are helpful.',
      title: 'hello',
    });

    expect(executor.setSystemPrompt).toHaveBeenCalledWith('You are helpful.');
    const snap = session.getSnapshot();
    expect(snap.title).toBe('hello');
    expect(snap.messages?.[0]).toMatchObject({ role: 'system', content: 'You are helpful.' });
  });

  test('sendMessage appends user + assistant messages and transitions status', async () => {
    const executor = fakeExecutor({
      executeStreaming: vi.fn().mockResolvedValue({ content: 'world' }),
    });
    const sse = new SSEStreamInstrumentation();
    const session = new ChatSession('s1', executor, sse);

    await session.sendMessage('hello');

    expect(executor.executeStreaming).toHaveBeenCalled();
    expect(executor.executeStreaming.mock.calls[0][0]).toBe('hello');
    const snap = session.getSnapshot();
    expect(snap.status).toBe('idle');
    expect(session.recentMessages(Infinity)).toEqual([
      expect.objectContaining({ role: 'user', content: 'hello' }),
      expect.objectContaining({ role: 'assistant', content: 'world' }),
    ]);
  });

  test('sendMessage forwards streamed deltas as token events', async () => {
    const executor = fakeExecutor({
      executeStreaming: vi.fn().mockImplementation(async (_p: string, h: any) => {
        h({ delta: 'hel' });
        h({ delta: 'lo' });
        h({ delta: '' }); // empty delta should be suppressed
        return { content: 'hello' };
      }),
    });
    const sse = new SSEStreamInstrumentation();
    // Token deltas are deliberately NOT buffered (getRecentEvents) — observe
    // the live emission stream via the callback hook instead.
    const delivered: any[] = [];
    sse.setOnEventCallback((e) => delivered.push(e));
    const session = new ChatSession('s1', executor, sse);

    await session.sendMessage('q');

    const tokens = delivered.filter((e: any) => e.type === 'token');
    expect(tokens.map((t: any) => t.data.delta)).toEqual(['hel', 'lo']);
    // The final message_assistant must still arrive after the tokens so the
    // streaming bubble can be finalised on the client.
    const types = delivered.map((e: any) => e.type);
    expect(types.indexOf('message_assistant')).toBeGreaterThan(types.lastIndexOf('token'));
  });

  test('a retried stream drops what the failed attempt streamed, and says so live only', async () => {
    let instrumentation: any;
    let duringRetry: string | undefined;
    const sse = new SSEStreamInstrumentation();
    const delivered: any[] = [];
    sse.setOnEventCallback((e) => delivered.push(e));
    const executor = fakeExecutor({
      setInstrumentation: vi.fn((value) => { instrumentation = value; }),
      executeStreaming: vi.fn().mockImplementation(async (_p: string, h: any) => {
        h({ delta: 'before ' });
        instrumentation.emit({ type: 'tool_call_requested', data: { id: 't1', name: 'read', arguments: {} } });
        instrumentation.emit({ type: 'tool_call_finished', data: { toolCall: { id: 't1', name: 'read' }, result: 'x' } });
        h({ delta: 'broken', reasoning_delta: 'hmm' });
        h({ delta: '', reset: true });
        duringRetry = session.lastAssistantText();
        h({ delta: 'after' });
        return { content: 'before after' };
      }),
    });
    const session = new ChatSession('s-reset', executor, sse);

    await session.sendMessage('q');

    expect(duringRetry).toBe('before ');
    const reset = delivered.find((e: any) => e.type === 'stream_reset');
    expect(reset?.data).toEqual({ ephemeral: true });
    expect(isEphemeralEvent(reset)).toBe(true);
    const assistant = session.recentMessages(Infinity).find((m) => m.role === 'assistant')!;
    expect(assistant.segments).toEqual([
      { kind: 'text', text: 'before ' },
      { kind: 'tools', ids: [expect.any(String)] },
      { kind: 'text', text: 'after' },
    ]);
  });

  test('sendMessage emits message_user / message_assistant / done events', async () => {
    const executor = fakeExecutor();
    const sse = new SSEStreamInstrumentation();
    const session = new ChatSession('s1', executor, sse);

    await session.sendMessage('q');

    const types = sse.getRecentEvents(10).map((e: any) => e.type);
    expect(types).toContain('message_user');
    expect(types).toContain('message_assistant');
    expect(types).toContain('done');
  });

  test('sendMessage rejects empty content', async () => {
    const session = new ChatSession('s1', fakeExecutor(), new SSEStreamInstrumentation());
    await expect(session.sendMessage('')).rejects.toThrow(/non-empty/);
  });

  test('executor error emits error event and leaves status at error', async () => {
    const executor = fakeExecutor({
      executeStreaming: vi.fn().mockRejectedValue(new Error('LLM blew up')),
    });
    const sse = new SSEStreamInstrumentation();
    const session = new ChatSession('s1', executor, sse);

    await expect(session.sendMessage('q')).rejects.toThrow(/LLM blew up/);

    expect(session.getSnapshot().status).toBe('error');
    const types = sse.getRecentEvents(10).map((e: any) => e.type);
    expect(types).toContain('error');
    // `error` is never stored; this is, so the saved log does not read as a
    // turn the process died in (a resume would report a server restart).
    const stored = sse.getRecentEvents(10).filter((e: any) => !isEphemeralEvent(e)).map((e: any) => e.type);
    expect(stored.at(-1)).toBe('turn_ended');
    expect(endedMidTurn(sse.getRecentEvents(10).filter((e: any) => !isEphemeralEvent(e)).map((event: any, seq: number) => ({ seq, event })))).toBe(false);
  });

  // Deactivated (out of credit) rather than deleted: the chat still opens, to
  // be moved elsewhere, but does not call the model.
  test('a turn on a deactivated connection refuses, saying so, without calling the model', async () => {
    const spy = vi.spyOn(ConnectionService, 'getConnection').mockResolvedValue({ id: 'go', name: 'Go plan', provider: 'openai-compatible', active: false });
    const executor = fakeExecutor();
    const sse = new SSEStreamInstrumentation();
    const session = new ChatSession('s-off', executor, sse, { agentConfig: { connectionId: 'go' } });
    await expect(session.sendMessage('hello')).rejects.toThrow(/'Go plan' is deactivated/);
    expect(executor.executeStreaming).not.toHaveBeenCalled();
    expect(session.getSnapshot().status).toBe('error');
    const types = sse.getRecentEvents(20).map((e: any) => e.type);
    expect(types).toEqual(expect.arrayContaining(['message_user', 'error', 'turn_ended']));
    spy.mockRestore();
  });

  test('interrupt calls executor.interrupt and returns status to idle', () => {
    const executor = fakeExecutor();
    const session = new ChatSession('s1', executor, new SSEStreamInstrumentation());
    session.interrupt('user pressed stop');
    expect(executor.interrupt).toHaveBeenCalledWith('user pressed stop');
    expect(session.getSnapshot().status).toBe('idle');
  });

  test('messages sent after Stop still reach the model (interrupt flag cleared per turn)', async () => {
    // Model the real BaseLLMExecutor contract: interrupt() sets a sticky
    // flag that aborts the in-flight call AND rejects any future call at
    // start — until clearInterrupt() resets it.
    let interruptedFlag = false;
    let abortInFlight: ((e: Error) => void) | undefined;
    let calls = 0;
    const executor = fakeExecutor({
      executeStreaming: vi.fn().mockImplementation(async () => {
        if (interruptedFlag) throw new Error('Execution interrupted by user');
        calls += 1;
        if (calls === 1) {
          // First turn hangs until the interrupt aborts it.
          return new Promise((_res, rej) => {
            abortInFlight = rej;
          });
        }
        return { content: 'answer to the follow-up' };
      }),
      interrupt: vi.fn(() => {
        interruptedFlag = true;
        abortInFlight?.(new Error('Execution interrupted by user'));
      }),
      clearInterrupt: vi.fn(() => {
        interruptedFlag = false;
      }),
    });
    const session = new ChatSession('s1', executor, new SSEStreamInstrumentation());

    const turn1 = session.sendMessage('long question');
    await new Promise((r) => setTimeout(r, 0)); // let the turn reach the executor
    session.interrupt('user pressed stop');
    await expect(turn1).rejects.toThrow(/interrupted/);

    // Before the fix this rejected instantly with "Execution interrupted by
    // user" — the flag outlived the interrupted turn and killed the chat.
    await session.sendMessage('follow-up hint');

    expect(executor.clearInterrupt).toHaveBeenCalled();
    const assistants = session
      .recentMessages(Infinity)
      .filter((m) => m.role === 'assistant');
    expect(assistants.at(-1)?.content).toBe('answer to the follow-up');
  });

  test('a stopped turn ends marked stopped, so it is not counted as finished; the next turn is not', async () => {
    let abortInFlight: ((e: Error) => void) | undefined;
    let calls = 0;
    const executor = fakeExecutor({
      executeStreaming: vi.fn().mockImplementation(async () => {
        calls += 1;
        if (calls === 1) return new Promise((_res, rej) => { abortInFlight = rej; });
        return { content: 'fine' };
      }),
      interrupt: vi.fn(() => abortInFlight?.(new Error('Execution interrupted by user'))),
    });
    const sse = new SSEStreamInstrumentation();
    const session = new ChatSession('s-pause', executor, sse);
    const turn = session.sendMessage('long task');
    await new Promise((r) => setTimeout(r, 0));
    session.interrupt('Paused from the dashboard.');
    await expect(turn).rejects.toThrow(/interrupted/);
    await session.sendMessage('carry on');
    const ends = sse.getRecentEvents(50).filter((e: any) => e.type === 'turn_ended' || e.type === 'done').map((e: any) => e.data);
    expect(ends[0]).toMatchObject({ stopped: true });
    expect(ends.at(-1)).not.toHaveProperty('stopped');
  });

  test('provideInput is a no-op on chat sessions (returns false)', () => {
    const session = new ChatSession('s1', fakeExecutor(), new SSEStreamInstrumentation());
    expect(session.provideInput('option', {})).toBe(false);
  });

  test('persists to the historyStore: first call creates row, next call updates', async () => {
    const store = { write: vi.fn().mockResolvedValue(undefined), appendEvents: vi.fn().mockResolvedValue(undefined) } as any;
    const executor = fakeExecutor({
      executeStreaming: vi.fn().mockResolvedValue({ content: 'a' }),
    });
    const session = new ChatSession('s1', executor, new SSEStreamInstrumentation(), {
      historyStore: store,
      agentConfig: { provider: 'openai' },
      modelName: 'gpt-5',
      endpoint: 'https://api.openai.com/v1',
      systemPrompt: 'be nice',
    });

    // Each turn writes twice: once on the user message (so the chat shows up
    // in Recent Chats immediately) and once after the assistant reply.
    await session.sendMessage('q1');
    expect(store.write).toHaveBeenCalledTimes(2);
    // The very first write is the INSERT — it carries the agentConfig.
    expect(store.write.mock.calls[0][0]).toMatchObject({
      sessionId: 's1',
      modelName: 'gpt-5',
      agentConfig: { provider: 'openai' },
    });
    // Every subsequent write is an UPDATE — no agentConfig is sent.
    expect(store.write.mock.calls[1][0].agentConfig).toBeUndefined();

    await session.sendMessage('q2');
    expect(store.write).toHaveBeenCalledTimes(4);
    expect(store.write.mock.calls[2][0].agentConfig).toBeUndefined();
    expect(store.write.mock.calls[3][0].agentConfig).toBeUndefined();
  });

  test('store write failure does not break sendMessage', async () => {
    const store = { write: vi.fn().mockRejectedValue(new Error('disk full')) } as any;
    const session = new ChatSession('s1', fakeExecutor(), new SSEStreamInstrumentation(), {
      historyStore: store,
    });
    await expect(session.sendMessage('q')).resolves.toBeUndefined();
  });

  test('executor turn runs within the configured project working directory', async () => {
    let observed: string | undefined;
    const executor = fakeExecutor({
      executeStreaming: vi.fn().mockImplementation(async () => {
        observed = getEffectiveWorkingDirectory();
        return { content: 'ok' };
      }),
    });
    const session = new ChatSession('s1', executor, new SSEStreamInstrumentation(), {
      workingDirectory: '/tmp/some-project',
    });

    await session.sendMessage('hi');
    expect(observed).toBe('/tmp/some-project');
    // The snapshot surfaces the directory so the folder-view panel can read it.
    expect(session.getSnapshot().metadata).toMatchObject({
      projectDirectory: '/tmp/some-project',
    });
  });
});

describe('ChatSession — fs_cwd', () => {
  const cwdTool = () => createFileSystemPlugin().tools.find((tool) => tool.name === 'fs_cwd')!;
  const store = () => ({
    write: vi.fn().mockResolvedValue(undefined),
    setWorkingDirectory: vi.fn().mockResolvedValue(undefined),
    setGrantedDirectories: vi.fn().mockResolvedValue(undefined),
  });

  test('a move in one turn holds for the next, and the row keeps the folder and the grants', async () => {
    const start = realpathSync(projectDir('chat-cwd-start-'));
    const next = realpathSync(projectDir('chat-cwd-next-'));
    const seen: unknown[] = [];
    const cwd = cwdTool();
    const executor = fakeExecutor({
      executeStreaming: vi.fn()
        .mockImplementationOnce(async () => {
          seen.push(getEffectiveWorkingDirectory());
          await cwd.executor({ path: next });
          seen.push(getEffectiveWorkingDirectory());
          return { content: 'moved' };
        })
        .mockImplementationOnce(async () => {
          seen.push(getEffectiveWorkingDirectory(), cwd.permissionExempt!({ path: start }));
          return { content: 'back is free' };
        }),
    });
    const history = store();
    const agentConfig: Record<string, unknown> = { provider: 'openai', projectDirectory: start };
    const session = new ChatSession('s1', executor, new SSEStreamInstrumentation(), {
      workingDirectory: start, historyStore: history as any, agentConfig,
    });

    await session.sendMessage('go elsewhere');
    await session.sendMessage('and then');
    expect(seen).toEqual([start, next, next, true]);
    expect(session.getSnapshot().metadata).toMatchObject({ projectDirectory: next });
    expect(history.setWorkingDirectory).toHaveBeenCalledWith('s1', next);
    expect(history.setGrantedDirectories).toHaveBeenCalledWith('s1', [start, next]);
    expect(agentConfig).toMatchObject({ projectDirectory: next, grantedDirectories: [start, next] });
  });

  test('a resumed chat may move back to the folders stored on its row, and only those', async () => {
    const [a, b, c] = ['chat-cwd-a-', 'chat-cwd-b-', 'chat-cwd-c-'].map((prefix) => realpathSync(projectDir(prefix)));
    let verdicts: boolean[] = [];
    const cwd = cwdTool();
    const executor = fakeExecutor({
      executeStreaming: vi.fn().mockImplementation(async () => {
        verdicts = [a, b, c].map((dir) => cwd.permissionExempt!({ path: dir }));
        return { content: 'ok' };
      }),
    });
    const session = new ChatSession('s1', executor, new SSEStreamInstrumentation(), {
      workingDirectory: b, historyStore: store() as any,
      agentConfig: { provider: 'openai', projectDirectory: b, grantedDirectories: [a, 42] },
    });
    await session.sendMessage('where may I go?');
    expect(verdicts).toEqual([true, true, false]);
  });

  test('the user pointing the chat at a folder grants it', async () => {
    const [a, b] = ['chat-cwd-user-a-', 'chat-cwd-user-b-'].map((prefix) => realpathSync(projectDir(prefix)));
    const history = store();
    const session = new ChatSession('s1', fakeExecutor(), new SSEStreamInstrumentation(), {
      workingDirectory: a, historyStore: history as any, agentConfig: { provider: 'openai' },
    });
    session.setWorkingDirectory(b);
    expect(history.setGrantedDirectories).toHaveBeenCalledWith('s1', [a, b]);
  });
});

describe('ChatSession — AGENTS.md injection', () => {
  test('AGENTS.md in the project directory is appended to the system prompt', async () => {
    const fs = await import('fs');
    const path = await import('path');
    const dir = projectDir('chat-agents-');
    fs.writeFileSync(
      path.join(dir, 'AGENTS.md'),
      '# Project Guidance\n\n## Commands\n- run `pnpm build` to build\n',
    );

    const prompts: string[] = [];
    const executor = fakeExecutor();
    (executor as any).getSystemPrompt = vi.fn(() => 'BASE PROMPT');
    (executor as any).setSystemPrompt = vi.fn((p: string) => prompts.push(p));
    const session = new ChatSession('s1', executor, new SSEStreamInstrumentation(), {
      workingDirectory: dir,
    });

    await session.sendMessage('q');

    const injected = prompts.at(-1)!;
    expect(injected).toContain('BASE PROMPT');
    expect(injected).toContain('<project-guidance source="AGENTS.md">');
    expect(injected).toContain('run `pnpm build` to build');
    // Base prompt never stacks, and the notes block is absent (no notes file).
    expect(injected.split('BASE PROMPT')).toHaveLength(2);
    expect(injected).not.toContain('<project-notes');
  });

  test('no AGENTS.md and no notes file → base prompt untouched', async () => {
    const dir = projectDir('chat-neither-');
    const executor = fakeExecutor();
    (executor as any).getSystemPrompt = vi.fn(() => 'BASE');
    (executor as any).setSystemPrompt = vi.fn();
    const session = new ChatSession('s1', executor, new SSEStreamInstrumentation(), {
      workingDirectory: dir,
    });
    await session.sendMessage('q');
    expect((executor as any).setSystemPrompt).not.toHaveBeenCalled();
  });
});

describe('ChatSession — the hardware queue', () => {
  test('a grant does not outlive the turn that took it, even when the turn fails', async () => {
    const queue = new RoundRobinHardwareQueue();
    setHardwareQueueProvider(queue);
    try {
      const executor = fakeExecutor();
      let fail = false;
      (executor as any).executeStreaming = vi.fn(async () => {
        await queue.acquire('s-gpu', 'gpu');
        if (fail) throw new Error('provider down');
        return { content: 'measured' };
      });
      const session = new ChatSession('s-gpu', executor, new SSEStreamInstrumentation(), {});
      await session.sendMessage('benchmark it');
      expect(queue.status('gpu')[0].inUse).toBe(0);
      fail = true;
      await session.sendMessage('again').catch(() => undefined);
      expect(queue.status('gpu')[0].inUse).toBe(0);
    } finally {
      setHardwareQueueProvider(undefined);
    }
  });
});

describe("ChatSession — the user's rules", () => {
  test('ride the system prompt ahead of AGENTS.md: global, then the chat\'s project; refreshed each turn', async () => {
    const fs = await import('fs');
    const dir = mkdtempSync(join(tmpdir(), 'chat-rules-'));
    fs.writeFileSync(join(dir, 'AGENTS.md'), '- use pnpm\n');
    const registry = new WorkspaceRegistry(join(dir, 'workspace.json'));
    registry.ensureDefaults();
    const project = registry.createProject({ name: 'llama.cpp' });
    setWorkspaceRegistry(registry);
    setRulesStore(new RulesStore(join(dir, 'rules.json')));
    try {
      getRulesStore().set({ scope: 'global' }, { id: 'tmp', text: 'No scripts in /tmp.' });
      getRulesStore().set({ scope: 'project', projectId: project.id }, { id: 'hip', text: 'Build with HIP.' });
      const prompts: string[] = [];
      const executor = fakeExecutor();
      (executor as any).getSystemPrompt = vi.fn(() => 'BASE PROMPT');
      (executor as any).setSystemPrompt = vi.fn((p: string) => prompts.push(p));
      const session = new ChatSession('s1', executor, new SSEStreamInstrumentation(), {
        workingDirectory: dir,
        scope: { projectId: project.id, taskId: `${project.id}:default` },
      });

      await session.sendMessage('q');
      const first = prompts.at(-1)!;
      const at = (text: string) => first.indexOf(text);
      expect(at('BASE PROMPT')).toBe(0);
      expect(at('[tmp] No scripts in /tmp.')).toBeGreaterThan(0);
      expect(at('[hip] Build with HIP.')).toBeGreaterThan(at('[tmp] No scripts in /tmp.'));
      expect(at('Rules for the project "llama.cpp"')).toBeGreaterThan(0);
      expect(at('<project-guidance source="AGENTS.md">')).toBeGreaterThan(at('[hip] Build with HIP.'));

      getRulesStore().set({ scope: 'global' }, { id: 'tmp', text: 'Scripts go in .claude/.' });
      await session.sendMessage('again');
      const second = prompts.at(-1)!;
      expect(second).toContain('[tmp] Scripts go in .claude/.');
      expect(second).not.toContain('No scripts in /tmp.');
      expect(second.split('<user-rules>')).toHaveLength(2);
    } finally {
      setRulesStore(null);
      setWorkspaceRegistry(null);
      rmSync(dir, { recursive: true, force: true });
    }
  });
});

describe('ChatSession — the notes tools', () => {
  const NOTES_TOOLS = ['notes_read', 'notes_append', 'notes_set_section'];
  const dirs: string[] = [];
  const tempDir = () => {
    const dir = mkdtempSync(join(tmpdir(), 'chat-notes-tools-'));
    dirs.push(dir);
    return dir;
  };
  afterEach(() => {
    for (const dir of dirs.splice(0)) rmSync(dir, { recursive: true, force: true });
  });

  test('a chat with a working directory has them, wrapped for narration; one without has none', () => {
    const dir = tempDir();
    const withDir = fakeExecutor();
    new ChatSession('s1', withDir, new SSEStreamInstrumentation(), { workingDirectory: dir });
    for (const name of NOTES_TOOLS) {
      expect(withDir.getTool(name)).toBeDefined();
      expect(withDir.getTool(name).parameters.map((p: { name: string }) => p.name)).toContain('wfDescription');
    }

    const without = fakeExecutor();
    new ChatSession('s2', without, new SSEStreamInstrumentation(), {});
    for (const name of NOTES_TOOLS) expect(without.getTool(name)).toBeUndefined();
  });

  test('a chat given a directory later gets them, and one that loaded the plugin keeps its own', () => {
    const dir = tempDir();
    const executor = fakeExecutor();
    const session = new ChatSession('s1', executor, new SSEStreamInstrumentation(), {});
    session.setWorkingDirectory(dir);
    for (const name of NOTES_TOOLS) expect(executor.getTool(name)).toBeDefined();

    const own = fakeExecutor();
    const mine = { name: 'notes_read', description: 'mine', parameters: [], executor: vi.fn() };
    own.addTool(mine);
    new ChatSession('s2', own, new SSEStreamInstrumentation(), { workingDirectory: dir, descriptiveMode: false });
    expect(own.getTool('notes_read')).toBe(mine);
    expect(own.getTool('notes_append').parameters.map((p: { name: string }) => p.name)).not.toContain('wfDescription');
  });

  test('notes_read answers from the chat\'s own directory during a turn', async () => {
    const dir = tempDir();
    const fs = await import('fs');
    fs.mkdirSync(join(dir, '.synagent'));
    fs.writeFileSync(join(dir, '.synagent', 'notes.md'), '# Project Notes\n\n## Known Issues\n- the newest issue\n');
    let read: unknown;
    const executor = fakeExecutor({
      executeStreaming: async () => {
        read = await executor.getTool('notes_read').executor({ section: 'Known Issues', wfDescription: 'read' });
        return { content: 'ok' };
      },
    });
    const session = new ChatSession('s1', executor, new SSEStreamInstrumentation(), { workingDirectory: dir });
    await session.sendMessage('q');
    expect(read).toContain('the newest issue');
  });
});

describe('ChatSession — persistent notes injection', () => {
  test('project notes ride the system prompt each turn (condensation-proof)', async () => {
    const fs = await import('fs');
    const path = await import('path');
    const dir = projectDir('chat-notes-');
    fs.mkdirSync(path.join(dir, '.synagent'), { recursive: true });
    fs.writeFileSync(
      path.join(dir, '.synagent', 'notes.md'),
      '# Project Notes\n\n## Constraints\n- always use the venv\n',
    );

    const prompts: string[] = [];
    const executor = fakeExecutor();
    (executor as any).getSystemPrompt = vi.fn(() => 'BASE PROMPT');
    (executor as any).setSystemPrompt = vi.fn((p: string) => prompts.push(p));
    const session = new ChatSession('s1', executor, new SSEStreamInstrumentation(), {
      workingDirectory: dir,
    });

    await session.sendMessage('q');

    const injected = prompts.at(-1)!;
    expect(injected).toContain('BASE PROMPT');
    expect(injected).toContain('<project-notes source=".synagent/notes.md">');
    expect(injected).toContain('always use the venv');

    // Notes edited on disk between turns are picked up fresh — and the base
    // prompt never stacks.
    fs.appendFileSync(path.join(dir, '.synagent', 'notes.md'), '- commit per gate\n');
    await session.sendMessage('q2');
    const second = prompts.at(-1)!;
    expect(second).toContain('commit per gate');
    expect(second.split('BASE PROMPT')).toHaveLength(2);
    expect(second.split('<project-notes')).toHaveLength(2);
  });

  test('no notes file → base prompt untouched', async () => {
    const dir = projectDir('chat-nonotes-');
    const executor = fakeExecutor();
    (executor as any).getSystemPrompt = vi.fn(() => 'BASE');
    (executor as any).setSystemPrompt = vi.fn();
    const session = new ChatSession('s1', executor, new SSEStreamInstrumentation(), {
      workingDirectory: dir,
    });
    await session.sendMessage('q');
    expect((executor as any).setSystemPrompt).not.toHaveBeenCalled();
  });
});

describe('ChatSession — interleaved segments', () => {
  test('response text between tool calls persists as ordered text segments', async () => {
    let bridge: any;
    const executor = fakeExecutor({
      setInstrumentation: vi.fn((i: unknown) => {
        bridge = i;
      }),
      executeStreaming: vi.fn().mockImplementation(async (_p: string, h: any) => {
        h({ delta: 'Let me check. ' });
        bridge.emit({ type: 'tool_call_requested', data: { id: 't1', name: 'fs_read' } });
        bridge.emit({
          type: 'tool_call_finished',
          data: { toolCall: { id: 't1', name: 'fs_read' }, result: 'data' },
        });
        h({ reasoning_delta: 'looks right ' });
        h({ delta: 'All good.' });
        return { content: 'Let me check. All good.' };
      }),
    });
    const session = new ChatSession('s1', executor, new SSEStreamInstrumentation());

    await session.sendMessage('q');

    const assistant = session.recentMessages(Infinity).find((m) => m.role === 'assistant')!;
    const toolId = assistant.toolCalls![0].id!;
    expect(toolId).not.toBe('t1');
    expect(assistant.segments).toEqual([
      { kind: 'text', text: 'Let me check. ' },
      { kind: 'tools', ids: [toolId] },
      { kind: 'thinking', text: 'looks right ' },
      { kind: 'text', text: 'All good.' },
    ]);
  });
});

describe('ChatSession — token badge & on-demand compaction', () => {
  test('executor TokenUsageUpdated relays to the client as token_usage_updated', () => {
    let bridge: any;
    const executor = fakeExecutor({
      setInstrumentation: vi.fn((i: unknown) => {
        bridge = i;
      }),
    });
    const sse = new SSEStreamInstrumentation();
    new ChatSession('s1', executor, sse);

    bridge.emit({
      type: 'token_usage_updated',
      data: { kind: 'usage_update', usage: { totalTokens: 1234 }, maxContextSize: 10_000 },
    });

    const ev: any = sse.getRecentEvents(10).find((e: any) => e.type === 'token_usage_updated');
    expect(ev).toBeDefined();
    expect(ev.data.usage.totalTokens).toBe(1234);
    expect(ev.data.maxContextSize).toBe(10_000);
  });

  test('compactNow aims at half the window when the chat is bigger, and refreshes the badge', async () => {
    const executor = fakeExecutor();
    (executor as any).getMaxContextSize = vi.fn(() => 200_000);
    (executor as any).checkContextLimit = vi.fn().mockResolvedValue({ estimatedTokens: 150_000 });
    (executor as any).condenseContextIfNeeded = vi
      .fn()
      .mockResolvedValue({ condensingApplied: true });
    (executor as any).estimateTokensForMessages = vi.fn().mockResolvedValue(90_000);
    (executor as any).getMessages = vi.fn(() => []);
    const sse = new SSEStreamInstrumentation();
    const session = new ChatSession('s1', executor, sse);

    const res = await session.compactNow();

    expect(res.ok).toBe(true);
    expect((executor as any).condenseContextIfNeeded).toHaveBeenCalledWith('', {
      targetTokenLimit: 100_000,
    });
    const badge: any = sse
      .getRecentEvents(10)
      .find((e: any) => e.type === 'token_usage_updated');
    expect(badge.data.usage.totalTokens).toBe(90_000);
    expect(badge.data.usagePercent).toBe(45);
  });

  test('compactNow saves the compacted history at once, not at the next turn', async () => {
    // A long chat's compaction can take minutes of summary calls; held only
    // in memory, a restart before its next turn would undo it.
    const store = { write: vi.fn().mockResolvedValue(undefined), appendEvents: vi.fn().mockResolvedValue(undefined) } as any;
    const compacted = [{ role: 'user', content: '[Compacted conversation history — summary]' }];
    const executor = fakeExecutor();
    (executor as any).getMaxContextSize = vi.fn(() => 200_000);
    (executor as any).checkContextLimit = vi.fn().mockResolvedValue({ estimatedTokens: 150_000 });
    (executor as any).condenseContextIfNeeded = vi.fn().mockResolvedValue({ condensingApplied: true });
    (executor as any).estimateTokensForMessages = vi.fn().mockResolvedValue(90_000);
    (executor as any).getMessages = vi.fn(() => compacted);
    const session = new ChatSession('s1', executor, new SSEStreamInstrumentation(), { historyStore: store });

    expect((await session.compactNow()).ok).toBe(true);
    expect(store.write).toHaveBeenCalledWith(expect.objectContaining({ sessionId: 's1', executorMessages: compacted }));
  });

  test('compactNow compacts a chat under half the window too, aiming just under its size', async () => {
    // Aiming at half the window only, a press on a smaller chat was "nothing to compact".
    const executor = fakeExecutor();
    (executor as any).getMaxContextSize = vi.fn(() => 1_048_576);
    (executor as any).checkContextLimit = vi.fn().mockResolvedValue({ estimatedTokens: 320_000 });
    (executor as any).condenseContextIfNeeded = vi.fn().mockResolvedValue({ condensingApplied: true });
    (executor as any).estimateTokensForMessages = vi.fn().mockResolvedValue(20_000);
    (executor as any).getMessages = vi.fn(() => []);
    const session = new ChatSession('s1', executor, new SSEStreamInstrumentation());

    expect((await session.compactNow()).ok).toBe(true);
    expect((executor as any).condenseContextIfNeeded).toHaveBeenCalledWith('', { targetTokenLimit: 319_999 });
  });

  test('compactNow without a configured budget aims just under the current estimate', async () => {
    const executor = fakeExecutor();
    (executor as any).getMaxContextSize = vi.fn(() => null);
    (executor as any).condenseContextIfNeeded = vi
      .fn()
      .mockResolvedValue({ condensingApplied: false });
    (executor as any).estimateTokensForMessages = vi.fn().mockResolvedValue(60_000);
    (executor as any).getMessages = vi.fn(() => []);
    const session = new ChatSession('s1', executor, new SSEStreamInstrumentation());

    const res = await session.compactNow();
    expect(res.ok).toBe(true);
    expect((executor as any).condenseContextIfNeeded).toHaveBeenCalledWith('', {
      targetTokenLimit: 59_999,
    });
  });

  test("compactNow's outcome is shown as a notice, and not stored", async () => {
    // As `progress` events, which no client renders, the button did nothing visible.
    const executor = fakeExecutor();
    (executor as any).getMaxContextSize = vi.fn(() => null);
    (executor as any).condenseContextIfNeeded = vi.fn().mockResolvedValue({ condensingApplied: false });
    (executor as any).estimateTokensForMessages = vi.fn().mockResolvedValue(60_000);
    (executor as any).getMessages = vi.fn(() => []);
    const sse = new SSEStreamInstrumentation();
    const session = new ChatSession('s1', executor, sse);

    expect(await session.compactNow()).toEqual({ ok: true, message: expect.stringMatching(/^Nothing to compact/) });
    (session as any)._status = 'running';
    expect(await session.compactNow()).toEqual({ ok: false, message: expect.stringMatching(/a turn is in flight/) });

    const notices = sse.getRecentEvents(20).filter((e: any) => e.type === 'notice').map((e: any) => e.data);
    expect(notices).toEqual([
      expect.objectContaining({ level: 'info', ephemeral: true, message: expect.stringMatching(/^Nothing to compact/) }),
      expect.objectContaining({ level: 'error', ephemeral: true, message: expect.stringMatching(/a turn is in flight/) }),
    ]);
  });

  test('compactNow refuses while a stopped turn is still unwinding', async () => {
    // Stop sets the chat idle at once; the turn goes on appending its interrupted results.
    let finish!: () => void;
    const executor = fakeExecutor({
      executeStreaming: vi.fn(() => new Promise<{ content: string }>((resolve) => { finish = () => resolve({ content: '' }); })),
    });
    (executor as any).getMaxContextSize = vi.fn(() => null);
    (executor as any).condenseContextIfNeeded = vi.fn().mockResolvedValue({ condensingApplied: true });
    (executor as any).estimateTokensForMessages = vi.fn().mockResolvedValue(60_000);
    const session = new ChatSession('s1', executor, new SSEStreamInstrumentation());
    const turn = session.sendMessage('go');
    await vi.waitFor(() => expect(executor.executeStreaming).toHaveBeenCalled());
    session.interrupt('stop');
    expect(session.status).toBe('idle');
    expect(await session.compactNow()).toEqual({ ok: false, message: expect.stringMatching(/a turn is in flight/) });
    expect((executor as any).condenseContextIfNeeded).not.toHaveBeenCalled();
    finish();
    await turn;
    expect((await session.compactNow()).ok).toBe(true);
  });

  test('executor ContextCondensed relays as a structured context_compacted event', () => {
    let bridge: any;
    const executor = fakeExecutor({
      setInstrumentation: vi.fn((i: unknown) => {
        bridge = i;
      }),
    });
    const sse = new SSEStreamInstrumentation();
    new ChatSession('s1', executor, sse);

    bridge.emit({
      type: 'context_condensed',
      data: { originalTokens: 190_000, condensedTokens: 45_000, strategy: 'summarize' },
    });

    // Structured, not a free-text progress line: the client renders it as a
    // persistent divider row in the chat transcript.
    const ev: any = sse.getRecentEvents(10).find((e: any) => e.type === 'context_compacted');
    expect(ev).toBeDefined();
    expect(ev.data).toEqual({
      originalTokens: 190_000,
      condensedTokens: 45_000,
      strategy: 'summarize',
    });
  });

  test('compactNow refuses while a turn is in flight', async () => {
    const executor = fakeExecutor({
      executeStreaming: vi.fn(
        () => new Promise<{ content: string }>(() => {}),
      ), // never resolves
    });
    const session = new ChatSession('s1', executor, new SSEStreamInstrumentation());
    void session.sendMessage('long question');
    await new Promise((r) => setTimeout(r, 0));

    const res = await session.compactNow();
    expect(res.ok).toBe(false);
    expect(res.message).toMatch(/in flight/);
  });
});

describe('ChatSession — the knowledge scope of a turn', () => {
  test('publishes the session\'s project and task to everything the turn runs', async () => {
    // This is how the knowledge tools know which project's and task's
    // knowledge they may read and write: the session publishes it once per
    // turn and every tool call inside — including nested subagents — inherits
    // it. Without it, a chat in a project could only ever see global entries.
    const seen: Array<ReturnType<typeof getWorkspaceScope>> = [];
    const executor = fakeExecutor({
      executeStreaming: vi.fn().mockImplementation(async () => {
        seen.push(getWorkspaceScope());
        // A tool call's own async context is a child of the turn's.
        await Promise.resolve();
        seen.push(getWorkspaceScope());
        return { content: 'ok' };
      }),
    });
    const scope = { projectId: 'my-rpg-engine', taskId: 'my-rpg-engine:combat' };
    const session = new ChatSession('scoped', executor, new SSEStreamInstrumentation(), { scope });

    await session.sendMessage('go');

    expect(seen).toEqual([scope, scope]);
    expect(session.getSnapshot().metadata).toMatchObject(scope);
  });

  test('a session with no scope leaves the context empty rather than inventing one', async () => {
    const seen: Array<ReturnType<typeof getWorkspaceScope>> = [];
    const executor = fakeExecutor({
      executeStreaming: vi.fn().mockImplementation(async () => {
        seen.push(getWorkspaceScope());
        return { content: 'ok' };
      }),
    });
    await new ChatSession('unscoped', executor, new SSEStreamInstrumentation()).sendMessage('go');
    expect(seen).toEqual([undefined]);
  });
});

describe('ChatSession — execution errors reach the transcript', () => {
  test('a retried or failed turn goes out as prompt_execution_error, not a progress line', async () => {
    // `progress` is rendered by no transcript. A dead provider was retried
    // for half an hour behind "LLM call started / finished" pairs with
    // nothing on screen; the retry notices have to land in the flow.
    let instrumentation: any;
    const executor = fakeExecutor({
      setInstrumentation: vi.fn((value) => { instrumentation = value; }),
      executeStreaming: vi.fn().mockImplementation(async () => {
        instrumentation.emit({
          type: 'prompt_execution_error',
          data: 'Provider returned an empty response (attempt 1/3); retrying from the previous message.',
          emitter: 'LLM Executor',
        });
        instrumentation.emit({
          type: 'prompt_execution_error',
          data: { error: '[STREAM_STALL] No data received from provider for 120s' },
          emitter: 'LLM Executor',
        });
        return { content: 'eventually' };
      }),
    });
    const sse = new SSEStreamInstrumentation();
    const session = new ChatSession('errs', executor, sse);

    await session.sendMessage('q');

    const events = sse.getRecentEvents(50);
    expect(events.filter((e: any) => e.type === 'prompt_execution_error').map((e: any) => e.data)).toEqual([
      { error: 'Provider returned an empty response (attempt 1/3); retrying from the previous message.' },
      { error: '[STREAM_STALL] No data received from provider for 120s' },
    ]);
    expect(events.some((e: any) => e.type === 'progress' && /LLM error/.test(e.data?.message ?? ''))).toBe(false);
  });
});

describe('ChatSession — proactive context compaction', () => {
  test('compacts before dispatch when the estimate crosses 75% of the budget', async () => {
    const executor = fakeExecutor();
    (executor as any).getMaxContextSize = vi.fn(() => 100_000);
    (executor as any).checkContextLimit = vi.fn().mockResolvedValue({
      estimatedTokens: 80_000,
      maxContextSize: 100_000,
    });
    (executor as any).condenseContextIfNeeded = vi.fn().mockResolvedValue({
      condensingApplied: true,
    });
    const sse = new SSEStreamInstrumentation();
    const session = new ChatSession('s1', executor, sse);

    await session.sendMessage('q');

    expect((executor as any).condenseContextIfNeeded).toHaveBeenCalledWith('q', {
      targetTokenLimit: 50_000,
    });
    const msgs = sse.getRecentEvents(30).filter((e: any) => e.type === 'progress');
    expect(msgs.some((e: any) => /compacting history/i.test(e.data?.message ?? ''))).toBe(true);
  });

  test('below the trigger, no compaction runs', async () => {
    const executor = fakeExecutor();
    (executor as any).getMaxContextSize = vi.fn(() => 100_000);
    (executor as any).checkContextLimit = vi.fn().mockResolvedValue({
      estimatedTokens: 10_000,
      maxContextSize: 100_000,
    });
    (executor as any).condenseContextIfNeeded = vi.fn();
    const session = new ChatSession('s1', executor, new SSEStreamInstrumentation());

    await session.sendMessage('q');
    expect((executor as any).condenseContextIfNeeded).not.toHaveBeenCalled();
  });

  test('no configured budget → silent no-op, turn still runs', async () => {
    const executor = fakeExecutor();
    (executor as any).getMaxContextSize = vi.fn(() => null);
    const session = new ChatSession('s1', executor, new SSEStreamInstrumentation());
    await expect(session.sendMessage('q')).resolves.toBeUndefined();
  });
});

describe('ChatSession — mid-turn durability', () => {
  test('a failing turn persists the partial assistant content instead of losing it', async () => {
    const store = { write: vi.fn().mockResolvedValue(undefined), appendEvents: vi.fn().mockResolvedValue(undefined) } as any;
    const executor = fakeExecutor({
      executeStreaming: vi.fn().mockImplementation(async (_p: string, h: any) => {
        h({ reasoning_delta: 'let me think ' });
        h({ delta: 'partial answer ' });
        h({ delta: 'so far' });
        throw new Error('killed mid-turn');
      }),
    });
    const session = new ChatSession('s1', executor, new SSEStreamInstrumentation(), {
      historyStore: store,
      allowedSubagents: ['researcher'],
    });

    await expect(session.sendMessage('q')).rejects.toThrow(/killed mid-turn/);

    // The transcript (and the store) must contain the partial turn.
    const assistant = session.recentMessages(Infinity).find((m) => m.role === 'assistant');
    expect(assistant).toBeDefined();
    expect(assistant!.content).toBe('partial answer so far');
    expect(assistant!.thinking).toBe('let me think ');
    const lastWrite = store.write.mock.calls.at(-1)![0];
    const persisted = (lastWrite.messages as any[]).find((m) => m.role === 'assistant');
    expect(persisted?.content).toBe('partial answer so far');
  });

  test('streaming checkpoints write a provisional assistant message mid-turn', async () => {
    const store = { write: vi.fn().mockResolvedValue(undefined), appendEvents: vi.fn().mockResolvedValue(undefined) } as any;
    let midTurnWrites = 0;
    const executor = fakeExecutor({
      executeStreaming: vi.fn().mockImplementation(async (_p: string, h: any) => {
        h({ delta: 'chunk one' }); // first checkpoint fires immediately (throttle window starts at 0)
        await new Promise((r) => setTimeout(r, 10)); // let the persist chain run
        midTurnWrites = store.write.mock.calls.length;
        return { content: 'chunk one and done' };
      }),
    });
    const session = new ChatSession('s1', executor, new SSEStreamInstrumentation(), {
      historyStore: store,
    });

    await session.sendMessage('q');

    // user-persist (1) + provisional checkpoint (2) happened DURING the turn…
    expect(midTurnWrites).toBeGreaterThanOrEqual(2);
    const provisional = store.write.mock.calls[midTurnWrites - 1][0].messages as any[];
    expect(provisional.find((m) => m.role === 'assistant')?.content).toBe('chunk one');
    // …and the final write supersedes the provisional with the full turn.
    const final = store.write.mock.calls.at(-1)![0].messages as any[];
    const assistants = final.filter((m) => m.role === 'assistant');
    expect(assistants).toHaveLength(1);
    expect(assistants[0].content).toBe('chunk one and done');
  });

  test('a subagent’s progress is stored while its parent tool call is still open', async () => {
    // A delegated assignment runs for tens of minutes inside ONE parent tool
    // call, and the parent's `ToolCallFinished` does not fire until the child
    // is done. Its events are stored as they happen (session_events), so a
    // restart mid-run loses none of them.
    const store = { write: vi.fn().mockResolvedValue(undefined), appendEvents: vi.fn().mockResolvedValue(undefined) } as any;
    const stored = () => store.appendEvents.mock.calls.flatMap((c: any[]) => c[1]).map((b: any) => b.event);
    const executor = fakeExecutor({
      executeStreaming: vi.fn().mockImplementation(async (_p: string, h: any) => {
        h({ delta: 'delegating' });
        const host = getSubagentHost();
        expect(host).toBeDefined();
        host!.emit({ kind: 'started', runId: 'run-r', personaId: 'researcher', personaName: 'R', instruction: 'go' });
        await vi.waitFor(() => expect(stored()).toEqual(expect.arrayContaining([
          expect.objectContaining({ type: 'subagent_started', data: expect.objectContaining({ runId: 'run-r', personaId: 'researcher' }) }),
        ])), { timeout: 3_000 });
        host!.emit({ kind: 'tool_call', runId: 'run-r', personaId: 'researcher', id: 'call-1', name: 'fs_read', arguments: { path: 'notes.md' } });
        host!.emit({ kind: 'finished', runId: 'run-r', personaId: 'researcher', ok: true, report: 'the report' });
        await vi.waitFor(() => expect(stored()).toEqual(expect.arrayContaining([
          expect.objectContaining({ type: 'subagent_tool_call', data: expect.objectContaining({ runId: 'run-r', id: 'call-1' }) }),
          expect.objectContaining({ type: 'subagent_finished', data: expect.objectContaining({ runId: 'run-r', report: 'the report' }) }),
        ])), { timeout: 3_000 });
        return { content: 'delegating and done' };
      }),
    });
    const session = new ChatSession('s1', executor, new SSEStreamInstrumentation(), { historyStore: store });

    await session.sendMessage('q');
    // Each event is stored once, under its own seq.
    const seqs = store.appendEvents.mock.calls.flatMap((c: any[]) => c[1]).map((b: any) => b.seq);
    expect(new Set(seqs).size).toBe(seqs.length);
  });

  test('the transcript file captures the whole subagent tree, not just the parent', async () => {
    // The executor's own instrumentation only ever sees the top-level agent,
    // so a delegated run used to leave nothing in the text log but the
    // parent's single tool call — the child could work for an hour unrecorded.
    const executor = fakeExecutor({
      executeStreaming: vi.fn().mockImplementation(async () => {
        const host = getSubagentHost();
        expect(host).toBeDefined();
        host!.emit({
          kind: 'started',
          runId: 'run-x',
          personaId: 'planner',
          personaName: 'Planner',
          instruction: 'plan it',
        });
        host!.emit({
          kind: 'tool_call',
          runId: 'run-x',
          personaId: 'planner',
          id: 'call-9',
          name: 'memory_set',
          arguments: { key: 'draft_plan', value: 'the draft' },
        });
        host!.emit({ kind: 'finished', runId: 'run-x', personaId: 'planner', ok: true });
        return { content: 'delegated' };
      }),
    });

    const session = new ChatSession('tree-log', executor, new SSEStreamInstrumentation(), {});
    await session.sendMessage('delegate please');

    const transcript = join(testSynagentDir, 'logs', 'tree-log', 'transcript.jsonl');
    const lines = readFileSync(transcript, 'utf8')
      .split('\n')
      .filter(Boolean)
      .map((l) => JSON.parse(l));

    const types = lines.map((l) => l.type);
    expect(types).toContain('subagent_started');
    expect(types).toContain('subagent_tool_call');
    expect(types).toContain('subagent_finished');

    // The child's actual work must be recoverable from the file, not just the
    // fact that a child ran.
    const call = lines.find((l) => l.type === 'subagent_tool_call');
    expect(call.data.name).toBe('memory_set');
    expect(call.data.arguments.key).toBe('draft_plan');
    expect(call.data.personaId).toBe('planner');
  });

  test('keeps per-token deltas out of the transcript file', async () => {
    // Mirroring session events into the transcript must not drag the token
    // stream in with them: a single short turn emits hundreds of deltas that
    // bury the tool calls and transitions someone opens the file to find.
    const executor = fakeExecutor({
      executeStreaming: vi.fn().mockImplementation(async (_p: string, h: any) => {
        for (const delta of ['a', 'b', 'c', 'd']) h({ delta });
        return { content: 'abcd' };
      }),
    });

    const session = new ChatSession('no-deltas', executor, new SSEStreamInstrumentation(), {});
    await session.sendMessage('go');

    const lines = readFileSync(join(testSynagentDir, 'logs', 'no-deltas', 'transcript.jsonl'), 'utf8')
      .split('\n')
      .filter(Boolean)
      .map((l) => JSON.parse(l));
    const types = lines.map((l) => l.type);

    expect(types).not.toContain('token');
    expect(types).not.toContain('reasoning_token');
    // The assembled turn is still there — nothing of substance was lost.
    expect(types).toContain('message_assistant');
  });

  test('tells its subagents whether to narrate, defaulting to on', async () => {
    // The flag has to travel chat -> host -> subagent, or a delegated run
    // would narrate (or not) differently from the chat that spawned it.
    let seen: boolean | undefined = 'unset' as never;
    const executor = fakeExecutor({
      executeStreaming: vi.fn().mockImplementation(async () => {
        seen = getSubagentHost()?.descriptiveMode;
        return { content: 'ok' };
      }),
    });

    await new ChatSession('narrate-default', executor, new SSEStreamInstrumentation(), {}).sendMessage('go');
    expect(seen).toBe(true);

    await new ChatSession('narrate-off', executor, new SSEStreamInstrumentation(), {
      descriptiveMode: false,
    }).sendMessage('go');
    expect(seen).toBe(false);
  });

  test('publishes only the explicit persona delegation allow-list to subagent tools', async () => {
    let observed: string[] | undefined;
    const executor = fakeExecutor({
      executeStreaming: vi.fn().mockImplementation(async () => {
        observed = getSubagentHost()?.allowed;
        return { content: 'done' };
      }),
    });
    const session = new ChatSession('s1', executor, new SSEStreamInstrumentation(), {
      personaId: 'orchestrator',
      allowedSubagents: ['planner', 'reviewer'],
    });

    await session.sendMessage('delegate');

    expect(observed).toEqual(['planner', 'reviewer']);
  });

  test('run_coding_agent reaches the injected coding delegate with the chat\'s dir and scope', async () => {
    const calls: Array<Record<string, unknown>> = [];
    let result: unknown;
    const executor = fakeExecutor({
      executeStreaming: vi.fn().mockImplementation(async () => {
        result = await getSubagentHost()?.runCodingAgent?.({
          provider: 'codex', instruction: 'fix the bug', access: 'workspace-write', title: 'T',
        });
        return { content: 'ok' };
      }),
    });
    const session = new ChatSession('cs-delegate', executor, new SSEStreamInstrumentation(), {
      workingDirectory: '/repo/here',
      scope: { projectId: 'p1', taskId: 'p1:default' },
      delegateCoding: async (req) => { calls.push(req); return { ok: true, report: 'fixed', sessionId: 'sess_z' }; },
    });

    await session.sendMessage('go');

    expect(calls).toHaveLength(1);
    expect(calls[0]).toMatchObject({
      provider: 'codex', instruction: 'fix the bug', access: 'workspace-write', title: 'T',
      projectDirectory: '/repo/here', scope: { projectId: 'p1', taskId: 'p1:default' },
    });
    expect(typeof calls[0].emit).toBe('function');
    expect(typeof calls[0].registerCancel).toBe('function');
    expect(result).toMatchObject({ ok: true, report: 'fixed', sessionId: 'sess_z' });
  });

  test('run_coding_agent is unavailable when no coding delegate is injected', async () => {
    let host: ReturnType<typeof getSubagentHost>;
    const executor = fakeExecutor({
      executeStreaming: vi.fn().mockImplementation(async () => { host = getSubagentHost(); return { content: 'ok' }; }),
    });
    await new ChatSession('cs-nodelegate', executor, new SSEStreamInstrumentation(), {}).sendMessage('go');
    expect(host?.runCodingAgent).toBeUndefined();
  });

  test('allowAllSubagents publishes undefined (any persona) instead of the allow-list', async () => {
    // A general/scoped orchestrator chat opts into unrestricted delegation.
    // Undefined means "any configured persona" downstream (listSpawnablePersonas
    // treats it as no filter), and stays fresh as personas are added.
    let observed: string[] | undefined = ['sentinel'];
    const executor = fakeExecutor({
      executeStreaming: vi.fn().mockImplementation(async () => {
        observed = getSubagentHost()?.allowed;
        return { content: 'done' };
      }),
    });
    const session = new ChatSession('s-all', executor, new SSEStreamInstrumentation(), {
      allowedSubagents: ['planner'],
      allowAllSubagents: true,
    });

    await session.sendMessage('delegate');

    expect(observed).toBeUndefined();
  });
});

describe('ChatSession — notes and AGENTS.md together', () => {
  test('both are injected, once each, without stacking across turns', async () => {
    const fs = await import('fs');
    const path = await import('path');
    const dir = projectDir('chat-both-');
    fs.mkdirSync(path.join(dir, '.synagent'), { recursive: true });
    fs.writeFileSync(path.join(dir, '.synagent', 'notes.md'), '## Constraints\n- never force push\n');
    fs.writeFileSync(path.join(dir, 'AGENTS.md'), '# Guidance\n- use pnpm\n');

    const prompts: string[] = [];
    const executor = fakeExecutor();
    (executor as any).getSystemPrompt = vi.fn(() => 'BASE');
    (executor as any).setSystemPrompt = vi.fn((p: string) => prompts.push(p));
    const session = new ChatSession('s1', executor, new SSEStreamInstrumentation(), {
      workingDirectory: dir,
    });

    await session.sendMessage('one');
    await session.sendMessage('two');

    const last = prompts.at(-1)!;
    expect(last).toContain('never force push');
    expect(last).toContain('use pnpm');
    // Composed from the base each turn, so a second turn cannot double either
    // block — the failure mode that makes a system prompt grow without bound.
    expect(last.split('<project-notes')).toHaveLength(2);
    expect(last.split('<project-guidance')).toHaveLength(2);
    expect(last.split('BASE')).toHaveLength(2);
  });

  test('deleting AGENTS.md mid-session drops its block but keeps the notes', async () => {
    const fs = await import('fs');
    const path = await import('path');
    const dir = projectDir('chat-drop-');
    fs.mkdirSync(path.join(dir, '.synagent'), { recursive: true });
    fs.writeFileSync(path.join(dir, '.synagent', 'notes.md'), '## Constraints\n- keep me\n');
    fs.writeFileSync(path.join(dir, 'AGENTS.md'), '# Guidance\n- transient\n');

    const prompts: string[] = [];
    const executor = fakeExecutor();
    (executor as any).getSystemPrompt = vi.fn(() => 'BASE');
    (executor as any).setSystemPrompt = vi.fn((p: string) => prompts.push(p));
    const session = new ChatSession('s1', executor, new SSEStreamInstrumentation(), {
      workingDirectory: dir,
    });

    await session.sendMessage('one');
    fs.rmSync(path.join(dir, 'AGENTS.md'));
    await session.sendMessage('two');

    const last = prompts.at(-1)!;
    expect(last).not.toContain('<project-guidance');
    expect(last).toContain('keep me');
  });
});

describe('ChatSession — AGENTS.md size cap', () => {
  test('an oversized AGENTS.md is truncated in the prompt, with a pointer to the file', async () => {
    const fs = await import('fs');
    const path = await import('path');
    const dir = projectDir('chat-big-');
    // The project writes this file, not us, so its size is not ours to control
    // — and it is re-charged to the context window on every single turn.
    fs.writeFileSync(path.join(dir, 'AGENTS.md'), `# Guidance\n${'x'.repeat(40_000)}`);

    const prompts: string[] = [];
    const executor = fakeExecutor();
    (executor as any).getSystemPrompt = vi.fn(() => 'BASE');
    (executor as any).setSystemPrompt = vi.fn((p: string) => prompts.push(p));
    const session = new ChatSession('s1', executor, new SSEStreamInstrumentation(), {
      workingDirectory: dir,
    });

    await session.sendMessage('q');

    const injected = prompts.at(-1)!;
    expect(injected).toContain('AGENTS.md truncated in prompt');
    expect(injected.length).toBeLessThan(30_000);
  });
});

describe('ChatSession — attachments', () => {
  test('image/audio attachments reach executeStreaming and the user message', async () => {
    const executor = fakeExecutor();
    const session = new ChatSession('s1', executor, new SSEStreamInstrumentation());
    const attachments = [
      { data: 'QkFTRTY0', mimeType: 'image/png', name: 'pic.png' },
      { data: 'UklGRgAAAAA=', mimeType: 'audio/wav', name: 'clip.wav' },
    ];

    await session.sendMessage('what is this?', attachments);

    // The executor gets {images, audio} split by mime prefix, as the third arg.
    expect(executor.executeStreaming).toHaveBeenCalledTimes(1);
    const call = (executor.executeStreaming as any).mock.calls[0];
    expect(call[0]).toBe('what is this?');
    expect(call[2]).toEqual({
      images: [{ data: 'QkFTRTY0', mimeType: 'image/png', name: 'pic.png' }],
      audio: [{ data: 'UklGRgAAAAA=', mimeType: 'audio/wav', name: 'clip.wav' }],
    });
    // The stored user message carries them for the transcript + resume.
    const user = session.recentMessages(Infinity).find((m) => m.role === 'user');
    expect(user?.images).toEqual([{ data: 'QkFTRTY0', mimeType: 'image/png', name: 'pic.png' }]);
    expect(user?.audio).toEqual([{ data: 'UklGRgAAAAA=', mimeType: 'audio/wav', name: 'clip.wav' }]);
  });

  test('an attachment-only message (empty content) is accepted', async () => {
    const executor = fakeExecutor();
    const session = new ChatSession('s1', executor, new SSEStreamInstrumentation());

    await session.sendMessage('', [{ data: 'QkFTRTY0', mimeType: 'image/png' }]);

    expect(executor.executeStreaming).toHaveBeenCalledTimes(1);
    const call = (executor.executeStreaming as any).mock.calls[0];
    expect(call[0]).toBe('');
    expect(call[2]).toEqual({ images: [{ data: 'QkFTRTY0', mimeType: 'image/png' }] });
  });

  test('a text-only message passes no attachments argument', async () => {
    const executor = fakeExecutor();
    const session = new ChatSession('s1', executor, new SSEStreamInstrumentation());

    await session.sendMessage('plain');

    const call = (executor.executeStreaming as any).mock.calls[0];
    expect(call[2]).toBeUndefined();
  });
});

describe('ChatSession — snapshot history', () => {
  /** A turn that streams `chunk one` and then waits until released. */
  function streamingTurn() {
    let release!: () => void;
    const released = new Promise<void>((resolve) => { release = resolve; });
    const executor = fakeExecutor({
      executeStreaming: vi.fn().mockImplementation(async (_p: string, h: any) => {
        h({ delta: 'chunk one' });
        await released;
        return { content: 'chunk one and done' };
      }),
    });
    return { executor, release };
  }

  test('a session with an event log sends no messages, even mid-turn, and says how many there are', async () => {
    const { executor, release } = streamingTurn();
    const session = new ChatSession('logged', executor, new SSEStreamInstrumentation());
    const turn = session.sendMessage('q');
    await vi.waitFor(() => expect(session.lastAssistantText()).toBe('chunk one'));
    const snap = session.getSnapshot();
    expect(snap.status).toBe('running');
    expect(snap.metadata).toMatchObject({ hasEventLog: true, messageCount: 1 });
    expect(snap).not.toHaveProperty('messages');
    expect(session.getHead()).toEqual(snap);
    release();
    await turn;
    expect(session.getSnapshot()).not.toHaveProperty('messages');
    expect(session.getSnapshot().metadata?.messageCount).toBe(2);
  });

  test('a legacy session with no log keeps its messages and the provisional turn', async () => {
    const { executor, release } = streamingTurn();
    const sse = new SSEStreamInstrumentation();
    // Legacy: nothing in the log, so `messages` are the client's only source.
    vi.spyOn(sse, 'bufferStats').mockReturnValue({ events: 0, bytes: 0 });
    const session = new ChatSession('legacy', executor, sse);
    const turn = session.sendMessage('q');
    await vi.waitFor(() => expect(session.lastAssistantText()).toBe('chunk one'));
    const snap = session.getSnapshot();
    expect(snap.metadata).toMatchObject({ hasEventLog: false, messageCount: 1 });
    expect(snap.messages?.map((m) => [m.role, m.content])).toEqual([['user', 'q'], ['assistant', 'chunk one']]);
    // The head never carries them.
    expect(session.getHead()).not.toHaveProperty('messages');
    release();
    await turn;
    expect(session.getSnapshot().messages?.map((m) => m.content)).toEqual(['q', 'chunk one and done']);
  });

  test('recent messages end with the turn in flight, for a reader asking what the chat is doing now', async () => {
    const { executor, release } = streamingTurn();
    const session = new ChatSession('reader', executor, new SSEStreamInstrumentation());
    const turn = session.sendMessage('q');
    await vi.waitFor(() => expect(session.lastAssistantText()).toBe('chunk one'));
    expect(session.recentMessages(12).map((m) => [m.role, m.content])).toEqual([['user', 'q'], ['assistant', 'chunk one']]);
    expect(session.recentMessages(1).map((m) => m.content)).toEqual(['chunk one']);
    release();
    await turn;
    expect(session.recentMessages(12).map((m) => m.content)).toEqual(['q', 'chunk one and done']);
  });
});

describe('ChatSession skill assembly', () => {
  test('matches user text instead of system instructions, isolates scope, sends a notice and keeps a single body', async () => {
    const knowledge = await import('@syndatis-agent/core/services/knowledge/index');
    const { writeSkill } = await import('@syndatis-agent/core/plugins/builtin/knowledge-base/skills-store');
    const { InMemoryKnowledgeStore } = await import(new URL('../../../../core/test/unit/knowledgeStoreFake.ts', import.meta.url).href);
    knowledge.configureKnowledgeBase(knowledge.resolveKnowledgeConfig({}, {}));
    knowledge.setKnowledgeStoreForTests(new InMemoryKnowledgeStore());
    const executor = fakeExecutor(); const prompts: string[] = [];
    executor.getSystemPrompt = () => 'System talks about /skill review-contract';
    executor.setSystemPrompt = (p: string) => prompts.push(p);
    const scope = { projectId: 'chat-skills', taskId: 'chat-skills:default' };
    const session = new ChatSession('skills', executor, new SSEStreamInstrumentation(), { scope });
    try {
      await writeSkill((await knowledge.openKnowledgeBase()).kb!, { name: 'review-contract', summary: 'Review a contract.', when: 'When checking API contracts.',
        keywords: ['contract'], body: 'Verify argument and result shapes in current source.', scope: 'project', scopeId: scope.projectId });
      await session.sendMessage('Hello');
      expect(prompts.at(-1)).toContain('Available skills');
      expect(prompts.at(-1)).not.toContain('## Applied skill:');
      await session.sendMessage('/skill review-contract');
      expect(prompts.at(-1)).toContain('Verify argument and result shapes');
      await session.sendMessage('/skill review-contract');
      expect(prompts.at(-1)!.split('## Applied skill:')).toHaveLength(2);
      const notices = session.sseInstrumentation.getRecentEvents(100).filter((e) => e.type === 'executor_notice' && (e.data as any).kind === 'skill_applied');
      expect(notices).toHaveLength(1);
      expect(executor.executeStreaming).toHaveBeenCalledTimes(3);
      const otherExecutor = fakeExecutor();
      const other = new ChatSession('other-skills', otherExecutor, new SSEStreamInstrumentation(), { scope: { projectId: 'other', taskId: 'other:default' } });
      await other.sendMessage('/skill review-contract');
      expect(otherExecutor.setSystemPrompt).not.toHaveBeenCalled();
      await other.shutdown();
    } finally { await session.shutdown(); knowledge.setKnowledgeStoreForTests(null); }
  });
});
