import { afterEach, describe, expect, it, vi } from 'vitest';

import { ServerClient } from '../../src/lib/server-client';

interface Sent {
  url: string;
  method: string;
  body?: unknown;
}

function jsonResponse(body: unknown, status = 200): Response {
  return new Response(JSON.stringify(body), { status, headers: { 'content-type': 'application/json' } });
}

/** A server that logs every call in and answers each route from `answers` (by "METHOD path"). */
function serve(answers: Record<string, () => Response>): Sent[] {
  const sent: Sent[] = [];
  vi.stubGlobal('fetch', vi.fn(async (input: string | URL | Request, init?: RequestInit) => {
    const url = String(input);
    const method = init?.method ?? 'GET';
    if (url.endsWith('/api/sessions')) return jsonResponse({ sessionCookie: 'sid=1' });
    const path = url.replace('http://agent.test', '');
    sent.push({ url: path, method, ...(typeof init?.body === 'string' ? { body: JSON.parse(init.body) } : {}) });
    const answer = answers[`${method} ${path}`];
    if (!answer) throw new Error(`unexpected ${method} ${path}`);
    return answer();
  }));
  return sent;
}

const client = () => new ServerClient({ baseUrl: 'http://agent.test', apiKey: 'k' });

describe('ServerClient bodies', () => {
  afterEach(() => {
    vi.unstubAllGlobals();
  });

  it('sends every JSON body as JSON, through its own routes and the shared client', async () => {
    const types: string[] = [];
    vi.stubGlobal('fetch', vi.fn(async (input: string | URL | Request, init?: RequestInit) => {
      if (String(input).endsWith('/api/sessions')) return jsonResponse({ sessionCookie: 'sid=1' });
      if (typeof init?.body === 'string') types.push(new Headers(init.headers).get('content-type') ?? '(none)');
      return jsonResponse({ sessionId: 's1', goal: null });
    }));
    await client().createSession({ type: 'chat' });
    await client().sendMessage('s1', 'hi');
    await client().setGoal('s1', { state: 'off' });
    expect(types).toEqual(['application/json', 'application/json', 'application/json']);
  });
});

describe('ServerClient links', () => {
  afterEach(() => {
    vi.unstubAllGlobals();
  });

  it('moves deliverable and artifact links onto the address this client reached the server at', async () => {
    const token = 'A'.repeat(32);
    const own = (path: string) => `http://127.0.0.1:4040${path}`;
    serve({
      'GET /api/deliverables?sessionId=s1': () => jsonResponse({
        folder: '/work/.synagent/deliverables', folderHref: '', folderUrl: own(`/api/deliverables/s1/${token}/`),
        entries: [{ path: 'report.md', size: 1, modified: '', href: '', url: own(`/api/deliverables/s1/${token}/report.md`) }],
      }),
      'GET /api/artifacts/files?id=global%3Adash': () => jsonResponse({
        id: 'global:dash', name: 'dash', href: '', url: own(`/api/artifacts/global:dash/${token}/`),
        files: [{ path: 'index.html', size: 1, modified: '', href: '', url: 'https://example.com/elsewhere' }],
      }),
    });
    const list = await client().listDeliverables('s1');
    expect(list.entries[0].url).toBe(`http://agent.test/api/deliverables/s1/${token}/report.md`);
    expect(list.folderUrl).toBe(`http://agent.test/api/deliverables/s1/${token}/`);
    const files = await client().getArtifactFiles('global:dash');
    expect(files.url).toBe(`http://agent.test/api/artifacts/global:dash/${token}/`);
    // Not a link to the server: left as it is.
    expect(files.files[0].url).toBe('https://example.com/elsewhere');
  });
});

