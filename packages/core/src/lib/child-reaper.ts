/**
 * Keeping spawned MCP servers from outliving us.
 *
 * An stdio MCP server is an ordinary child process. Nothing in the OS ties its
 * life to ours, so it survives in three situations, each needing its own
 * answer:
 *
 * 1. **We close the client normally.** The SDK closes the pipes; a well-behaved
 *    server exits on EOF, but not every one does (grizabella-mcp does not).
 *    {@link reapChild} signals it and escalates.
 * 2. **We are terminated.** Node's default SIGTERM handler exits immediately
 *    and runs nothing, so the child is simply abandoned. The server installs
 *    handlers that close its clients first — see `installShutdownHandlers`.
 * 3. **We are SIGKILLed** (OOM killer, `kill -9`). No code of ours can run at
 *    all. The only defence is to have asked the kernel in advance, which is
 *    what {@link withParentDeathSignal} does.
 *
 * Why not kill the process group? The MCP SDK hard-codes its spawn options and
 * does not pass `detached`, so the child lands in *our* group — `kill(-pid)`
 * would signal the server itself. Moving it to its own group after the fact
 * needs `setpgid(2)`, which Node does not expose. A command we spawn ourselves
 * can be `detached` from the start, and {@link reapProcessGroup} is for that.
 */
import { execFileSync } from 'node:child_process';
import type { ChildProcess } from 'node:child_process';

/** How long a child gets to exit on SIGTERM before it is SIGKILLed. */
const GRACE_MS = 2_000;

/** How often a group being reaped is checked for members left. */
const GROUP_POLL_MS = 50;

let pdeathsigSupport: boolean | null = null;

/**
 * Is `setpriv --pdeathsig` usable here?
 *
 * Linux + util-linux ≥ 2.33. Probed once and cached; a miss is not an error,
 * it just means layer 3 is unavailable and we fall back to the other two.
 */
export function supportsParentDeathSignal(): boolean {
  if (pdeathsigSupport !== null) return pdeathsigSupport;
  if (process.platform !== 'linux') {
    pdeathsigSupport = false;
    return false;
  }
  try {
    const help = execFileSync('setpriv', ['--help'], {
      encoding: 'utf8',
      stdio: ['ignore', 'pipe', 'ignore'],
      timeout: 2_000,
    });
    pdeathsigSupport = help.includes('--pdeathsig');
  } catch {
    pdeathsigSupport = false;
  }
  return pdeathsigSupport;
}

/**
 * Rewrite a command so the kernel SIGTERMs it when this process dies.
 *
 * `prctl(PR_SET_PDEATHSIG)` is the only mechanism that survives our own
 * SIGKILL, and `setpriv` is the standard way to reach it without native code.
 * It `exec`s rather than forking, so the spawned process stays our DIRECT
 * child and the transport's pipes and exit handling are unchanged.
 *
 * Returns the command untouched where the mechanism is unavailable, so callers
 * need no platform branch of their own.
 */
export function withParentDeathSignal(
  command: string,
  args: readonly string[] = [],
): { command: string; args: string[] } {
  if (!supportsParentDeathSignal()) return { command, args: [...args] };
  return { command: 'setpriv', args: ['--pdeathsig', 'TERM', '--', command, ...args] };
}

/**
 * Signal a child and wait for it to actually go, escalating if it will not.
 *
 * Waits on the `exit` event rather than polling `ChildProcess.killed`, which
 * reports only that a signal was *delivered* — it flips true the instant
 * `kill()` returns, so a poll loop around it exits immediately and the
 * escalation to SIGKILL never happens.
 */
export async function reapChild(
  child: ChildProcess | undefined | null,
  graceMs: number = GRACE_MS,
): Promise<void> {
  if (!child || child.exitCode !== null || child.signalCode !== null) return;

  const exited = new Promise<void>((resolve) => {
    if (child.exitCode !== null || child.signalCode !== null) return resolve();
    child.once('exit', () => resolve());
  });

  try {
    child.kill('SIGTERM');
  } catch {
    return; // already gone
  }

  let timer: NodeJS.Timeout | undefined;
  const deadline = new Promise<'timeout'>((resolve) => {
    timer = setTimeout(() => resolve('timeout'), graceMs);
    timer.unref?.();
  });

  const outcome = await Promise.race([exited.then(() => 'exited' as const), deadline]);
  if (timer) clearTimeout(timer);

  if (outcome === 'timeout') {
    try {
      child.kill('SIGKILL');
    } catch {
      /* raced with a normal exit */
    }
    await Promise.race([exited, new Promise((r) => setTimeout(r, 500).unref?.())]);
  }

  // Release the pipes so the event loop can drain.
  child.stdout?.destroy();
  child.stderr?.destroy();
  try {
    child.stdin?.end();
  } catch {
    /* already closed */
  }
}

/**
 * Signal a whole process group and wait for it to empty, escalating if it
 * will not.
 *
 * For a command spawned `detached`, whose group id is its pid. Signalling only
 * a `sh -c` leaves the command it is running alive, and with it a loop's next
 * iteration. Waits on the GROUP rather than the leader's `exit`: the shell
 * dies at once while a child that ignores SIGTERM carries on. A zombie still
 * counts as a member, so an empty group means everything in it was reaped.
 */
export async function reapProcessGroup(pgid: number, graceMs: number = GRACE_MS): Promise<void> {
  if (!signalGroup(pgid, 'SIGTERM')) return;
  if (await groupEmpties(pgid, graceMs)) return;
  signalGroup(pgid, 'SIGKILL');
  await groupEmpties(pgid, 1_000);
}

/** False when nothing in the group could be signalled: it is empty, or none of it is ours to signal. */
function signalGroup(pgid: number, signal: NodeJS.Signals | 0): boolean {
  try {
    process.kill(-pgid, signal);
    return true;
  } catch {
    return false;
  }
}

async function groupEmpties(pgid: number, withinMs: number): Promise<boolean> {
  const deadline = Date.now() + withinMs;
  while (signalGroup(pgid, 0)) {
    if (Date.now() >= deadline) return false;
    await new Promise((resolve) => setTimeout(resolve, GROUP_POLL_MS));
  }
  return true;
}

/**
 * Dig the child out of an MCP `StdioClientTransport`.
 *
 * The SDK keeps it private and has renamed the field, so both spellings are
 * probed. Returns undefined for non-stdio transports, which have no process.
 */
export function childProcessOf(transport: unknown): ChildProcess | undefined {
  if (!transport || typeof transport !== 'object') return undefined;
  const bag = transport as Record<string, unknown>;
  const candidate = bag._childProcess ?? bag._process;
  return candidate && typeof candidate === 'object' && 'kill' in (candidate as object)
    ? (candidate as ChildProcess)
    : undefined;
}
