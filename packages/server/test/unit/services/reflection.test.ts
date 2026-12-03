/**
 * A reflection chat reads the session it reflects on — its state now and its
 * whole stored log, paged, filtered and one event at a time — and nudges it
 * when the user asks: queued, or steered into its running turn.
 */
import { runWithToolAbortSignal } from '@syndatis-agent/core/lib/tool-abort';

import type { BufferedEvent } from '../../../src/instrumentation/event-log.js';
import { createReflectionTools, describeEvent, reflectionPrompt, type ReflectionHost } from '../../../src/services/reflection.js';
import type { Session } from '../../../src/sessions/Session.js';

const log: BufferedEvent[] = [];
for (let seq = 1; seq <= 300; seq++) {
  const type = seq % 3 === 0 ? 'tool_call' : seq % 3 === 1 ? 'tool_result' : 'token';
  log.push({ seq, event: { type, data: type === 'tool_call' ? { name: 'fs_read', arguments: { path: `f${seq}.ts` } } : { name: 'fs_read', result: seq === 151 ? 'needle in here' : 'ok', delta: 'x' } } as never });
}
log.push({ seq: 301, event: { type: 'message_user', data: { content: 'please fix', from: 'reflection', delivery: 'steer' } } as never });

function host(session: Partial<Session>): ReflectionHost {
  return {
    getOrResumeSession: async () => session as Session,
    listSessions: () => [{ id: 'child', type: 'chat', status: 'running', title: 'Delegate', createdAt: '', updatedAt: '', metadata: { parentSessionId: 'target' } } as never],
    readStoredEvents: async (_id, { afterSeq = 0, beforeSeq = Infinity, limit = 2000 }) => log.filter((e) => e.seq > afterSeq && e.seq < beforeSeq).slice(0, limit),
    readStoredTail: async (_id, limit) => log.slice(-limit).reverse(),
    readStoredEvent: async (_id, seq) => log.find((e) => e.seq === seq) ?? null,
  };
}

const fakeSession = (status: string | (() => string), sent: Array<[string, Record<string, unknown> | undefined]> = []) => {
  const current = () => (typeof status === 'function' ? status() : status);
  return {
    id: 'target', type: 'chat',
    get status() { return current(); },
    getHead: () => ({ id: 'target', type: 'chat', status: current(), title: 'Port the parser', createdAt: 'c', updatedAt: 'u', metadata: { goal: { text: 'Ship it', state: 'on' }, projectDirectory: '/w' } }),
    queuedMessages: () => [],
    lastAssistantText: () => 'Working on the lexer.',
    recentMessages: () => [{ role: 'user', content: 'go', timestamp: 't' }],
    messageRefusal: (delivery?: string) => (current() === 'running' && !delivery ? 'busy' : null),
    sendMessage: async (content: string, _a?: unknown, options?: Record<string, unknown>) => { sent.push([content, options]); },
  } as unknown as Session;
};

const call = async (tools: ReturnType<typeof createReflectionTools>, name: string, input: Record<string, unknown> = {}) =>
  JSON.parse(String(await tools.find((t) => t.name === name)!.executor(input)));

