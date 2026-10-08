/**
 * MCP servers over HTTP, against real servers: the SDK's own Streamable HTTP
 * and HTTP+SSE server transports on an ephemeral port, so the client side is
 * exercised on the wire rather than through mocks of its transports.
 */
import { randomUUID } from 'node:crypto';
import http, { type IncomingMessage, type ServerResponse } from 'node:http';
import type { AddressInfo } from 'node:net';

import { SseError } from '@modelcontextprotocol/sdk/client/sse.js';
import { StreamableHTTPError } from '@modelcontextprotocol/sdk/client/streamableHttp.js';
import { McpServer } from '@modelcontextprotocol/sdk/server/mcp.js';
import { SSEServerTransport } from '@modelcontextprotocol/sdk/server/sse.js';
import { StreamableHTTPServerTransport } from '@modelcontextprotocol/sdk/server/streamableHttp.js';
import { ErrorCode, isInitializeRequest, McpError } from '@modelcontextprotocol/sdk/types.js';
import { afterEach, describe, expect, test } from 'vitest';
import { z } from 'zod';

import { MCPClientWrapper } from '../../src/classes/MCPClientWrapper';
import {
  describeRemoteError,
  expandPlaceholders,
  isSessionGone,
  redactUrl,
  transportKindOf,
} from '../../src/lib/mcp-transport';
import { runWithToolAbortSignal } from '../../src/lib/tool-abort';
import { McpService } from '../../src/services/McpService';

interface FakeServer {
  url: string;
  /** Requests seen, as `METHOD path`. */
  seen: string[];
  authHeaders: Array<string | undefined>;
  echoCalls: number;
  /** Calls of `wait`, which runs until the client cancels it, and how many saw that cancel. */
  waitCalls: number;
  waitsCancelled: number;
  /** Sessions opened (initialize requests accepted). */
  initializes: number;
  /** Forget every session (either protocol), as a restarted server would. */
  forgetSessions(): void;
  /** Answer every new session with 503, as a server still coming back up would. */
  down: boolean;
  /** Hold each initialize this long before answering it. */
  initDelayMs: number;
  /** Initialize requests received, answered or not. */
  initStarted: number;
  /** Tool names whose calls the server answers with this JSON-RPC error instead of running. */
  rpcErrors: Map<string, { code: number; message: string }>;
  close(): Promise<void>;
}

function buildMcp(server: FakeServer): McpServer {
  const mcp = new McpServer({ name: 'fake', version: '1.0.0' });
  mcp.registerTool(
    'echo',
    { description: 'Echo the text back', inputSchema: { text: z.string() } },
    async ({ text }) => {
      server.echoCalls += 1;
      return { content: [{ type: 'text', text: `echo:${text}` }] };
    },
  );
  mcp.registerTool(
    'wait',
    { description: 'Run until cancelled', inputSchema: { note: z.string().optional() } },
    async (_args, extra) => {
      server.waitCalls += 1;
      await new Promise<void>((resolve) => {
        if (extra.signal.aborted) return resolve();
        extra.signal.addEventListener('abort', () => resolve(), { once: true });
      });
      server.waitsCancelled += 1;
      return { content: [{ type: 'text', text: 'cancelled' }] };
    },
  );
  return mcp;
}

async function readBody(req: IncomingMessage): Promise<unknown> {
  const chunks: Buffer[] = [];
  for await (const chunk of req) chunks.push(chunk as Buffer);
  const text = Buffer.concat(chunks).toString('utf8');
  return text ? JSON.parse(text) : undefined;
}

/**
 * `streamable` serves Streamable HTTP at /mcp; `sse` serves the older
 * protocol with its event stream at /mcp too (GET) and messages at
 * /messages, answering a POST to /mcp with 405 — the shape that triggers
 * the client's fallback.
 */
