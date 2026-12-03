import { describe, expect, it, vi } from 'vitest';

import {
  ApiError,
  SseFrameDecoder,
  SyndatisClient,
  connectionSwitchBody,
  decodeResponse,
  isStoredKeyPlaceholder,
  isStoredValuePlaceholder,
  parseSseFrame,
  query,
  SAVED_VALUE_TEXT,
  showSavedValues,
  withSavedValues,
} from '../../src/index.js';

interface Sent {
  path: string;
  method: string;
  body?: unknown;
  keepalive?: boolean;
}

/** A transport that records each request and answers `answer(path)` as JSON. */
function recording(answer: (path: string) => unknown = () => ({})): { client: SyndatisClient; sent: Sent[] } {
  const sent: Sent[] = [];
  const client = new SyndatisClient(async (path, init = {}) => {
    sent.push({
      path,
      method: init.method ?? 'GET',
      ...(init.body ? { body: JSON.parse(String(init.body)) } : {}),
      ...(init.keepalive ? { keepalive: true } : {}),
    });
    return new Response(JSON.stringify(answer(path)), { status: 200 });
  });
  return { client, sent };
}

describe('response decoding', () => {
  it('preserves structured server errors', async () => {
    const response = new Response(JSON.stringify({ error: 'invalid workflow', detail: 7 }), {
      status: 422,
      headers: { 'content-type': 'application/json' },
    });
    await expect(decodeResponse(response)).rejects.toMatchObject({
      name: 'ApiError',
      message: 'invalid workflow',
      status: 422,
      body: { error: 'invalid workflow', detail: 7 },
    });
    expect(ApiError).toBeDefined();
  });

  it("reads a refusal's message when it names no error", async () => {
    const refused = new Response(JSON.stringify({ ok: false, message: 'A turn is running; compact after it ends.' }), { status: 409 });
    await expect(decodeResponse(refused)).rejects.toMatchObject({ status: 409, message: 'A turn is running; compact after it ends.' });
    const client = new SyndatisClient(async () => new Response(JSON.stringify({ ok: false, message: 'Nothing to summarise.' }), { status: 409 }));
    await expect(client.compactSession('s1')).resolves.toEqual({ ok: false, message: 'Nothing to summarise.' });
  });

  it('returns undefined for a 204 response without consuming a body', async () => {
    await expect(decodeResponse(new Response(null, { status: 204 }))).resolves.toBeUndefined();
  });
});

describe('SSE framing', () => {
  it('parses comments, replay ids, and multiline data', () => {
    expect(parseSseFrame(': keepalive\r\nid: 19\r\ndata: first\r\ndata: second')).toEqual({
      id: '19',
      data: 'first\nsecond',
    });
  });

  it('retains chunk-split CRLF frames until complete', () => {
    const decoder = new SseFrameDecoder();
    expect(decoder.push('id: 1\r\nda')).toEqual([]);
    expect(decoder.push('ta: {"ok":true}\r\n\r\nid: 2\n')).toEqual([
      { id: '1', data: '{"ok":true}' },
    ]);
    expect(decoder.push('data: done\n\n')).toEqual([{ id: '2', data: 'done' }]);
  });
});

