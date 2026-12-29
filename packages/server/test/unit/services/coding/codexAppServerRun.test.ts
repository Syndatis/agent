/**
 * Codex runs through its app-server (codex-app-server-run.ts), against a fake
 * that speaks the same JSON-RPC: a turn and its steps, a message steered into
 * the running turn, one queued behind it, goal changes through the process
 * that owns the thread, the app-server continuing an active goal by itself,
 * an approval relayed to the user, and a stop.
 */
import { mkdtempSync, readFileSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join, resolve } from 'node:path';

import type { SessionEvent } from '@syndatis-agent/session-view';

import { codexAppServerArgs, runCodexAppServer } from '../../../../src/services/coding/codex-app-server-run.js';
import { CodingInput, type AskQuestion, type CodingLease, type CodingRun, type PermissionRequest } from '../../../../src/services/coding/runner.js';

const FAKE = resolve(__dirname, '../../../fixtures/fake-codex-app-server.mjs');
let dir: string;
let logFile: string;
beforeEach(() => {
  dir = mkdtempSync(join(tmpdir(), 'codex-app-server-'));
  logFile = join(dir, 'requests.log');
  vi.stubEnv('SYNDATIS_CODEX_BIN', FAKE);
  vi.stubEnv('SYNDATIS_CODEX_GRACE_MS', '150');
  vi.stubEnv('FAKE_LOG', logFile);
});
afterEach(() => {
  vi.unstubAllEnvs();
  rmSync(dir, { recursive: true, force: true });
});

const lease = { instructions: 'KNOWLEDGE', token: 't', url: '', close: async () => {} } as unknown as CodingLease;
const requests = () => readFileSync(logFile, 'utf8').trim().split('\n').map((line) => JSON.parse(line) as { method: string; params: Record<string, any> });

function start(prompt: string | undefined, extra: Partial<CodingRun> = {}, permission: PermissionRequest = async () => true, askQuestion?: AskQuestion) {
  const input = new CodingInput();
  if (prompt) input.push(prompt);
  const events: SessionEvent[] = [];
  const controller = new AbortController();
  const run = runCodexAppServer({ provider: 'codex', projectDirectory: dir, prompt: prompt ?? '', input, ...extra } as CodingRun,
    (event) => { events.push(event); }, permission, controller.signal, lease, 'PREFACE', askQuestion);
  return { input, events, controller, run };
}
const typed = (events: SessionEvent[], type: string) => events.filter((e) => e.type === type).map((e) => e.data as Record<string, any>);