async function startServer(mode: 'streamable' | 'sse', requiredToken?: string): Promise<FakeServer> {
  const sessions = new Map<string, StreamableHTTPServerTransport>();
  const sseSessions = new Map<string, SSEServerTransport>();
  const state: FakeServer = {
    url: '',
    seen: [],
    authHeaders: [],
    echoCalls: 0,
    waitCalls: 0,
    waitsCancelled: 0,
    initializes: 0,
    forgetSessions: () => {
      sessions.clear();
      sseSessions.clear();
    },
    down: false,
    initDelayMs: 0,
    initStarted: 0,
    rpcErrors: new Map(),
    close: async () => undefined,
  };

  const handler = async (req: IncomingMessage, res: ServerResponse) => {
    const path = (req.url ?? '').split('?')[0];
    state.seen.push(`${req.method} ${path}`);
    state.authHeaders.push(req.headers.authorization);
    if (requiredToken && req.headers.authorization !== `Bearer ${requiredToken}`) {
      res.writeHead(401).end('Unauthorized');
      return;
    }

    if (mode === 'streamable' && path === '/mcp') {
      const sid = req.headers['mcp-session-id'] as string | undefined;
      const body = req.method === 'POST' ? await readBody(req) : undefined;
      const call = body as { method?: string; id?: unknown; params?: { name?: string } } | undefined;
      const rpcError = call?.method === 'tools/call' ? state.rpcErrors.get(call.params?.name ?? '') : undefined;
      if (sid && rpcError && sessions.has(sid)) {
        res.writeHead(200, { 'content-type': 'application/json' });
        res.end(JSON.stringify({ jsonrpc: '2.0', id: call!.id, error: rpcError }));
        return;
      }
      if (sid) {
        const transport = sessions.get(sid);
        if (!transport) {
          res.writeHead(404, { 'content-type': 'application/json' });
          res.end(JSON.stringify({ jsonrpc: '2.0', error: { code: -32001, message: 'Session not found' }, id: null }));
          return;
        }
        await transport.handleRequest(req, res, body);
        return;
      }
      if (req.method === 'POST' && isInitializeRequest(body)) {
        state.initStarted += 1;
        if (state.initDelayMs) await new Promise((r) => setTimeout(r, state.initDelayMs));
        if (state.down) {
          res.writeHead(503).end('Service Unavailable');
          return;
        }
        state.initializes += 1;
        const transport: StreamableHTTPServerTransport = new StreamableHTTPServerTransport({
          sessionIdGenerator: () => randomUUID(),
          onsessioninitialized: (id) => {
            sessions.set(id, transport);
          },
        });
        await buildMcp(state).connect(transport);
        await transport.handleRequest(req, res, body);
        return;
      }
      res.writeHead(400).end('Bad Request');
      return;
    }

    if (mode === 'sse') {
      if (path === '/mcp' && req.method === 'GET') {
        const transport = new SSEServerTransport('/messages', res);
        sseSessions.set(transport.sessionId, transport);
        await buildMcp(state).connect(transport);
        return;
      }
      if (path === '/mcp') {
        res.writeHead(405).end('Method Not Allowed');
        return;
      }
      if (path === '/messages' && req.method === 'POST') {
        const sid = new URL(req.url ?? '', 'http://x').searchParams.get('sessionId') ?? '';
        const transport = sseSessions.get(sid);
        if (!transport) {
          res.writeHead(404).end('no session');
          return;
        }
        await transport.handlePostMessage(req, res, await readBody(req));
        return;
      }
    }
    res.writeHead(404).end('not found');
  };

  const server = http.createServer((req, res) => {
    handler(req, res).catch((err) => {
      if (!res.headersSent) res.writeHead(500);
      res.end(String(err));
    });
  });
  await new Promise<void>((resolve) => server.listen(0, '127.0.0.1', resolve));
  const { port } = server.address() as AddressInfo;
  state.url = `http://127.0.0.1:${port}/mcp`;
  state.close = () =>
    new Promise<void>((resolve) => {
      server.closeAllConnections();
      server.close(() => resolve());
    });
  return state;
}

const open: Array<{ close(): Promise<void> }> = [];
afterEach(async () => {
  while (open.length) await open.pop()!.close();
  delete process.env.MCP_TEST_TOKEN;
});

async function serve(mode: 'streamable' | 'sse', token?: string) {
  const s = await startServer(mode, token);
  open.push(s);
  return s;
}

function wrapper(): MCPClientWrapper {
  const w = new MCPClientWrapper();
  open.push(w);
  return w;
}

/** A port nothing listens on: bound, then released. */
async function freePort(): Promise<number> {
  const probe = http.createServer();
  await new Promise<void>((resolve) => probe.listen(0, '127.0.0.1', resolve));
  const { port } = probe.address() as AddressInfo;
  await new Promise<void>((resolve) => probe.close(() => resolve()));
  return port;
}