describe('SyndatisClient', () => {
  it('owns endpoint construction while delegating environment-specific transport', async () => {
    const transport = vi.fn(async (path: string, init?: RequestInit) => {
      expect(path).toBe('/api/agent-sessions/a%2Fb/messages');
      expect(init).toMatchObject({ method: 'POST' });
      return new Response(null, { status: 204 });
    });
    const client = new SyndatisClient(transport);

    await client.sendMessage('a/b', 'hello');
    expect(transport).toHaveBeenCalledOnce();
  });

  it('sends a message the way the server reads it: options under `options`, delivery beside them', async () => {
    const { client, sent } = recording();
    await client.sendMessage('s1', 'hello', undefined, { mode: 'careful' });
    await client.sendMessage('s1', 'into the turn', [{ data: 'aGk=', mimeType: 'image/png' }], undefined, 'steer');
    await client.sendMessage('s1', 'plain', []);
    expect(sent.map((s) => s.body)).toEqual([
      { content: 'hello', options: { mode: 'careful' } },
      { content: 'into the turn', attachments: [{ data: 'aGk=', mimeType: 'image/png' }], delivery: 'steer' },
      { content: 'plain' },
    ]);
  });

  it('answers a question with the option and its parameters', async () => {
    const { client, sent } = recording();
    await client.provideInput('s1', 'approve', { note: 'go' });
    expect(sent).toEqual([{ path: '/api/agent-sessions/s1/input', method: 'POST', body: { option: 'approve', params: { note: 'go' } } }]);
  });

  it('answers a several-choice question with every option chosen', async () => {
    const { client, sent } = recording();
    await client.provideInput('s1', ['o0', 'o2']);
    expect(sent).toEqual([{ path: '/api/agent-sessions/s1/input', method: 'POST', body: { options: ['o0', 'o2'] } }]);
  });

  it('sends an explicit null to clear a stored field', async () => {
    const { client, sent } = recording((path) => (path.startsWith('/api/connections') ? { connection: {} } : path.startsWith('/api/personas') ? { persona: {} } : { server: {} }));
    await client.updateConnection('c 1', { baseUrl: null, model: 'm' });
    await client.updatePersona('p1', { description: null });
    await client.updateMcpServer('fs', { command: null, url: 'http://mcp.test' });
    expect(sent).toEqual([
      { path: '/api/connections/c%201', method: 'PUT', body: { baseUrl: null, model: 'm' } },
      { path: '/api/personas/p1', method: 'PUT', body: { description: null } },
      { path: '/api/mcp-servers/fs', method: 'PUT', body: { command: null, url: 'http://mcp.test' } },
    ]);
  });

  it('ends a workflow editor session with a request that can outlive the page', async () => {
    const { client, sent } = recording();
    await client.deleteWorkflowEditor('e1', { keepalive: true });
    await client.deleteWorkflowEditor('e2');
    expect(sent).toEqual([
      { path: '/api/workflow-editor/e1', method: 'DELETE', keepalive: true },
      { path: '/api/workflow-editor/e2', method: 'DELETE' },
    ]);
  });

  it('names a saved connection for model discovery instead of its key', async () => {
    const { client, sent } = recording(() => ({ models: [] }));
    await client.fetchModels('mistral', { connectionId: 'my conn' });
    expect(sent[0].path).toBe('/api/models/mistral?connectionId=my+conn');
  });

  it('reads a missing deliverable link as null and a raw file failure as the server reason', async () => {
    const client = new SyndatisClient(async (path) => (path.startsWith('/api/deliverables/link')
      ? new Response(JSON.stringify({ error: 'not a deliverable' }), { status: 404 })
      : new Response('outside the working directory', { status: 403 })));
    await expect(client.getDeliverableLink('s1', 'a.md')).resolves.toBeNull();
    await expect(client.openProjectFile('/etc/passwd', 's1')).rejects.toMatchObject({ status: 403, message: 'outside the working directory' });
  });

  it('files the routes the clients share under one set of paths', async () => {
    const { client, sent } = recording(() => ({ project: { id: 'p' }, task: { id: 't' }, tasks: [], pending: [], queues: [] }));
    await client.createProject('P', undefined, '/w/p');
    await client.deleteProject('p', { force: true });
    await client.deleteTask('p:t');
    await client.getRunEvents('s1', 'run 1', 10, 20);
    await client.getEarlierEvents('s1', 100, 3);
    await client.getWorkspaceOverview({ projectId: 'p' });
    await client.listArtifacts({ taskId: 'p:t', limit: 200 });
    expect(sent.map((s) => `${s.method} ${s.path}`)).toEqual([
      'POST /api/projects',
      'DELETE /api/projects/p?force=1',
      'DELETE /api/tasks/p%3At',
      'GET /api/agent-sessions/s1/runs/run%201/events?from=10&to=20',
      'GET /api/agent-sessions/s1/earlier?before=100&turns=3',
      'GET /api/agent-sessions/overview?projectId=p',
      'GET /api/artifacts?taskId=p%3At&limit=200',
    ]);
    expect(sent[0].body).toEqual({ name: 'P', defaultDirectory: '/w/p' });
  });
});

describe('request helpers', () => {
  it('builds a query from the values that are set, repeating a list', () => {
    expect(query({ a: 'x', b: undefined, c: '', d: 2, list: ['s:1', 't:2'] })).toBe('?a=x&d=2&list=s%3A1&list=t%3A2');
    expect(query({ a: undefined })).toBe('');
  });

  it('sends a connection switch key only when it changes something', () => {
    expect(connectionSwitchBody('c2', { model: 'm', note: 'why' })).toEqual({ connectionId: 'c2', model: 'm', note: 'why' });
    expect(connectionSwitchBody(undefined, { model: null, effort: 'high' })).toEqual({ model: null, effort: 'high' });
    expect(connectionSwitchBody(undefined, { model: '', effort: undefined, note: '' })).toEqual({});
  });

  it('tells the saved-key placeholder from a key', () => {
    expect(isStoredKeyPlaceholder('********stored-key:c1')).toBe(true);
    expect(isStoredKeyPlaceholder('sk-live')).toBe(false);
    expect(isStoredKeyPlaceholder(undefined)).toBe(false);
  });

  it('shows saved MCP values as unchanged and sends them back as their placeholders', () => {
    const token = '********stored-value:gh:env:TOKEN';
    expect(isStoredValuePlaceholder(token)).toBe(true);
    expect(isStoredValuePlaceholder('ghp_live')).toBe(false);
    const { shown, saved } = showSavedValues({ TOKEN: token, MODE: '${MODE}' });
    expect(shown).toEqual({ TOKEN: SAVED_VALUE_TEXT, MODE: '${MODE}' });
    expect(saved).toEqual({ TOKEN: token });
    expect(withSavedValues({ ...shown, EXTRA: 'x' }, saved)).toEqual({ values: { TOKEN: token, MODE: '${MODE}', EXTRA: 'x' }, problems: [] });
    expect(withSavedValues({ TOKEN: 'ghp_new' }, saved).values).toEqual({ TOKEN: 'ghp_new' });
    // Text typed onto the saved value is neither value: kept as typed for the form, and refused.
    const appended = withSavedValues({ TOKEN: `${SAVED_VALUE_TEXT}abc`, OTHER: SAVED_VALUE_TEXT }, saved);
    expect(appended.values).toEqual({ TOKEN: `${SAVED_VALUE_TEXT}abc`, OTHER: SAVED_VALUE_TEXT });
    expect(appended.problems).toHaveLength(2);
  });

  it('passes provider credentials separately from connection data', async () => {
    const transport = vi.fn(async () => new Response(JSON.stringify({ models: [{ id: 'm1' }] })));
    const client = new SyndatisClient(transport);

    await expect(client.fetchModels('openai-compatible', {
      baseUrl: 'http://model.test/v1',
      providerApiKey: 'provider-secret',
    })).resolves.toEqual([{ id: 'm1' }]);
    expect(transport).toHaveBeenCalledWith(
      '/api/models/openai-compatible?baseUrl=http%3A%2F%2Fmodel.test%2Fv1',
      { method: 'GET' },
      { providerApiKey: 'provider-secret' },
    );
  });
});
