import { spawn, type ChildProcessWithoutNullStreams } from 'node:child_process';
import { createInterface, type Interface } from 'node:readline';

import { reapChild, withParentDeathSignal } from '@syndatis-agent/core/lib/child-reaper';

/** The longest line a peer reads: Codex sends a thread's items whole. */
const MAX_LINE = 4_000_000;

/** What a peer does with what Codex sends besides answers to its own requests. */
export interface CodexRpcHandlers {
  onNotification?: (method: string, params: any) => void;
  /** A request of Codex's (an approval); without a handler it is answered as unsupported. */
  onRequest?: (method: string, params: any) => Promise<unknown>;
  /** The peer failed: every request still waiting has been rejected with `error`. */
  onFailure?: (error: Error) => void;
  /** A request left unanswered fails the whole peer, not only itself. */
  timeoutFailsPeer?: boolean;
}

/**
 * One JSON-RPC peer over a `codex app-server` child's stdio: requests both
 * ways, and notifications. Its owner spawns the child, reports the child's
 * own failures (a spawn error, an exit) through `fail`, and reaps it.
 */
export class CodexRpcPeer {
  private seq = 0;
  private readonly pending = new Map<number, { resolve: (value: any) => void; reject: (error: Error) => void; timer?: NodeJS.Timeout }>();
  private closedWith?: Error;
  private readonly lines: Interface;

  constructor(private readonly child: ChildProcessWithoutNullStreams, private readonly handlers: CodexRpcHandlers = {}) {
    this.lines = createInterface({ input: child.stdout, crlfDelay: Infinity });
    this.lines.on('line', (line) => this.receive(line));
    child.stdin.on('error', () => this.fail(new Error('Codex app-server input closed.')));
  }

  /** The `initialize` / `initialized` handshake every client opens with. */
  async initialize(timeoutMs: number): Promise<void> {
    await this.request('initialize', { clientInfo: { name: 'syndatis-agent', version: '1.0.0' }, capabilities: {} }, timeoutMs);
    this.notify('initialized', {});
  }

  request<T = any>(method: string, params: unknown, timeoutMs = 30_000): Promise<T> {
    if (this.closedWith) return Promise.reject(this.closedWith);
    return new Promise((resolve, reject) => {
      const id = ++this.seq;
      const timer = timeoutMs > 0 ? setTimeout(() => {
        const error = new Error(`Codex app-server timed out: no answer to ${method} within ${Math.round(timeoutMs / 1000)} s.`);
        if (this.handlers.timeoutFailsPeer) { this.fail(error); return; }
        this.pending.delete(id);
        reject(error);
      }, timeoutMs) : undefined;
      this.pending.set(id, { resolve, reject, timer });
      this.write({ id, method, params });
    });
  }

  notify(method: string, params: unknown): void {
    this.write({ method, params });
  }

  /** Reject everything waiting and refuse what follows; the first failure is the one reported. */
  fail(error: Error): void {
    if (this.closedWith) return;
    this.closedWith = error;
    for (const waiting of this.pending.values()) { if (waiting.timer) clearTimeout(waiting.timer); waiting.reject(error); }
    this.pending.clear();
    this.handlers.onFailure?.(error);
  }

  /** Stop reading the child's output. */
  dispose(): void {
    this.lines.close();
  }

  get closed(): boolean { return this.closedWith !== undefined; }

  private receive(line: string): void {
    if (!line.trim()) return;
    if (line.length > MAX_LINE) { this.fail(new Error('Codex sent a message over the 4 MB limit.')); return; }
    let message: any;
    try { message = JSON.parse(line); } catch { this.fail(new Error('Codex app-server sent invalid JSON.')); return; }
    if (message.id !== undefined && message.method === undefined) {
      const waiting = this.pending.get(message.id);
      if (!waiting) return;
      this.pending.delete(message.id);
      if (waiting.timer) clearTimeout(waiting.timer);
      // Codex's own reason, which says what went wrong (a thread another process is writing, say).
      if (message.error) waiting.reject(new Error(`Codex app-server: ${String(message.error.message ?? 'request failed')}`));
      else waiting.resolve(message.result);
    } else if (message.id !== undefined) {
      const answer = this.handlers.onRequest?.(message.method, message.params)
        ?? Promise.reject(new Error(`Not supported by this client: ${message.method}`));
      void answer.then(
        (result) => this.write({ id: message.id, result }),
        (error: unknown) => this.write({ id: message.id, error: { code: -32601, message: error instanceof Error ? error.message : String(error) } }),
      );
    } else if (typeof message.method === 'string') {
      try { this.handlers.onNotification?.(message.method, message.params ?? {}); } catch (error) { this.fail(error instanceof Error ? error : new Error(String(error))); }
    }
  }

  private write(message: unknown): void {
    if (this.closedWith) return;
    try { this.child.stdin.write(JSON.stringify(message) + '\n'); } catch { /* the exit handler reports it */ }
  }
}

/** One short-lived app-server process, with bounded requests and explicit ownership of its lifetime. */
export class CodexAppServer {
  private readonly child: ChildProcessWithoutNullStreams;
  private readonly peer: CodexRpcPeer;
  private closing?: Promise<void>;
  private readonly listeners = new Set<(method: string, params: any) => void>();
  private readonly ready: Promise<unknown>;
  private readonly lifetime: NodeJS.Timeout;

  constructor(binary = process.env.SYNDATIS_CODEX_BIN || 'codex', lifetimeMs = 30_000) {
    const command = withParentDeathSignal(binary, ['app-server']);
    this.child = spawn(command.command, command.args, { stdio: ['pipe', 'pipe', 'pipe'], windowsHide: true }) as ChildProcessWithoutNullStreams;
    this.child.stderr.resume();
    this.peer = new CodexRpcPeer(this.child, {
      onNotification: (method, params) => { for (const listener of this.listeners) listener(method, params); },
      onFailure: () => { void this.close(); },
      timeoutFailsPeer: true,
    });
    this.child.on('error', (error: NodeJS.ErrnoException) => this.peer.fail(new Error(error.code === 'ENOENT' ? 'Codex CLI is not on PATH.' : 'Codex app-server could not start.')));
    this.child.on('exit', (code) => this.peer.fail(new Error(code === 127 ? 'Codex CLI is not on PATH.' : 'Codex app-server exited.')));
    this.lifetime = setTimeout(() => this.peer.fail(new Error('Codex app-server timed out.')), lifetimeMs);
    this.ready = this.peer.initialize(10_000);
    void this.ready.catch(() => {});
  }

  onNotification(listener: (method: string, params: any) => void): () => void {
    this.listeners.add(listener);
    return () => this.listeners.delete(listener);
  }

  async request<T = any>(method: string, params: unknown = {}, options: { timeoutMs?: number } = {}): Promise<T> {
    await this.ready;
    return this.peer.request<T>(method, params, options.timeoutMs ?? 10_000);
  }

  close(): Promise<void> {
    if (this.closing) return this.closing;
    clearTimeout(this.lifetime);
    this.peer.fail(new Error('Codex app-server is closed.'));
    this.peer.dispose();
    this.child.stdin.end();
    this.closing = reapChild(this.child);
    return this.closing;
  }
}