async function until(condition: () => boolean): Promise<void> {
  const deadline = Date.now() + 5_000;
  while (!condition()) {
    if (Date.now() > deadline) throw new Error('condition never held');
    await new Promise((r) => setTimeout(r, 10));
  }
}

function text(result: unknown): string {
  return ((result as { content: Array<{ text: string }> }).content[0]).text;
}

describe('MCP servers over HTTP', () => {
  test('Streamable HTTP: connects, lists tools, calls one, sending the configured headers', async () => {
    const server = await serve('streamable', 's3cret');
    process.env.MCP_TEST_TOKEN = 's3cret';
    const w = wrapper();
    await w.initializeClientsFromConfig({
      servers: [{ name: 'remote', type: 'http', url: server.url, headers: { Authorization: 'Bearer ${MCP_TEST_TOKEN}' } }],
    });

    expect(w.getConnectionError('remote')).toBeUndefined();
    expect(w.getTransportKind('remote')).toBe('http');
    expect(w.getToolsForServer('remote')?.map((t) => t.name)).toEqual(['echo', 'wait']);
    expect(text(await w.executeTool('remote', 'echo', { text: 'hi' }))).toBe('echo:hi');
    // Every request carried the expanded token.
    // Including the optional GET stream the client opens for server messages.
    expect(server.authHeaders.every((h) => h === 'Bearer s3cret')).toBe(true);
  });

  test('SSE: connects over the older protocol and calls a tool', async () => {
    const server = await serve('sse');
    const w = wrapper();
    await w.initializeClientsFromConfig({ servers: [{ name: 'legacy', type: 'sse', url: server.url }] });

    expect(w.getConnectionError('legacy')).toBeUndefined();
    expect(w.getTransportKind('legacy')).toBe('sse');
    expect(text(await w.executeTool('legacy', 'echo', { text: 'yo' }))).toBe('echo:yo');
  });

  test('an http entry pointed at an SSE-only server falls back to SSE', async () => {
    const server = await serve('sse');
    const w = wrapper();
    await w.initializeClientsFromConfig({ servers: [{ name: 'mixed', type: 'http', url: server.url }] });

    expect(w.getTransportKind('mixed')).toBe('sse');
    expect(server.seen[0]).toBe('POST /mcp'); // the Streamable HTTP probe, refused with 405
    expect(text(await w.executeTool('mixed', 'echo', { text: 'ok' }))).toBe('echo:ok');
  });

  test('rejected credentials are reported as such, without an SSE fallback', async () => {
    const server = await serve('streamable', 'right');
    const w = wrapper();
    await w.initializeClientsFromConfig({
      servers: [{ name: 'locked', type: 'http', url: server.url, headers: { Authorization: 'Bearer wrong' } }],
    });

    expect(w.getToolsForServer('locked')).toBeUndefined();
    const error = w.getConnectionError('locked')!;
    expect(error).toContain('HTTP 401');
    expect(error).toContain('credentials');
    expect(server.seen.some((r) => r.startsWith('GET'))).toBe(false);
  });

  test('a header naming an unset variable fails before any request, naming the variable', async () => {
    const server = await serve('streamable');
    const w = wrapper();
    await w.initializeClientsFromConfig({
      servers: [{ name: 'nokey', type: 'http', url: server.url, headers: { Authorization: 'Bearer ${MCP_TEST_TOKEN}' } }],
    });
    expect(w.getConnectionError('nokey')).toContain('MCP_TEST_TOKEN is not set');
    expect(server.seen).toEqual([]);
  });

  test('an unreachable server is an error for that server alone', async () => {
    const good = await serve('streamable');
    const closed = await freePort();
    const w = wrapper();
    await w.initializeClientsFromConfig({
      servers: [
        { name: 'nowhere', type: 'http', url: `http://127.0.0.1:${closed}/mcp` },
        { name: 'odd', type: 'websocket' as never, url: good.url },
        { name: 'good', type: 'http', url: good.url },
      ],
    });
    // The network reason, not only Node's "fetch failed".
    expect(w.getConnectionError('nowhere')).toMatch(/MCP server 'nowhere'.*fetch failed: .*ECONNREFUSED/);
    expect(w.getConnectionError('odd')).toContain("unsupported MCP transport 'websocket'");
    expect(w.getToolsForServer('good')?.length).toBe(2);
  });

  test('an sse entry pointed at a Streamable-HTTP-only server says which type to use', async () => {
    const server = await serve('streamable');
    const w = wrapper();
    await w.initializeClientsFromConfig({ servers: [{ name: 'wrongway', type: 'sse', url: server.url }] });
    expect(w.getConnectionError('wrongway')).toContain('try "type": "http"');
  });

  test('a session the server dropped is reconnected, and the call runs exactly once', async () => {
    const server = await serve('streamable');
    const w = wrapper();
    await w.initializeClientsFromConfig({ servers: [{ name: 'flaky', type: 'http', url: server.url }] });
    expect(text(await w.executeTool('flaky', 'echo', { text: 'one' }))).toBe('echo:one');

    server.forgetSessions(); // the server restarted
    expect(text(await w.executeTool('flaky', 'echo', { text: 'two' }))).toBe('echo:two');
    expect(server.echoCalls).toBe(2);
    expect(server.seen.filter((r) => r === 'POST /mcp').length).toBeGreaterThan(4); // re-initialized
  });

  test('calls that find the session gone at the same time share one reconnect', async () => {
    const server = await serve('streamable');
    const w = wrapper();
    await w.initializeClientsFromConfig({ servers: [{ name: 'busy', type: 'http', url: server.url }] });
    expect(server.initializes).toBe(1);

    server.forgetSessions();
    const results = await Promise.all(
      ['a', 'b', 'c'].map((t) => w.executeTool('busy', 'echo', { text: t })),
    );
    expect(results.map(text)).toEqual(['echo:a', 'echo:b', 'echo:c']);
    expect(server.echoCalls).toBe(3);
    expect(server.initializes).toBe(2);
  });

  test('a failed reconnect leaves the server re-armed: once it is back, the next call reconnects', async () => {
    const server = await serve('streamable');
    const w = wrapper();
    await w.initializeClientsFromConfig({ servers: [{ name: 'restarting', type: 'http', url: server.url }] });

    server.forgetSessions();
    server.down = true; // still coming back up
    await expect(w.executeTool('restarting', 'echo', { text: 'lost' })).rejects.toThrow(
      /session was gone and reconnecting failed: .*HTTP 503/,
    );

    server.down = false;
    expect(text(await w.executeTool('restarting', 'echo', { text: 'back' }))).toBe('echo:back');
    expect(server.echoCalls).toBe(1);
    expect(w.getConnectionError('restarting')).toBeUndefined();
  });

  test('an SSE session the server dropped is reconnected too', async () => {
    const server = await serve('sse');
    const w = wrapper();
    await w.initializeClientsFromConfig({ servers: [{ name: 'oldstyle', type: 'sse', url: server.url }] });
    expect(text(await w.executeTool('oldstyle', 'echo', { text: 'one' }))).toBe('echo:one');

    server.forgetSessions(); // the next POST to /messages answers 404
    expect(text(await w.executeTool('oldstyle', 'echo', { text: 'two' }))).toBe('echo:two');
    expect(server.echoCalls).toBe(2);
    expect(server.seen.filter((r) => r === 'GET /mcp').length).toBe(2);
  });

  test("a server's own error that reads like a dropped session is not retried", async () => {
    const server = await serve('streamable');
    const w = wrapper();
    await w.initializeClientsFromConfig({ servers: [{ name: 'db', type: 'http', url: server.url }] });

    server.rpcErrors.set('echo', { code: 404, message: 'Not connected to the database' });
    const posts = () => server.seen.filter((r) => r === 'POST /mcp').length;
    const before = posts();
    await expect(w.executeTool('db', 'echo', { text: 'x' })).rejects.toThrow('Not connected to the database');
    expect(posts() - before).toBe(1); // the call went out once
    expect(server.initializes).toBe(1); // and no reconnect was attempted
  });

  test('a reconnect still connecting when the wrapper closes is closed, not installed', async () => {
    const server = await serve('streamable');
    const w = new MCPClientWrapper();
    await w.initializeClientsFromConfig({ servers: [{ name: 'late', type: 'http', url: server.url }] });

    server.forgetSessions();
    server.initDelayMs = 200;
    // Settled into a value up front: it rejects while close() is still running.
    const outcome = w.executeTool('late', 'echo', { text: 'x' }).then(
      () => 'resolved',
      (err: Error) => err.message,
    );
    while (server.initStarted < 2) await new Promise((r) => setTimeout(r, 5));
    await w.close();

    expect(await outcome).toContain('the MCP client was closed');
    expect(w.getClients().size).toBe(0);
    expect(server.echoCalls).toBe(0);
    // The session the late reconnect opened was ended, not leaked.
    expect(server.seen.filter((r) => r === 'DELETE /mcp').length).toBe(2);
  });

  test('when the SSE fallback fails too, the error does not suggest trying http', async () => {
    const seen: string[] = [];
    const bare = http.createServer((req, res) => {
      seen.push(`${req.method}`);
      res.writeHead(req.method === 'POST' ? 405 : 404).end();
    });
    await new Promise<void>((resolve) => bare.listen(0, '127.0.0.1', resolve));
    open.push({ close: () => new Promise<void>((resolve) => bare.close(() => resolve())) });
    const { port } = bare.address() as AddressInfo;

    const w = wrapper();
    await w.initializeClientsFromConfig({
      servers: [{ name: 'gone', type: 'http', url: `http://127.0.0.1:${port}/mcp` }],
    });
    const error = w.getConnectionError('gone')!;
    expect(error).toContain('the SSE fallback failed');
    expect(error).toContain('(HTTP 404)');
    expect(error).not.toContain('try "type"');
  });

  test('an interrupted call is cancelled on the server and reported as interrupted', async () => {
    const server = await serve('streamable');
    const w = wrapper();
    await w.initializeClientsFromConfig({ servers: [{ name: 'slow', type: 'http', url: server.url }] });
    const wait = w.getToolsForServer('slow')!.find((t) => t.name === 'wait')!;

    // As BaseLLMExecutor.executeTool runs it: under the call's abort signal.
    const controller = new AbortController();
    const call = runWithToolAbortSignal(controller.signal, () => wait.executor({}));
    await until(() => server.waitCalls === 1);
    controller.abort(new Error('Stopped by the test'));

    await expect(call).rejects.toThrow('MCP tool "wait" on server "slow" was interrupted: Stopped by the test');
    await until(() => server.waitsCancelled === 1);
    // An interrupt is not a dropped session: nothing reconnects or re-sends.
    expect(server.initializes).toBe(1);
    expect(server.waitCalls).toBe(1);
  });

  test('closing ends the Streamable HTTP session on the server', async () => {
    const server = await serve('streamable');
    const w = new MCPClientWrapper();
    await w.initializeClientsFromConfig({ servers: [{ name: 'polite', type: 'http', url: server.url }] });
    await w.close();
    expect(server.seen).toContain('DELETE /mcp');
    expect(w.getTransportKind('polite')).toBeUndefined();
  });
});

