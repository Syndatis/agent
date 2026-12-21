/**
 * A client for an Agent Client Protocol agent: JSON-RPC 2.0 over a child's
 * stdio, one JSON object per line. `CodexRpcPeer` is Codex-shaped (its
 * handshake, no `jsonrpc` field, errors reduced to a message), so ACP gets its
 * own: error codes are kept, since `-32000` means "sign in first".
 */
import { spawn, type ChildProcessWithoutNullStreams } from 'node:child_process';
import { existsSync } from 'node:fs';
import { StringDecoder } from 'node:string_decoder';

import { reapChild, withParentDeathSignal } from '@syndatis-agent/core/lib/child-reaper';

/** The longest line a peer reads; a loaded session's replay can be large. */
export const ACP_MAX_LINE = 8_000_000;

/** A JSON-RPC error answer, with the agent's own code. */
export class AcpError extends Error {
  constructor(message: string, readonly code: number, readonly data?: unknown) {
    super(message);
    this.name = 'AcpError';
  }
}

export interface AcpPeerHandlers {
  /** What the agent is called in messages ("Antigravity"). */
  name?: string;
  onNotification?: (method: string, params: any) => void;
  /** A request of the agent's (a permission); without a handler it is answered as unsupported. */
  onRequest?: (method: string, params: any) => Promise<unknown>;
  /** The peer failed: every request still waiting has been rejected with `error`. */
  onFailure?: (error: Error) => void;
}

interface Waiting { resolve: (value: any) => void; reject: (error: Error) => void; timer?: NodeJS.Timeout }

export class AcpPeer {
  private seq = 0;
  private readonly pending = new Map<number, Waiting>();
  private closedWith?: Error;
  private readonly name: string;
  private buffer = '';
  private readonly decoder = new StringDecoder('utf8');

  constructor(private readonly child: ChildProcessWithoutNullStreams, private readonly handlers: AcpPeerHandlers = {}) {
    this.name = handlers.name ?? 'The agent';
    child.stdout.on('data', this.onData);
    child.stdout.on('end', this.onEnd);
    // A child that exits closes its input first, so a write can fail before the
    // exit says why (a missing binary is exit 127): give the exit time to report.
    child.stdin.on('error', () => setTimeout(() => this.fail(new Error(`${this.name} closed its input.`)), 500).unref());
  }

