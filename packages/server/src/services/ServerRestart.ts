import { spawn, type ChildProcess } from 'node:child_process';
import { existsSync, readFileSync, watch, type FSWatcher } from 'node:fs';
import { connect } from 'node:net';
import { join } from 'node:path';
import { setTimeout as delay } from 'node:timers/promises';

import { bootIdentity } from '../server/boot.js';
import { workspaceRoot } from '../server/paths.js';

export type RestartMethod = { method: 'systemd'; unit: string } | { method: 'reexec' } | { method: 'supervisor' };
export interface CommandResult { exitCode: number; output: string }

export class RestartError extends Error {
  constructor(message: string, public status = 500, public result?: CommandResult) { super(message); }
}

let systemdInvocation: string | undefined;
let supervisedRestart: string | undefined;

/**
 * Takes systemd's INVOCATION_ID out of this process's environment at boot.
 * Every process a unit starts inherits it, and the cgroup too, so a scratch
 * server an agent starts from this one (or from an editor's terminal) would
 * otherwise take that unit for its own and restart it.
 */
export function adoptSystemdInvocation(env: NodeJS.ProcessEnv = process.env): void {
  if (env.INVOCATION_ID) systemdInvocation = env.INVOCATION_ID;
  delete env.INVOCATION_ID;
}

/**
 * Takes `SYNDATIS_RESTART_SUPERVISED` out of the environment at boot, for the
 * same reason: a server started from this one's shell has no supervisor, and
 * exiting for one would leave it down.
 */
export function adoptRestartSupervisor(env: NodeJS.ProcessEnv = process.env): void {
  if (env.SYNDATIS_RESTART_SUPERVISED) supervisedRestart = env.SYNDATIS_RESTART_SUPERVISED;
  delete env.SYNDATIS_RESTART_SUPERVISED;
}

/** The exit code that asks a supervisor (the tray manager, the CLI) to start this server again. */
export const SUPERVISED_RESTART_EXIT_CODE = 75;

/**
 * How to restart: by exiting for the supervisor that started this server
 * (`SYNDATIS_RESTART_SUPERVISED=1`), through the systemd unit it runs as, or
 * by re-executing itself. The unit is used only when systemd started this
 * process (`INVOCATION_ID` as taken at boot) and not from an interactive
 * terminal (`TERM` set): a server started from a shell inside another unit,
 * such as an editor's, lives in that unit's cgroup and inherits its id.
 */
export function selectRestartMethod(env: NodeJS.ProcessEnv, cgroup: string): RestartMethod {
  if (env.SYNDATIS_RESTART_SUPERVISED === '1') return { method: 'supervisor' };
  if (env.SYNDATIS_RESTART_METHOD === 'reexec') return { method: 'reexec' };
  if (!env.INVOCATION_ID || env.TERM) return { method: 'reexec' };
  const unit = cgroup.split('/').findLast((part) =>
    /^[a-zA-Z0-9_.@\\:-]+\.service$/.test(part.trim()) && !part.startsWith('user@'),
  )?.trim();
  if (unit) return { method: 'systemd', unit };
  throw new RestartError('Cannot identify the systemd user unit from /proc/self/cgroup; restart refused.');
}

function restartWorkspace(): string {
  try {
    return workspaceRoot();
  } catch {
    throw new RestartError('Cannot find the workspace for the mandatory restart checks.');
  }
}

export function runCommand(command: string, args: string[], cwd: string): Promise<CommandResult> {
  return new Promise((resolve) => {
    let output = '';
    const child = spawn(command, args, { cwd, env: process.env, stdio: ['ignore', 'pipe', 'pipe'] });
    const append = (data: Buffer) => { output = (output + data.toString()).slice(-12_000); };
    child.stdout?.on('data', append);
    child.stderr?.on('data', append);
    child.once('error', (err) => resolve({ exitCode: -1, output: err.message }));
    child.once('close', (code) => resolve({ exitCode: code ?? -1, output }));
  });
}

export async function verifyReload(
  buildCore: boolean,
  compiled: boolean,
  run: (args: string[]) => Promise<CommandResult>,
): Promise<void> {
  const checks = [
    ['--filter', '@syndatis-agent/core', 'check-types'],
    ...(buildCore ? [['--filter', '@syndatis-agent/core', 'build', '--noEmitOnError']] : []),
    ['--filter', '@syndatis-agent/server', 'check-types'],
    ...(compiled ? [['--filter', '@syndatis-agent/server', 'build']] : []),
  ];
  for (const args of checks) {
    const result = await run(args);
    if (result.exitCode !== 0) throw new RestartError('Restart refused: pnpm ' + args.join(' ') + ' failed.', 422, result);
  }
}