describe('transport names and placeholders', () => {
  test('maps every accepted spelling to its transport', () => {
    expect(transportKindOf(undefined)).toBe('stdio');
    expect(transportKindOf('stdio')).toBe('stdio');
    expect(transportKindOf('http')).toBe('http');
    expect(transportKindOf('streamable-http')).toBe('http');
    expect(transportKindOf('sse')).toBe('sse');
    expect(transportKindOf('websocket')).toBeNull();
  });

  test('a name inherited from Object.prototype is not a transport', () => {
    for (const name of ['constructor', 'toString', '__proto__', 'hasOwnProperty']) {
      expect(transportKindOf(name)).toBeNull();
    }
    expect(McpService.validateServerConfig({ name: 'a', type: 'constructor', url: 'http://x/sse' }).errors[0]).toContain(
      "Unknown transport 'constructor'",
    );
  });

  test('expands ${VAR} and ${VAR:-default}, and refuses an unset variable without one', () => {
    const env = { A: 'x', EMPTY: '' };
    expect(expandPlaceholders('Bearer ${A}', env)).toBe('Bearer x');
    expect(expandPlaceholders('${B:-fallback}/${A}', env)).toBe('fallback/x');
    expect(expandPlaceholders('${EMPTY:-d}', env)).toBe('d');
    expect(expandPlaceholders('no placeholders', env)).toBe('no placeholders');
    expect(() => expandPlaceholders('${B}', env)).toThrow('B is not set');
  });

  test('a variable named after an Object.prototype member is unset, not a function', () => {
    expect(() => expandPlaceholders('Bearer ${constructor}', {})).toThrow('constructor is not set');
    expect(() => expandPlaceholders('${toString}', process.env)).toThrow('toString is not set');
  });

  test('a default holding another placeholder is refused rather than half-expanded', () => {
    expect(() => expandPlaceholders('${A:-${B}}', { A: 'x' })).toThrow('cannot contain');
  });
});