describe('ServerClient session routes', () => {
  afterEach(() => {
    vi.unstubAllGlobals();
  });

  it('sends attachments only when there are some', async () => {
    const sent = serve({ 'POST /api/agent-sessions/s1/messages': () => jsonResponse({ accepted: true }, 202) });
    await client().sendMessage('s1', 'look', [{ data: 'AA==', mimeType: 'image/png', name: 'a.png' }]);
    await client().sendMessage('s1', 'plain', []);
    expect(sent[0].body).toEqual({ content: 'look', attachments: [{ data: 'AA==', mimeType: 'image/png', name: 'a.png' }] });
    expect(sent[1].body).toEqual({ content: 'plain' });
  });

  it('moves a chat, sending null to reset a model and leaving out what is unchanged', async () => {
    const sent = serve({ 'PATCH /api/agent-sessions/s1/connection': () => jsonResponse({ ok: true, continued: true }) });
    await client().switchConnection('s1', { connectionId: 'local', note: 'out of credit' });
    await client().switchConnection('s1', { model: null, effort: 'high' });
    expect(sent[0].body).toEqual({ connectionId: 'local', note: 'out of credit' });
    expect(sent[1].body).toEqual({ model: null, effort: 'high' });
  });

  it('reads a refused compaction as an answer, not an error', async () => {
    serve({ 'POST /api/agent-sessions/s1/compact': () => jsonResponse({ ok: false, message: 'Nothing to summarise.' }, 409) });
    await expect(client().compactSession('s1')).resolves.toEqual({ ok: false, message: 'Nothing to summarise.' });
  });

  it('sets a goal, titles, the working directory, and deletes', async () => {
    const sent = serve({
      'PUT /api/agent-sessions/s1/goal': () => jsonResponse({ goal: null }),
      'PUT /api/chat-history/sessions/s1/title': () => jsonResponse({ sessionId: 's1', title: 'Named' }),
      'POST /api/chat-history/sessions/s1/title': () => jsonResponse({ sessionId: 's1', title: 'Generated' }),
      'PATCH /api/chat-history/sessions/s1/working-directory': () => jsonResponse({ directory: '/w' }),
      'DELETE /api/agent-sessions/s1': () => new Response(null, { status: 204 }),
      'POST /api/agent-sessions/s1/resume': () => jsonResponse({ ok: true }),
    });
    await expect(client().setGoal('s1', { state: 'off' })).resolves.toBeNull();
    await expect(client().setTitle('s1', 'Named')).resolves.toBe('Named');
    await expect(client().generateTitle('s1')).resolves.toBe('Generated');
    await expect(client().setWorkingDirectory('s1', '/w')).resolves.toBe('/w');
    await client().deleteSession('s1');
    await client().resumeWorkflow('s1');
    expect(sent[0].body).toEqual({ state: 'off' });
    expect(sent[3].body).toEqual({ directory: '/w' });
  });

  it('asks for a folded run and one whole event', async () => {
    const sent = serve({
      'GET /api/agent-sessions/s1/runs/run%201/events?from=10&to=20': () => jsonResponse({ events: [], omitted: 0 }),
      'GET /api/agent-sessions/s1/events/15': () => jsonResponse({ seq: 15, event: { type: 'tool_result', data: {} } }),
    });
    await client().getRunEvents('s1', 'run 1', 10, 20);
    await client().getSessionEvent('s1', 15);
    expect(sent.map((s) => s.url)).toEqual(['/api/agent-sessions/s1/runs/run%201/events?from=10&to=20', '/api/agent-sessions/s1/events/15']);
  });

  it('opens the session stream in outline when asked', async () => {
    const sent: string[] = [];
    vi.stubGlobal('fetch', vi.fn(async (input: string | URL | Request) => {
      const url = String(input);
      if (url.endsWith('/api/sessions')) return jsonResponse({ sessionCookie: 'sid=1' });
      sent.push(url);
      return new Response('data: {"type":"replay_complete","data":{}}\n\n', { headers: { 'content-type': 'text/event-stream' } });
    }));
    const controller = new AbortController();
    for await (const event of client().streamSession('s1', controller.signal, { outline: true })) {
      expect(event.type).toBe('replay_complete');
      controller.abort();
    }
    expect(sent[0]).toBe('http://agent.test/api/agent-sessions/s1/stream?outline=1');
  });
});

