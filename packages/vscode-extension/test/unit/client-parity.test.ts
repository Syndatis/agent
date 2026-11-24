/**
 * The routes the extension now calls, on the wire: the outline replay, the
 * connection switch's null semantics, the TODO stream's repeated lists, and
 * the bodies of the goal, directory and project calls.
 */
import { afterEach, describe, expect, it, vi } from 'vitest';

import { SyndatisClient, connectionSwitchBody } from '../../src/api/client';

interface Sent {
  url: string;
  method: string;
  body?: unknown;
}

function installFakeServer(answer: (url: URL) => unknown = () => ({ ok: true })): Sent[] {
  const sent: Sent[] = [];
  vi.stubGlobal('fetch', async (url: string, init: RequestInit = {}) => {
    const parsed = new URL(url);
    if (parsed.pathname === '/api/sessions') {
      return new Response(JSON.stringify({ sessionId: 'abc' }), { status: 201, headers: { 'content-type': 'application/json' } });
    }
    sent.push({ url: `${parsed.pathname}${parsed.search}`, method: init.method ?? 'GET', body: init.body ? JSON.parse(String(init.body)) : undefined });
    return new Response(JSON.stringify(answer(parsed)), { status: 200, headers: { 'content-type': 'application/json' } });
  });
  return sent;
}

function streamResponse(frames: string[]): Response {
  const encoder = new TextEncoder();
  return new Response(
    new ReadableStream<Uint8Array>({
      start(controller) {
        for (const frame of frames) controller.enqueue(encoder.encode(frame));
      },
    }),
    { status: 200 },
  );
}

afterEach(() => {
  vi.unstubAllGlobals();
});

const client = () => new SyndatisClient({ baseUrl: 'http://server:4040', apiKey: 'k' });

describe('connectionSwitchBody', () => {
  it('sends only what changes; null resets, empty and undefined are left out', () => {
    expect(connectionSwitchBody('c2', { model: 'm', note: 'why' })).toEqual({ connectionId: 'c2', model: 'm', note: 'why' });
    expect(connectionSwitchBody(undefined, { model: null, effort: 'high' })).toEqual({ model: null, effort: 'high' });
    expect(connectionSwitchBody(undefined, { model: '', effort: undefined, note: '' })).toEqual({});
  });
});

describe('session routes', () => {
  it('PATCHes the connection and PUTs the goal', async () => {
    const sent = installFakeServer((url) => (url.pathname.endsWith('/goal') ? { goal: null } : { ok: true, continued: true }));
    await client().switchSessionConnection('s1', undefined, { effort: null });
    await client().setSessionGoal('s1', { state: 'off' });
    expect(sent).toEqual([
      { url: '/api/agent-sessions/s1/connection', method: 'PATCH', body: { effort: null } },
      { url: '/api/agent-sessions/s1/goal', method: 'PUT', body: { state: 'off' } },
    ]);
  });

  it('reads a closed run’s steps and one cut event', async () => {
    const sent = installFakeServer(() => ({ events: [], omitted: 0, seq: 9, event: { type: 'x', data: {} } }));
    await client().getRunEvents('s1', 'run 1', 10, 20);
    await client().getSessionEvent('s1', 9);
    expect(sent.map((s) => s.url)).toEqual(['/api/agent-sessions/s1/runs/run%201/events?from=10&to=20', '/api/agent-sessions/s1/events/9']);
  });

  it('says how a busy chat takes a message, and takes a waiting one back', async () => {
    const sent = installFakeServer();
    await client().sendMessage('s1', 'into the turn', undefined, undefined, 'steer');
    await client().sendMessage('s1', 'plain');
    await client().cancelQueuedMessage('s1', 'q 1');
    expect(sent).toEqual([
      { url: '/api/agent-sessions/s1/messages', method: 'POST', body: { content: 'into the turn', delivery: 'steer' } },
      { url: '/api/agent-sessions/s1/messages', method: 'POST', body: { content: 'plain' } },
      { url: '/api/agent-sessions/s1/queue/q%201', method: 'DELETE', body: undefined },
    ]);
  });

  it('sets the working directory and resumes a workflow', async () => {
    const sent = installFakeServer(() => ({ directory: '/w', ok: true }));
    await client().setSessionWorkingDirectory('s1', '/w');
    await client().resumeSession('wf1');
    expect(sent).toEqual([
      { url: '/api/chat-history/sessions/s1/working-directory', method: 'PATCH', body: { directory: '/w' } },
      { url: '/api/agent-sessions/wf1/resume', method: 'POST', body: {} },
    ]);
  });
});

describe('workspace routes', () => {
  it('creates a project with its default directory, and changes it', async () => {
    const sent = installFakeServer((url) => (url.pathname === '/api/projects' ? { project: { id: 'p' }, tasks: [] } : { project: { id: 'p' } }));
    await client().createProject('P', undefined, '/w/p');
    await client().setProjectDirectory('p', '');
    expect(sent).toEqual([
      { url: '/api/projects', method: 'POST', body: { name: 'P', defaultDirectory: '/w/p' } },
      { url: '/api/projects/p', method: 'PATCH', body: { defaultDirectory: '' } },
    ]);
  });

  it('lists artifacts by scope and deletes one by id', async () => {
    const sent = installFakeServer(() => ({ artifacts: [], deleted: 'x' }));
    await client().listArtifacts({ taskId: 'p:t', limit: 200 });
    await client().deleteArtifact('task:p:t:bench');
    expect(sent.map((s) => `${s.method} ${s.url}`)).toEqual([
      'GET /api/artifacts?taskId=p%3At&limit=200',
      'DELETE /api/artifacts?id=task%3Ap%3At%3Abench',
    ]);
  });
});

describe('streams', () => {
  it('asks for the outline replay when told to', async () => {
    const urls: string[] = [];
    vi.stubGlobal('fetch', async (url: string) => {
      urls.push(url);
      return streamResponse([]);
    });
    const sub = client().subscribeSession('s1', () => undefined, undefined, { outline: true });
    await vi.waitFor(() => expect(urls).toHaveLength(1));
    sub.close();
    expect(urls[0]).toBe('http://server:4040/api/agent-sessions/s1/stream?outline=1');
  });

  it('follows several TODO lists on one connection, opening and announcing', async () => {
    const urls: string[] = [];
    vi.stubGlobal('fetch', async (url: string) => {
      urls.push(url);
      return streamResponse(['data: {"list":"session:s1","rev":3}\n\n', 'data: not json\n\n']);
    });
    const changes: unknown[] = [];
    const onOpen = vi.fn();
    const sub = client().subscribeTodoLists(['session:s1', 'task:p:t'], (c) => changes.push(c), { onOpen });
    await vi.waitFor(() => expect(changes).toHaveLength(1));
    sub.close();
    expect(urls[0]).toBe('http://server:4040/api/todos/stream?list=session%3As1&list=task%3Ap%3At');
    expect(onOpen).toHaveBeenCalledTimes(1);
    expect(changes).toEqual([{ list: 'session:s1', rev: 3 }]);
  });
});