describe('session-gone classification', () => {
  test("only the transport's own errors mean the call never ran", () => {
    expect(isSessionGone(new StreamableHTTPError(404, 'Error POSTing to endpoint: Session not found'))).toBe(true);
    expect(isSessionGone(new Error('Not connected'))).toBe(true);
    expect(isSessionGone(new Error('Error POSTing to endpoint (HTTP 404): no session'))).toBe(true);

    // The server answered: the call may have run.
    expect(isSessionGone(new McpError(404, 'Not found'))).toBe(false);
    expect(isSessionGone(new McpError(-32603, 'Not connected to the database'))).toBe(false);
    // Pending when the transport closed: it may have run.
    expect(isSessionGone(new McpError(ErrorCode.ConnectionClosed, 'Connection closed'))).toBe(false);
    expect(isSessionGone(new StreamableHTTPError(500, 'boom'))).toBe(false);
    expect(isSessionGone(new Error('Error POSTing to endpoint (HTTP 500): boom'))).toBe(false);
  });
});

describe('connection error text', () => {
  const spec = { name: 's', kind: 'http' as const, url: 'https://user:pw@mcp.example.com/mcp?key=sk-live&v=2' };

  test('a JSON-RPC code is not printed as an HTTP status', () => {
    const message = describeRemoteError(spec, new McpError(ErrorCode.RequestTimeout, 'Request timed out')).message;
    expect(message).not.toContain('(HTTP');
    expect(describeRemoteError(spec, new StreamableHTTPError(502, 'bad gateway')).message).toContain('(HTTP 502)');
    expect(describeRemoteError({ ...spec, kind: 'sse' }, new SseError(401, 'nope', {} as never)).message).toContain(
      'check the credentials',
    );
  });

  test('the SSE message endpoint\'s 401 still gets the credentials hint', () => {
    const message = describeRemoteError(
      { ...spec, kind: 'sse' },
      new Error('Error POSTing to endpoint (HTTP 401): Unauthorized'),
    ).message;
    expect(message).toContain('(HTTP 401)');
    expect(message).toContain('check the credentials');
  });

  test('a credential in the url never reaches the message', () => {
    const message = describeRemoteError(spec, new StreamableHTTPError(500, 'x')).message;
    expect(message).not.toContain('pw');
    expect(message).not.toContain('sk-live');
    expect(message).toContain('https://***@mcp.example.com/mcp?key=***&v=***');
    expect(redactUrl('https://host/sse?token=${MCP_TOKEN}')).toBe('https://host/sse?token=***');
    expect(redactUrl('http://10.0.0.5:8000/mcp')).toBe('http://10.0.0.5:8000/mcp');
  });
});