describe('reflection tools', () => {
  it('the prompt names the session and the rules for nudging and waiting', () => {
    const prompt = reflectionPrompt({ id: 'target', title: 'Port the parser' });
    expect(prompt).toContain('"Port the parser" (id target)');
    expect(prompt).toMatch(/Nudge only when the user asks/);
    expect(prompt).toContain('reflect_wait');
    expect(prompt).toMatch(/Wait \(reflect_wait\) only to supervise/);
  });

  it('status: the session now, with what runs under it', async () => {
    const tools = createReflectionTools(host(fakeSession('running')), 'target');
    expect(await call(tools, 'reflect_status')).toMatchObject({
      id: 'target', status: 'running', goal: { text: 'Ship it' }, directory: '/w',
      runningUnder: [{ id: 'child', title: 'Delegate' }], latestAssistantText: 'Working on the lexer.',
    });
  });

  it('history: the latest events by default, paged back, filtered, and one event whole', async () => {
    const tools = createReflectionTools(host(fakeSession('idle')), 'target');
    const latest = await call(tools, 'reflect_history', { limit: 5 });
    expect(latest.lastSeq).toBe(301);
    expect(latest.events.at(-1)).toMatch(/^#301 message_user: \(from reflection\) \(steer\) please fix/);
    // Token deltas are bulk, never shown.
    expect(latest.events.join('\n')).not.toMatch(/ token/);
    const back = await call(tools, 'reflect_history', { before_seq: latest.firstReturnedSeq, limit: 4 });
    expect(back.lastReturnedSeq).toBeLessThan(latest.firstReturnedSeq);
    const calls = await call(tools, 'reflect_history', { types: 'tool_call', after_seq: 0, limit: 3 });
    expect(calls.events).toEqual(['#3 tool_call: fs_read {"path":"f3.ts"}', '#6 tool_call: fs_read {"path":"f6.ts"}', '#9 tool_call: fs_read {"path":"f9.ts"}']);
    const found = await call(tools, 'reflect_history', { search: 'NEEDLE' });
    expect(found.events).toEqual(['#151 tool_result: fs_read needle in here']);
    expect(await call(tools, 'reflect_history', { seq: 151 })).toMatchObject({ seq: 151, event: { type: 'tool_result' } });
  });

  it('nudge: steered into a running session, marked as from the reflection', async () => {
    const sent: Array<[string, Record<string, unknown> | undefined]> = [];
    const tools = createReflectionTools(host(fakeSession('running', sent)), 'target');
    expect(await call(tools, 'reflect_nudge', { message: 'Stop editing the generated file.', mode: 'steer' }))
      .toMatchObject({ delivery: 'steered into the running turn' });
    expect(sent).toEqual([['Stop editing the generated file.', { delivery: 'steer', from: 'reflection' }]]);
  });

  it('nudge: a task paused on the dashboard is no longer paused once a nudge starts it', async () => {
    const clearPause = vi.fn().mockResolvedValue(undefined);
    const tools = createReflectionTools({ ...host(fakeSession('idle')), dashboard: { clearPause } }, 'target');
    expect(await call(tools, 'reflect_nudge', { message: 'Carry on with the parser.' })).toMatchObject({ delivery: 'started a turn' });
    expect(clearPause).toHaveBeenCalledWith('target');
  });

  it('wait: returns immediately with the state when the session is already at rest', async () => {
    const tools = createReflectionTools(host(fakeSession('idle')), 'target');
    const result = await call(tools, 'reflect_wait', {});
    expect(result).toMatchObject({ status: 'idle', waitedSeconds: 0 });
    expect(result.state).toMatchObject({ id: 'target', status: 'idle' });
  });

  it('wait: holds the turn until the session comes to rest', async () => {
    let status = 'running';
    const tools = createReflectionTools(host(fakeSession(() => status)), 'target');
    setTimeout(() => { status = 'completed'; }, 120);
    const result = await call(tools, 'reflect_wait', { timeout_seconds: 30 });
    expect(result).toMatchObject({ status: 'completed' });
    expect(result.timedOut).toBeUndefined();
    expect(result.state).toMatchObject({ status: 'completed' });
  });

  it('wait: times out with the current state when the session stays busy', async () => {
    const tools = createReflectionTools(host(fakeSession('running')), 'target');
    const result = await call(tools, 'reflect_wait', { timeout_seconds: 1 });
    expect(result).toMatchObject({ timedOut: true, status: 'running' });
    expect(result.state).toMatchObject({ id: 'target', status: 'running' });
  });

  it('wait: waiting-input is busy unless stop_on_waiting_input is set', async () => {
    const tools = createReflectionTools(host(fakeSession('waiting-input')), 'target');
    expect(await call(tools, 'reflect_wait', { stop_on_waiting_input: true })).toMatchObject({ status: 'waiting-input', waitedSeconds: 0 });
    expect(await call(tools, 'reflect_wait', { timeout_seconds: 1 })).toMatchObject({ timedOut: true, status: 'waiting-input' });
  });

  it('wait: interrupting the reflection chat ends the wait', async () => {
    const tools = createReflectionTools(host(fakeSession('running')), 'target');
    const controller = new AbortController();
    const pending = runWithToolAbortSignal(controller.signal, () => tools.find((t) => t.name === 'reflect_wait')!.executor({ timeout_seconds: 60 }));
    setTimeout(() => controller.abort(new Error('Stopped by the user')), 100);
    await expect(pending).resolves.toMatch(/^Error: Stopped by the user/);
  });

  it('describes events compactly and cuts long text', () => {
    const line = describeEvent({ seq: 7, event: { type: 'message_assistant', data: { content: 'y'.repeat(2000) } } as never }, 100);
    expect(line).toMatch(/^#7 message_assistant: y{100}… \(2000 chars; read it whole with seq\)$/);
  });
});