describe('a Codex run through the app-server', () => {
  it('runs a turn: the thread, its steps under exec names, the answer, then ends once nothing follows', async () => {
    const { events, run } = start('Build it');
    await run;
    expect(typed(events, 'provider_session')).toEqual([{ id: 'th-new' }]);
    expect(typed(events, 'tool_call')).toEqual([{ id: 'cmd-turn-1', name: 'command_execution', arguments: 'make' }]);
    expect(typed(events, 'tool_result')).toEqual([{ id: 'cmd-turn-1', name: 'command_execution', result: 'built' }]);
    expect(typed(events, 'message_assistant')).toEqual([{ content: expect.stringContaining('Build it') }]);
    const turnStart = requests().find((r) => r.method === 'turn/start')!;
    // The first message of a run carries the preface, as exec's stdin did.
    expect(turnStart.params.input[0].text).toBe('PREFACE\n\n---\n\nUser assignment:\nBuild it');
    expect(requests().map((r) => r.method)).toEqual(['initialize', 'thread/start', 'turn/start']);
  });

  it('resumes the chat thread on a later run', async () => {
    const { run } = start('Again', { providerSessionId: 'th-old' });
    await run;
    expect(requests().find((r) => r.method === 'thread/resume')?.params).toMatchObject({ threadId: 'th-old', cwd: dir, excludeTurns: true });
  });

  it('steers a message into the running turn and queues another behind it', async () => {
    vi.stubEnv('FAKE_TURN_MS', '400');
    const { input, events, run } = start('First');
    await vi.waitFor(() => expect(typed(events, 'tool_call')).toHaveLength(1));
    input.push('also this', { priority: 'next', id: 's1' });
    input.push('and then that', { priority: 'later', id: 'q1' });
    await run;
    expect(typed(events, 'coding_delivered')).toEqual([{ ids: ['s1'], mode: 'steer' }, { ids: ['q1'], mode: 'queue' }]);
    const steer = requests().find((r) => r.method === 'turn/steer')!;
    expect(steer.params).toMatchObject({ threadId: 'th-new', expectedTurnId: 'turn-1', input: [{ type: 'text', text: 'also this' }] });
    expect(typed(events, 'message_assistant').map((m) => m.content)).toEqual(['did: PREFACE\n\n---\n\nUser assignment:\nFirst + also this', 'did: and then that']);
  });

  it('sends attached images as image inputs (data URLs) ahead of the text, in a turn and in a steer', async () => {
    vi.stubEnv('FAKE_TURN_MS', '400');
    const png = { data: 'iVBORw0KGgo=', mimeType: 'image/png', name: 'shot.png' };
    const input = new CodingInput();
    input.push('What is in it?', { images: [png] });
    const { events, run } = start(undefined, { input });
    await vi.waitFor(() => expect(typed(events, 'tool_call')).toHaveLength(1));
    input.push('', { priority: 'next', id: 's1', images: [{ data: '/9j/4AAQ', mimeType: 'image/jpeg' }] });
    await run;
    const turnStart = requests().find((r) => r.method === 'turn/start')!;
    expect(turnStart.params.input).toEqual([
      { type: 'image', url: 'data:image/png;base64,iVBORw0KGgo=' },
      { type: 'text', text: 'PREFACE\n\n---\n\nUser assignment:\nWhat is in it?', text_elements: [] },
    ]);
    // An image sent alone has no text item.
    expect(requests().find((r) => r.method === 'turn/steer')!.params.input).toEqual([{ type: 'image', url: 'data:image/jpeg;base64,/9j/4AAQ' }]);
  });

  it('a queued message taken back before its turn never goes out', async () => {
    vi.stubEnv('FAKE_TURN_MS', '300');
    const { input, events, run } = start('First');
    await vi.waitFor(() => expect(typed(events, 'tool_call')).toHaveLength(1));
    input.push('not this', { priority: 'later', id: 'q1' });
    input.cancel('q1');
    await run;
    expect(requests().filter((r) => r.method === 'turn/start')).toHaveLength(1);
  });

  it('changes the goal mid-turn through the same process, and reports what Codex makes of it', async () => {
    vi.stubEnv('FAKE_TURN_MS', '300');
    const { input, events, run } = start('First');
    await vi.waitFor(() => expect(input.codex?.turnActive).toBe(true));
    expect((await input.codex!.goal('thread/goal/set', { origin: 'user', objective: 'Ship', status: 'paused' })).goal).toMatchObject({ status: 'paused' });
    expect((await input.codex!.goal('thread/goal/clear', { origin: 'user' })).cleared).toBe(true);
    await run;
    expect(typed(events, 'coding_goal')).toEqual([{ goal: expect.objectContaining({ objective: 'Ship', status: 'paused' }) }, { goal: null }]);
    expect(input.codex).toBeUndefined();
  });

  it('a goal run sets the goal on the loaded thread, and the app-server carries it to the end by itself', async () => {
    vi.stubEnv('FAKE_GOAL_TURNS', '3');
    const { events, run } = start(undefined, { providerSessionId: 'th-g', goal: { status: 'active', objective: 'Ship the parser' } });
    await run;
    expect(requests().filter((r) => r.method === 'turn/start')).toHaveLength(0);
    expect(typed(events, 'coding_turn_start')).toHaveLength(3);
    expect(typed(events, 'coding_goal').at(-1)).toEqual({ goal: expect.objectContaining({ status: 'complete', objective: 'Ship the parser' }) });
  });

  it("relays Codex's approval request to the user", async () => {
    const asked: Array<[string, Record<string, unknown>]> = [];
    const { events, run } = start('This needs approval', {}, async (tool: string, args: Record<string, unknown>) => { asked.push([tool, args]); return false; });
    await run;
    expect(asked).toEqual([['command_execution', expect.objectContaining({ command: 'rm -rf build' })]]);
    expect(typed(events, 'message_assistant').map((m) => m.content)).toContain('approval: decline');
  });

  it('joins the argv of a legacy approval request into one command line', async () => {
    const asked: Array<Record<string, unknown>> = [];
    const { run } = start('This legacy call needs approval', {}, async (_tool: string, args: Record<string, unknown>) => { asked.push(args); return true; });
    await run;
    expect(asked).toEqual([expect.objectContaining({ command: 'rm -rf build' })]);
  });

  it('relays tool questions with descriptions and returns answers by question id', async () => {
    const ask = vi.fn<AskQuestion>()
      .mockImplementationOnce(async (prompt, options) => {
        expect(prompt).toBe('Protocol: Which limits?');
        expect(options).toEqual([
          expect.objectContaining({ label: 'Uncapped', description: 'No deadline' }),
          expect.objectContaining({ label: 'Capped', description: 'Ten minutes' }),
          expect.objectContaining({ label: 'Other', requiredParams: [{ name: 'answer', type: 'string', label: 'Your answer', required: true }] }),
        ]);
        return options[1].name;
      })
      .mockImplementationOnce(async (prompt, options) => {
        expect(prompt).toBe('Notes: Any constraints?');
        expect(options).toEqual([expect.objectContaining({ label: 'Reply' })]);
        return 'Preserve the logs';
      });
    const { events, run } = start('This needs input', {}, undefined, ask);
    await run;
    expect(ask).toHaveBeenCalledTimes(2);
    expect(typed(events, 'message_assistant').map((m) => m.content)).toContain('answers: {"answers":{"limits":{"answers":["Capped"]},"notes":{"answers":["Preserve the logs"]}}}');
  });

  it('answers no tool questions without a callback, or after dismissal', async () => {
    const ask = vi.fn<AskQuestion>().mockResolvedValue(null);
    const { events, run } = start('This needs input', {}, undefined, ask);
    await run;
    expect(ask).toHaveBeenCalledTimes(1);
    expect(typed(events, 'message_assistant').map((m) => m.content)).toContain('answers: {"answers":{}}');
    const noCallback = start('This needs input');
    await noCallback.run;
    expect(typed(noCallback.events, 'message_assistant').map((m) => m.content)).toContain('answers: {"answers":{}}');
  });

  it('steers an async answer into the running turn, and asks only once per item', async () => {
    vi.stubEnv('FAKE_TURN_MS', '300');
    const ask = vi.fn<AskQuestion>().mockImplementation(async (_prompt, options) => options[1].name);
    const { events, run } = start('Codex asks asynchronously duplicate', {}, undefined, ask);
    await run;
    expect(ask).toHaveBeenCalledTimes(1);
    expect(requests().find((r) => r.method === 'turn/steer')?.params.input).toEqual([{ type: 'text', text: 'User answered "Which limits?":\nCapped', text_elements: [] }]);
    expect(typed(events, 'message_user')).toEqual([{ content: 'User answered "Which limits?":\nCapped' }]);
  });

  it('keeps an unanswered async question after the turn, and starts a new turn with the reply', async () => {
    let answer!: (value: string) => void;
    const ask = vi.fn<AskQuestion>().mockImplementation(() => new Promise((resolve) => { answer = resolve; }));
    const { events, input, run } = start('Codex asks asynchronously freeform', {}, undefined, ask);
    let finished = false;
    void run.then(() => { finished = true; });
    await vi.waitFor(() => expect(typed(events, 'coding_result')).toHaveLength(1));
    await new Promise((resolve) => setTimeout(resolve, 250));
    expect(finished).toBe(false);
    expect(input.codex).toBeDefined();
    answer('Use a 15-minute deadline');
    await run;
    expect(requests().filter((r) => r.method === 'turn/start')).toHaveLength(2);
    expect(typed(events, 'message_user')).toEqual([{ content: 'User answered "Which limits?":\nUse a 15-minute deadline' }]);
  });

  it('does not send an async answer after the user stops the run', async () => {
    let answer!: (value: string) => void;
    const ask: AskQuestion = () => new Promise((resolve) => { answer = resolve; });
    const { events, controller, run } = start('Codex asks asynchronously', {}, undefined, ask);
    await vi.waitFor(() => expect(answer).toBeDefined());
    controller.abort();
    await run;
    answer('Capped');
    await Promise.resolve();
    expect(typed(events, 'message_user')).toEqual([]);
    expect(requests().filter((r) => r.method === 'turn/start')).toHaveLength(1);
  });

  it('a working directory that is gone fails the run, not the server', async () => {
    const { run } = start('Hello', { projectDirectory: join(dir, 'gone') });
    await expect(run).rejects.toThrow(/Could not start Codex/);
  });

  it('a steer sent between turns starts the next turn instead of waiting for ever', async () => {
    vi.stubEnv('SYNDATIS_CODEX_GRACE_MS', '1500');
    const { input, events, run } = start('First');
    await vi.waitFor(() => expect(typed(events, 'coding_result')).toHaveLength(1));
    input.push('one more thing', { priority: 'next', id: 's1' });
    await run;
    expect(typed(events, 'coding_delivered')).toEqual([{ ids: ['s1'], mode: 'queue' }]);
    expect(typed(events, 'message_assistant').at(-1)?.content).toBe('did: one more thing');
  });

  it('a stop interrupts the turn and ends the run without an error', async () => {
    vi.stubEnv('FAKE_TURN_MS', '5000');
    const { events, controller, run } = start('Long one');
    await vi.waitFor(() => expect(typed(events, 'tool_call')).toHaveLength(1));
    controller.abort();
    await expect(run).resolves.toBeUndefined();
    expect(requests().map((r) => r.method)).toContain('turn/interrupt');
  });

  it('puts the run settings on the app-server command line', () => {
    expect(codexAppServerArgs({ provider: 'codex', projectDirectory: dir, prompt: '', access: 'workspace-write', model: 'm1', effort: 'high' } as CodingRun)).toEqual([
      'app-server', '-c', 'approval_policy="on-request"', '-c', 'approvals_reviewer="auto_review"', '-c', 'sandbox_mode="workspace-write"',
      '-c', 'model_reasoning_effort="high"', '-c', 'model="m1"',
    ]);
  });

  it('lets a writable run write in the other folders it was granted', () => {
    const run = { provider: 'codex', projectDirectory: dir, prompt: '', grantedDirectories: ['/work/a', '/work/"b'] } as CodingRun;
    expect(codexAppServerArgs({ ...run, access: 'workspace-write' })).toContain('sandbox_workspace_write.writable_roots=["/work/a","/work/\\"b"]');
    expect(codexAppServerArgs({ ...run, access: 'read-only' }).join(' ')).not.toContain('writable_roots');
  });
});