describe('McpService.validateServerConfig', () => {
  const errors = (c: unknown) => McpService.validateServerConfig(c).errors;

  test('stdio still needs a command', () => {
    expect(errors({ name: 'a' })).toEqual(['Command is required and must be a non-empty string']);
    expect(errors({ name: 'a', command: 'node' })).toEqual([]);
  });

  test('a remote server needs an http(s) url instead', () => {
    expect(errors({ name: 'a', type: 'http', url: 'https://mcp.example.com/mcp' })).toEqual([]);
    expect(errors({ name: 'a', type: 'sse', url: 'http://10.0.0.5:8000/sse' })).toEqual([]);
    expect(errors({ name: 'a', type: 'http' })).toEqual(['A URL is required for an http server']);
    expect(errors({ name: 'a', type: 'http', url: 'not a url' })[0]).toContain('not valid');
    expect(errors({ name: 'a', type: 'http', url: 'ftp://x/y' })[0]).toContain('http or https');
    // A placeholder URL is checked when expanded, at connect time.
    expect(errors({ name: 'a', type: 'http', url: '${MCP_URL}' })).toEqual([]);
  });

  test('headers must be strings', () => {
    expect(errors({ name: 'a', type: 'http', url: 'https://x/mcp', headers: { A: 1 } })).toEqual([
      'All header values must be strings',
    ]);
    expect(errors({ name: 'a', type: 'http', url: 'https://x/mcp', headers: ['x'] })).toEqual([
      'Headers must be an object if provided',
    ]);
  });

  test('an unknown transport is named', () => {
    expect(errors({ name: 'a', type: 'websocket', url: 'ws://x' })[0]).toContain("Unknown transport 'websocket'");
  });
});