function childMessage(child: ChildProcess, expected: string, timeoutMs: number): Promise<void> {
  return new Promise((resolve, reject) => {
    const cleanup = () => {
      clearTimeout(timer);
      child.off('message', message);
      child.off('error', error);
      child.off('exit', exited);
    };
    const error = (err: Error) => { cleanup(); reject(err); };
    const exited = (code: number | null) => error(new Error('Replacement exited (' + code + ') before ' + expected + '.'));
    const message = (value: unknown) => { if (value === expected) { cleanup(); resolve(); } };
    const timer = setTimeout(() => error(new Error('Replacement did not report ' + expected + ' within ' + timeoutMs + ' ms.')), timeoutMs);
    child.on('message', message);
    child.once('error', error);
    child.once('exit', exited);
  });
}

export async function awaitRestartHandoff(port: number, host: string): Promise<void> {
  const replaced = process.env.SYNDATIS_RESTART_HANDOFF;
  if (!replaced) return;
  delete process.env.SYNDATIS_RESTART_HANDOFF;
  // Health names the boot this one replaced, so a client that knew the old one can follow it.
  bootIdentity.previousBootId = replaced;
  if (!process.send) throw new Error('Replacement requires a parent handoff channel.');
  await new Promise<void>((resolve, reject) => {
    const timer = setTimeout(() => reject(new Error('Restart handoff expired.')), 120_000);
    process.once('disconnect', () => { clearTimeout(timer); reject(new Error('Restart parent disappeared before handoff.')); });
    process.once('message', (message) => {
      clearTimeout(timer);
      if (message === 'takeover') resolve();
      else reject(new Error('Invalid restart handoff.'));
    });
    process.send!('ready');
  });
  const deadline = Date.now() + 30_000;
  while (Date.now() < deadline) {
    const busy = await new Promise<boolean>((resolve) => {
      const socket = connect({ port, host: host === '0.0.0.0' ? '127.0.0.1' : host === '::' ? '::1' : host });
      socket.setTimeout(1000);
      socket.once('connect', () => { socket.destroy(); resolve(true); });
      socket.once('error', (err: NodeJS.ErrnoException) => {
        socket.destroy();
        resolve(err.code !== 'ECONNREFUSED');
      });
      socket.once('timeout', () => { socket.destroy(); resolve(true); });
    });
    if (!busy) return;
    await delay(100);
  }
  throw new Error('Old listener did not release the port.');
}

export interface RestartDeps {
  /** The checks a restart must pass first (default: {@link verifyReload} through pnpm in the workspace). */
  verify: (buildCore: boolean) => Promise<void>;
  /** Ends the process (default: `process.exit`). */
  exit: (code: number) => void;
}

export class ServerRestart {
  private pending = false;
  private watchers: FSWatcher[] = [];
  private debounce?: NodeJS.Timeout;
  private readonly deps: RestartDeps;
  constructor(private readonly shutdown: () => Promise<void>, deps: Partial<RestartDeps> = {}) {
    this.deps = {
      verify: deps.verify ?? ((buildCore) => {
        const root = restartWorkspace();
        return verifyReload(buildCore, !process.argv[1]?.endsWith('.ts'), (args) => runCommand('pnpm', args, root));
      }),
      exit: deps.exit ?? ((code) => process.exit(code)),
    };
  }

  status() { return { ...bootIdentity, pending: this.pending }; }

