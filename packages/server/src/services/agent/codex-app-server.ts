import { spawn } from 'node:child_process';
import { createInterface } from 'node:readline';

import { reapChild, withParentDeathSignal } from '@syndatis-agent/core/lib/child-reaper';

/** One app-server process, with bounded requests and explicit ownership of its lifetime. */
export class CodexAppServer {
  private readonly child;
  private readonly lines;
  private sequence = 0;
  private closed = false;
  private closing?: Promise<void>;
  private readonly pending = new Map<number, { resolve: (value: any) => void; reject: (error: Error) => void; timer: NodeJS.Timeout }>();
  private readonly listeners = new Set<(method: string, params: any) => void>();
  private readonly ready: Promise<unknown>;
  private readonly lifetime: NodeJS.Timeout;

  constructor(binary = process.env.SYNDATIS_CODEX_BIN || 'codex', lifetimeMs = 30_000) {
    const command = withParentDeathSignal(binary, ['app-server']);
    this.child = spawn(command.command, command.args, { stdio: ['pipe', 'pipe', 'pipe'], windowsHide: true });
    this.lines = createInterface({ input: this.child.stdout });
    this.child.stderr.resume();
    this.child.on('error', (error: NodeJS.ErrnoException) => this.fail(new Error(error.code === 'ENOENT' ? 'Codex CLI is not on PATH.' : 'Codex app-server could not start.')));
    this.child.on('exit', (code) => this.fail(new Error(code === 127 ? 'Codex CLI is not on PATH.' : 'Codex app-server exited.')));
    this.child.stdin.on('error', () => this.fail(new Error('Codex app-server input closed.')));
    this.lines.on('line', (line) => {
      let message;
      try { message = JSON.parse(line); } catch { this.fail(new Error('Invalid Codex app-server response.')); return; }
      const pending = this.pending.get(message.id);
      if (pending) {
        clearTimeout(pending.timer);
        this.pending.delete(message.id);
        // Codex's own reason, which says what went wrong (a thread another process is writing, say).
        if (message.error) pending.reject(new Error(`Codex app-server: ${String(message.error.message ?? 'request failed')}`));
        else pending.resolve(message.result);
      } else if (typeof message.method === 'string') {
        for (const listener of this.listeners) listener(message.method, message.params);
      }
    });
    this.lifetime = setTimeout(() => this.fail(new Error('Codex app-server timed out.')), lifetimeMs);
    this.ready = this.send('initialize', { clientInfo: { name: 'syndatis-agent', version: '1.0.0' }, capabilities: {} }, 10_000)
      .then(() => { this.child.stdin.write(JSON.stringify({ method: 'initialized', params: {} }) + '\n'); });
    void this.ready.catch(() => {});
  }

  onNotification(listener: (method: string, params: any) => void): () => void {
    this.listeners.add(listener);
    return () => this.listeners.delete(listener);
  }

  async request<T = any>(method: string, params: unknown = {}, options: { timeoutMs?: number } = {}): Promise<T> {
    await this.ready;
    return this.send(method, params, options.timeoutMs ?? 10_000);
  }

  private send(method: string, params: unknown, timeoutMs: number): Promise<any> {
    if (this.closed) return Promise.reject(new Error('Codex app-server is closed.'));
    return new Promise((resolve, reject) => {
      const id = ++this.sequence;
      const timer = setTimeout(() => this.fail(new Error('Codex app-server request timed out.')), timeoutMs);
      this.pending.set(id, { resolve, reject, timer });
      this.child.stdin.write(JSON.stringify({ id, method, params }) + '\n');
    });
  }

  private fail(error: Error): void {
    for (const request of this.pending.values()) { clearTimeout(request.timer); request.reject(error); }
    this.pending.clear();
    void this.close();
  }

  close(): Promise<void> {
    if (this.closing) return this.closing;
    this.closed = true;
    clearTimeout(this.lifetime);
    for (const request of this.pending.values()) { clearTimeout(request.timer); request.reject(new Error('Codex app-server is closed.')); }
    this.pending.clear();
    this.lines.close();
    this.child.stdin.end();
    this.closing = reapChild(this.child);
    return this.closing;
  }
}