  /** `timeoutMs` 0 waits for ever (a prompt lasts as long as the turn). */
  request<T = any>(method: string, params: unknown, timeoutMs = 30_000): Promise<T> {
    if (this.closedWith) return Promise.reject(this.closedWith);
    return new Promise((resolve, reject) => {
      const id = ++this.seq;
      const timer = timeoutMs > 0 ? setTimeout(() => {
        this.pending.delete(id);
        reject(new Error(`${this.name} did not answer ${method} within ${Math.round(timeoutMs / 1000)} s.`));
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
    this.child.stdout.off('data', this.onData);
    this.child.stdout.off('end', this.onEnd);
    this.buffer = '';
  }

  get closed(): boolean { return this.closedWith !== undefined; }

  /**
   * Lines are split here, not by readline: the cap has to hold while a line is
   * still arriving, or a peer that never sends a newline grows memory without bound.
   */
  private readonly onData = (chunk: Buffer): void => {
    if (this.closedWith) return;
    this.buffer += this.decoder.write(chunk);
    let start = 0;
    for (let newline = this.buffer.indexOf('\n', start); newline >= 0 && !this.closedWith; newline = this.buffer.indexOf('\n', start)) {
      this.receive(this.buffer.slice(start, newline));
      start = newline + 1;
    }
    this.buffer = this.closedWith ? '' : this.buffer.slice(start);
    if (this.buffer.length > ACP_MAX_LINE) { this.buffer = ''; this.tooLong(); }
  };

  /** The last line of a stream that ends without a newline. */
  private readonly onEnd = (): void => {
    const rest = this.buffer + this.decoder.end();
    this.buffer = '';
    if (rest.trim() && !this.closedWith) this.receive(rest);
  };

  private tooLong(): void {
    this.fail(new Error(`${this.name} sent a message over the ${ACP_MAX_LINE / 1_000_000} MB limit.`));
  }

  private receive(line: string): void {
    if (!line.trim()) return;
    if (line.length > ACP_MAX_LINE) { this.tooLong(); return; }
    let message: any;
    try { message = JSON.parse(line); } catch { this.fail(new Error(`${this.name} sent invalid JSON.`)); return; }
    if (message === null || typeof message !== 'object') return;
    if (message.id !== undefined && message.id !== null && message.method === undefined) {
      const waiting = this.pending.get(message.id);
      if (!waiting) return;
      this.pending.delete(message.id);
      if (waiting.timer) clearTimeout(waiting.timer);
      if (message.error) waiting.reject(new AcpError(String(message.error.message ?? 'request failed'), Number(message.error.code ?? -32603), message.error.data));
      else waiting.resolve(message.result);
    } else if (message.id !== undefined && typeof message.method === 'string') {
      const answer = this.handlers.onRequest
        ? this.handlers.onRequest(message.method, message.params ?? {})
        : Promise.reject(new AcpError(`Method not found: ${message.method}`, -32601));
      void answer.then(
        (result) => this.write({ id: message.id, result: result ?? null }),
        (error: unknown) => this.write({ id: message.id, error: {
          code: error instanceof AcpError ? error.code : -32603, message: error instanceof Error ? error.message : String(error) } }),
      );
    } else if (typeof message.method === 'string') {
      try { this.handlers.onNotification?.(message.method, message.params ?? {}); } catch (error) { this.fail(error instanceof Error ? error : new Error(String(error))); }
    }
  }

  private write(message: Record<string, unknown>): void {
    if (this.closedWith) return;
    try { this.child.stdin.write(JSON.stringify({ jsonrpc: '2.0', ...message }) + '\n'); } catch { /* the exit handler reports it */ }
  }
}

export interface AcpSpawnOptions {
  command: string;
  args: string[];
  cwd?: string;
  env?: NodeJS.ProcessEnv;
  /** What the agent is called in messages ("Antigravity"). */
  name: string;
  /** Said when the binary cannot be found. */
  missing: string;
  /** Values that must never reach a message (a bearer token we handed over). */
  secrets: readonly string[];
}

export interface AcpAgent {
  child: ChildProcessWithoutNullStreams;
  peer: AcpPeer;
  /** The tail of the child's stderr, with credentials masked. */
  stderr(): string;
  /** Close the peer and the child's input, then reap the child. */
  stop(): Promise<void>;
}

/** Mask what looks like a credential in text taken from a child's output. */
export function redact(text: string, secrets: readonly string[] = []): string {
  let out = text;
  // Four characters, not eight: a value we handed over is ours to mask however
  // short it is, and a short one that goes unmasked is the worse failure.
  for (const secret of secrets) if (secret.length >= 4) out = out.split(secret).join('[hidden]');
  return out
    .replace(/\bBearer\s+[\w.~+/=-]+/gi, 'Bearer [hidden]')
    .replace(/\b(x-api-key|api-key|authorization)\s*:\s*\S+/gi, '$1: [hidden]')
    .replace(/\b(?:ya29\.|AIza)[\w-]{10,}/g, '[hidden]');
}

/**
 * Spawn an ACP agent and wire its failures into the peer: a spawn error (no
 * binary, a working directory that is gone) and an exit both fail every
 * pending request instead of becoming an uncaught exception.
 */
export function spawnAcpAgent(options: AcpSpawnOptions, handlers: AcpPeerHandlers = {}): AcpAgent {
  const command = withParentDeathSignal(options.command, options.args);
  const child = spawn(command.command, command.args, {
    cwd: options.cwd, stdio: ['pipe', 'pipe', 'pipe'], windowsHide: true, ...(options.env ? { env: options.env } : {}),
  }) as ChildProcessWithoutNullStreams;
  let tail = '';
  child.stderr.on('data', (chunk: Buffer) => { tail = (tail + chunk.toString()).slice(-8000); });
  const stderr = () => redact(tail, options.secrets).trim().slice(-1500);
  const peer = new AcpPeer(child, { ...handlers, name: options.name });
  // Without this a failed spawn is an uncaught exception, which takes the whole server down.
  child.on('error', (error: NodeJS.ErrnoException) => peer.fail(new Error(
    error.code === 'ENOENT' && options.cwd && !existsSync(options.cwd) ? `The working directory ${options.cwd} does not exist.`
      : error.code === 'ENOENT' ? options.missing
        : `Could not start ${options.name} (${error.code ?? error.message}).`)));
  // A moment for the last lines of stdout to be read before the exit fails what is still waiting.
  child.on('exit', (code, signal) => setTimeout(() => {
    const detail = stderr();
    peer.fail(new Error(code === 127 ? options.missing : `${options.name} exited (${code ?? signal}).${detail ? ` ${detail}` : ''}`));
  }, 100).unref());
  return {
    child, peer, stderr,
    stop: async () => {
      peer.fail(new Error('closed'));
      peer.dispose();
      child.stdin.end();
      await reapChild(child);
    },
  };
}

/** The `initialize` request every ACP client opens with. No fs or terminal capability: the agent uses its own tools. */
export function acpInitializeParams(): Record<string, unknown> {
  return { protocolVersion: 1, clientCapabilities: {}, clientInfo: { name: 'syndatis-agent', title: 'Syndatis Agent', version: '1.0.0' } };
}

export interface AcpConfigChoice { value: string; name: string; description?: string }

/** One entry of the `configOptions` an agent returns (a select, with its choices flat or in groups). */
export interface AcpConfigOption {
  id: string;
  name?: string;
  category?: string;
  type?: string;
  currentValue?: unknown;
  options?: unknown;
}

/** The choices of a select option, whether the agent lists them flat or in groups. */
export function configChoices(option: AcpConfigOption, useDescription = false): AcpConfigChoice[] {
  const choices: AcpConfigChoice[] = [];
  const read = (entries: unknown) => {
    if (!Array.isArray(entries)) return;
    for (const entry of entries) {
      if (entry && typeof entry === 'object' && Array.isArray((entry as any).options)) { read((entry as any).options); continue; }
      const value = (entry as any)?.value;
      if (typeof value !== 'string') continue;
      choices.push({ value, name: typeof entry.name === 'string' ? entry.name
      : useDescription && typeof entry.description === 'string' ? entry.description : value,
        ...(typeof (entry as any).description === 'string' ? { description: (entry as any).description } : {}) });
    }
  };
  read(option.options);
  return choices;
}

/**
 * The agent's setting for a model or a reasoning effort: by `category`, else
 * by an id or name that says so (agy's ids are not confirmed, so both are tried).
 */
export function findConfigOption(options: unknown, category: 'model' | 'thought_level' | 'mode'): AcpConfigOption | undefined {
  if (!Array.isArray(options)) return undefined;
  const selects = options.filter((option): option is AcpConfigOption => !!option && typeof option.id === 'string'
    && (option.type === undefined || option.type === 'select'));
  const byCategory = selects.find((option) => option.category === category);
  if (byCategory) return byCategory;
  const pattern = category === 'model' ? /model/i : category === 'mode' ? /mode/i : /thought|effort|reason|think/i;
  return selects.find((option) => !option.category && (pattern.test(option.id) || pattern.test(option.name ?? '')));
}