  async prepare(buildCore = false): Promise<{ scheduledAt: string; method: string; bootId: string; commit: () => void; cancel: () => void }> {
    if (this.pending) throw new RestartError('A restart is already pending.', 409);
    this.pending = true;
    let child: ChildProcess | undefined;
    try {
      await this.deps.verify(buildCore);
      let cgroup = '';
      try { cgroup = readFileSync('/proc/self/cgroup', 'utf8').trim(); } catch { /* non-Linux */ }
      const method = selectRestartMethod({ ...process.env, INVOCATION_ID: systemdInvocation, SYNDATIS_RESTART_SUPERVISED: supervisedRestart }, cgroup);
      if (method.method === 'supervisor') return this.supervised();
      const root = restartWorkspace();
      const scheduledAt = new Date(Date.now() + 3000).toISOString();
      if (method.method === 'systemd') {
        // A timer's default accuracy is a minute; the restart should come within the 3 s it promises.
        const result = await runCommand('systemd-run', [
          '--user', '--on-active=3', '--timer-property=AccuracySec=100ms',
          '--unit=syndatis-restart-' + bootIdentity.bootId, '--collect',
          'systemctl', '--user', 'restart', method.unit,
        ], root);
        if (result.exitCode !== 0) throw new RestartError('Could not arm the systemd restart timer.', 500, result);
        return {
          scheduledAt, method: method.method, bootId: bootIdentity.bootId, commit: () => {},
          cancel: () => {
            void runCommand('systemctl', ['--user', 'stop', 'syndatis-restart-' + bootIdentity.bootId + '.timer'], root)
              .then((result) => { if (result.exitCode === 0) this.pending = false; });
          },
        };
      }
      child = spawn(process.execPath, [...process.execArgv, ...process.argv.slice(1)], {
        cwd: process.cwd(),
        env: { ...process.env, SYNDATIS_RESTART_HANDOFF: bootIdentity.bootId },
        detached: true,
        stdio: ['ignore', 'inherit', 'inherit', 'ipc'],
      });
      await childMessage(child, 'ready', 30_000).catch((err: Error) => {
        throw new RestartError('The replacement server did not start: ' + err.message);
      });
      const replacement = child;
      let committed = false;
      let cancelled = false;
      const cancel = () => {
        if (committed || cancelled) return;
        cancelled = true;
        clearTimeout(expiry);
        replacement.kill();
        this.pending = false;
      };
      const expiry = setTimeout(cancel, 30_000);
      replacement.once('exit', cancel);
      return {
        scheduledAt: new Date(Date.now() + 250).toISOString(), method: method.method, bootId: bootIdentity.bootId, cancel,
        commit: () => {
          if (committed || cancelled) return;
          committed = true;
          clearTimeout(expiry);
          replacement.off('exit', cancel);
          setTimeout(() => {
            void (async () => {
              this.stopWatching();
              await this.shutdown();
              const listening = childMessage(replacement, 'listening', 60_000);
              replacement.send('takeover');
              await listening;
              replacement.disconnect();
              replacement.unref();
              this.deps.exit(0);
            })().catch((err) => {
              console.error('[restart] handoff failed:', err);
              replacement.kill();
              this.deps.exit(1);
            });
          }, 250);
        },
      };
    } catch (err) {
      child?.kill();
      this.pending = false;
      throw err;
    }
  }

  /**
   * A supervisor started this server and starts it again, with the same
   * token, when it exits with {@link SUPERVISED_RESTART_EXIT_CODE}: nothing
   * is spawned here. The exit comes after a clean shutdown, or after a
   * failed one, which a fresh start mends better than a half-closed server.
   */
  private supervised() {
    let committed = false;
    return {
      scheduledAt: new Date(Date.now() + 250).toISOString(), method: 'supervisor', bootId: bootIdentity.bootId,
      cancel: () => { if (!committed) this.pending = false; },
      commit: () => {
        if (committed || !this.pending) return;
        committed = true;
        setTimeout(() => {
          void (async () => {
            this.stopWatching();
            await this.shutdown();
          })().catch((err) => {
            console.error('[restart] shutdown before a supervised restart failed:', err);
          }).finally(() => this.deps.exit(SUPERVISED_RESTART_EXIT_CODE));
        }, 250);
      },
    };
  }

  startWatching(): void {
    if (process.env.SYNDATIS_HOT_RELOAD !== '1') return;
    const root = restartWorkspace();
    const paths = [join(root, 'packages/core/dist')];
    if (process.argv[1]?.endsWith('.ts')) paths.push(join(root, 'packages/server/src'));
    for (const directory of paths) {
      if (!existsSync(directory)) { console.warn('[restart] watch directory missing: ' + directory); continue; }
      const watcher = watch(directory, { recursive: true }, () => {
        if (this.pending) return;
        clearTimeout(this.debounce);
        this.debounce = setTimeout(() => {
          void this.prepare(false).then((restart) => restart.commit())
            .catch((err) => console.warn('[restart] hot reload refused:', err));
        }, 2000);
      });
      watcher.on('error', (err) => console.warn('[restart] watcher error:', err));
      this.watchers.push(watcher);
    }
  }

  stopWatching(): void {
    clearTimeout(this.debounce);
    this.watchers.forEach((watcher) => watcher.close());
    this.watchers = [];
  }
}