describe('ServerClient TODO, workspace and server routes', () => {
  afterEach(() => {
    vi.unstubAllGlobals();
  });

  it('reads TODO lists by session and by address, and follows invalidations', async () => {
    const sent = serve({
      'GET /api/todos?sessionId=s1': () => jsonResponse({ list: 'session:s1' }),
      'GET /api/todos/list?list=task%3Ap%3At': () => jsonResponse({ list: 'task:p:t' }),
    });
    await client().getTodoSnapshot('s1');
    await client().getTodoList('task:p:t');
    expect(sent.map((s) => s.url)).toEqual(['/api/todos?sessionId=s1', '/api/todos/list?list=task%3Ap%3At']);

    vi.unstubAllGlobals();
    const urls: string[] = [];
    vi.stubGlobal('fetch', vi.fn(async (input: string | URL | Request) => {
      const url = String(input);
      if (url.endsWith('/api/sessions')) return jsonResponse({ sessionCookie: 'sid=1' });
      urls.push(url);
      return new Response('data: {"list":"session:s1","rev":4}\n\ndata: not json\n\ndata: {"list":"task:p:t","rev":2}\n\n', {
        headers: { 'content-type': 'text/event-stream' },
      });
    }));
    const controller = new AbortController();
    const seen: Array<{ list: string; rev: number }> = [];
    for await (const change of client().streamTodoInvalidations(['session:s1', 'task:p:t'], controller.signal)) {
      seen.push(change);
      if (seen.length === 2) controller.abort();
    }
    expect(urls[0]).toBe('http://agent.test/api/todos/stream?list=session%3As1&list=task%3Ap%3At');
    expect(seen).toEqual([{ list: 'session:s1', rev: 4 }, { list: 'task:p:t', rev: 2 }]);
  });

  it('uses the dashboard, disk and artifact routes the desktop uses', async () => {
    const sent = serve({
      'GET /api/dashboard?hours=6': () => jsonResponse({ running: [], paused: [] }),
      'POST /api/dashboard/tasks/s1/pause': () => jsonResponse({ pause: { sessionId: 's1' } }),
      'POST /api/dashboard/tasks/s1/resume': () => jsonResponse({ ok: true }),
      'POST /api/dashboard/tasks/s1/status': () => jsonResponse({ report: { text: 'fine' } }),
      'PUT /api/disk/config': () => jsonResponse({ disks: [] }),
      'POST /api/disk/cleanup': () => jsonResponse({ mount: '/' }, 201),
      'GET /api/artifacts?projectId=p&scope=project&limit=5': () => jsonResponse({ artifacts: [] }),
      'DELETE /api/artifacts?id=project%3Ap%3Adash': () => jsonResponse({ deleted: 'project:p:dash' }),
    });
    const c = client();
    await c.getDashboard(6);
    await c.pauseTask('s1');
    await c.resumeTask('s1', 'carry on with the tests');
    await expect(c.getTaskStatusReport('s1')).resolves.toEqual({ text: 'fine' });
    await c.saveDiskSettings({ thresholdPercent: 7, connectionId: null });
    await c.startDiskCleanup();
    await c.listArtifacts({ projectId: 'p', scope: 'project', limit: 5 });
    await c.deleteArtifact('project:p:dash');
    expect(sent.find((s) => s.url.endsWith('/resume'))?.body).toEqual({ note: 'carry on with the tests' });
    expect(sent.find((s) => s.url === '/api/disk/config')?.body).toEqual({ thresholdPercent: 7, connectionId: null });
    expect(sent.find((s) => s.url === '/api/disk/cleanup')?.body).toEqual({});
  });

  it('reads an MCP test that could not connect as a result', async () => {
    serve({ 'POST /api/mcp-servers/test': () => jsonResponse({ ok: false, error: 'spawn nope ENOENT' }, 502) });
    await expect(client().testMcpServer({ name: 'x', command: 'nope' })).resolves.toEqual({ ok: false, error: 'spawn nope ENOENT' });
  });

  it('checks health without logging in', async () => {
    const urls: string[] = [];
    vi.stubGlobal('fetch', vi.fn(async (input: string | URL | Request) => {
      urls.push(String(input));
      return jsonResponse({ status: 'ok', bootId: 'b1' });
    }));
    await expect(client().getHealth()).resolves.toMatchObject({ bootId: 'b1' });
    expect(urls).toEqual(['http://agent.test/api/health']);
  });
});
