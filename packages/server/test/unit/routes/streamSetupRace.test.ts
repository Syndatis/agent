import http from 'node:http';
import type { AddressInfo } from 'node:net';

import express, { type RequestHandler } from 'express';

import { SSEStreamInstrumentation } from '../../../src/instrumentation/SSEStreamInstrumentation.js';
import { createSessionsRouter } from '../../../src/routes/sessionsRoutes.js';
import { createTodosRouter } from '../../../src/routes/todosRoutes.js';
import type { TodoService } from '../../../src/services/TodoService.js';

/**
 * A stream route awaits store reads before it attaches the client. A client
 * that leaves during those reads must not be attached afterwards: its
 * `close` has already fired, so nothing would ever remove it, and a session
 * with a client attached is never unloaded.
 */

function deferred() {
  let resolve!: () => void;
  const promise = new Promise<void>((r) => { resolve = r; });
  return { promise, resolve };
}

const stubSession: RequestHandler = (req, _res, next) => {
  (req as any).session = { apiKey: 'k' };
  next();
};

async function listen(app: express.Application): Promise<{ server: http.Server; port: number }> {
  const server = http.createServer(app);
  await new Promise<void>((resolve) => server.listen(0, '127.0.0.1', resolve));
  return { server, port: (server.address() as AddressInfo).port };
}

/** Opens a GET and drops the connection once `reached` resolves. */
async function openAndLeave(port: number, path: string, reached: Promise<void>): Promise<void> {
  const req = http.get({ host: '127.0.0.1', port, path });
  req.on('error', () => { /* we drop it ourselves */ });
  await reached;
  req.destroy();
  // Let the server see the close.
  await new Promise((r) => setTimeout(r, 50));
}

describe('stream routes: a client that leaves during setup', () => {
  test('/api/agent-sessions/:id/stream does not register it', async () => {
    const sse = new SSEStreamInstrumentation();
    const outlineRead = deferred();
    const outlineStarted = deferred();
    const session = {
      id: 's1',
      status: 'idle',
      sseInstrumentation: sse,
      replayState: () => ({}),
      refreshOnOpen: () => {},
    };
    const manager = {
      getOrResumeSession: async () => session,
      replayOutline: async () => { outlineStarted.resolve(); await outlineRead.promise; return undefined; },
      replayWindowStart: async () => undefined,
      getPendingHumanInputEvent: () => null,
    };
    const app = express();
    app.use(stubSession);
    app.use('/api/agent-sessions', createSessionsRouter(manager as any));
    const { server, port } = await listen(app);
    try {
      await openAndLeave(port, '/api/agent-sessions/s1/stream?outline=1', outlineStarted.promise);
      outlineRead.resolve();
      await new Promise((r) => setTimeout(r, 50));
      expect(sse.clientCount('s1')).toBe(0);
    } finally {
      server.close();
    }
  });

  test('/api/todos/stream does not subscribe it', async () => {
    const revisionRead = deferred();
    const revisionStarted = deferred();
    const subscribe = vi.fn(() => () => {});
    const todos = {
      revision: async () => { revisionStarted.resolve(); await revisionRead.promise; return 3; },
      subscribe,
    } as unknown as TodoService;
    const app = express();
    app.use(stubSession);
    app.use('/api/todos', createTodosRouter(todos));
    const { server, port } = await listen(app);
    try {
      await openAndLeave(port, '/api/todos/stream?list=session:s1', revisionStarted.promise);
      revisionRead.resolve();
      await new Promise((r) => setTimeout(r, 50));
      expect(subscribe).not.toHaveBeenCalled();
    } finally {
      server.close();
    }
  });

  test('/api/todos/stream unsubscribes when a connected client leaves', async () => {
    const unsubscribe = vi.fn();
    const subscribed = deferred();
    const todos = {
      revision: async () => 1,
      subscribe: vi.fn(() => { subscribed.resolve(); return unsubscribe; }),
    } as unknown as TodoService;
    const app = express();
    app.use(stubSession);
    app.use('/api/todos', createTodosRouter(todos));
    const { server, port } = await listen(app);
    try {
      await openAndLeave(port, '/api/todos/stream?list=session:s1', subscribed.promise);
      expect(unsubscribe).toHaveBeenCalledTimes(1);
    } finally {
      server.close();
    }
  });
});
