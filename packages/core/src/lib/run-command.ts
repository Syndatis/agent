import { spawn } from 'node:child_process';
import { existsSync } from 'node:fs';
import path from 'node:path';

import { reapChild, reapProcessGroup } from './child-reaper.js';
import { scopedCommand } from './command-scope.js';

export interface RunCommandOptions {
    /** The executable, or with `shell`, a script for `sh -c` (`/bin/sh`; Git for Windows' sh.exe on Windows). */
    command: string;
    /** Arguments, passed as they are (with `shell`, as the script's `$1`, `$2`, ...). */
    args?: string[];
    /** Run `command` as a `/bin/sh -c` script instead of an executable. */
    shell?: boolean;
    /** Apply the server's per-command memory limit to agent and workflow commands. */
    limitMemory?: boolean;
    cwd?: string;
    /** The whole environment (default: the server's). */
    env?: NodeJS.ProcessEnv;
    /** Kill the command after this long. */
    timeoutMs?: number;
    /** Kill the command when this aborts. */
    signal?: AbortSignal;
    /** Each stream keeps its first and last half of this many characters (default 256K). */
    maxOutputChars?: number;
    /** Called with each piece of output as it comes. */
    onOutput?: (text: string) => void;
}

export interface StreamOutput {
    text: string;
    truncated: boolean;
    /** The characters the stream produced in all. */
    length: number;
}

export interface RunCommandResult {
    /** Null when a signal killed it, or it never started. */
    exitCode: number | null;
    /** The signal that killed it, when one did. */
    signal: NodeJS.Signals | null;
    stdout: StreamOutput;
    stderr: StreamOutput;
    /** Set when the timeout or the abort signal stopped it. */
    stoppedBy: 'timeout' | 'interrupt' | null;
    elapsedMs: number;
    /** Why it could not be started. */
    spawnError?: string;
}

const DEFAULT_MAX_OUTPUT_CHARS = 256 * 1024;

/**
 * Collects a stream's text, keeping its first and last half of `maxChars`
 * and counting what falls between: a long log's summary sits at its end, so
 * the tail is worth as much as the head.
 */
export function outputWindow(maxChars: number = DEFAULT_MAX_OUTPUT_CHARS): { push(text: string): void; result(): StreamOutput } {
    const half = Math.floor(maxChars / 2);
    let head = '';
    let tail = '';
    let total = 0;
    return {
        push(text: string) {
            total += text.length;
            if (head.length < half) {
                const room = half - head.length;
                head += text.slice(0, room);
                text = text.slice(room);
            }
            if (!text) return;
            tail += text;
            if (tail.length > half) tail = tail.slice(-half);
        },
        result() {
            const dropped = total - head.length - tail.length;
            if (dropped <= 0) return { text: head + tail, truncated: false, length: total };
            return { text: `${head}\n…[truncated ${dropped} chars]…\n${tail}`, truncated: true, length: total };
        },
    };
}

/**
 * Run a command to completion. Never rejects: a failure to start is
 * `spawnError`. The command runs in a process group of its own, so a timeout
 * or an abort kills it and everything it started (SIGTERM, then SIGKILL),
 * and the result comes once the whole group is gone. No argument is ever
 * parsed by a shell: with `shell`, `args` reach the script as positional
 * parameters.
 */
/**
 * The POSIX shell a `shell` command runs in. Windows has no /bin/sh, so there
 * it is `SYNDATIS_SH` when set, else Git for Windows' sh.exe.
 */
export function posixShell(
    platform: NodeJS.Platform = process.platform,
    env: NodeJS.ProcessEnv = process.env,
    exists: (file: string) => boolean = existsSync,
): string {
    if (platform !== 'win32') return '/bin/sh';
    if (env.SYNDATIS_SH) return env.SYNDATIS_SH;
    const win = path.win32;
    // Git for Windows puts its cmd\ (or bin\) folder on PATH; sh.exe is in bin\ beside it.
    const onPath = (env.PATH ?? env.Path ?? '').split(';')
        .map((dir) => dir.replace(/[\\/]+$/, ''))
        .filter((dir) => /[\\/](cmd|bin)$/i.test(dir))
        .map((dir) => win.dirname(dir));
    const roots = [
        env.ProgramFiles && win.join(env.ProgramFiles, 'Git'),
        env.LOCALAPPDATA && win.join(env.LOCALAPPDATA, 'Programs', 'Git'),
        ...onPath,
    ].filter((root): root is string => !!root);
    for (const root of roots) {
        for (const sh of [win.join(root, 'bin', 'sh.exe'), win.join(root, 'usr', 'bin', 'sh.exe')]) {
            if (exists(sh)) return sh;
        }
    }
    throw new Error('A shell command on Windows needs a POSIX sh: install Git for Windows (https://git-scm.com/download/win), or set SYNDATIS_SH to an sh.exe.');
}

let windowsShell: string | undefined;

export function runCommand(options: RunCommandOptions): Promise<RunCommandResult> {
    const started = Date.now();
    const stdout = outputWindow(options.maxOutputChars);
    const stderr = outputWindow(options.maxOutputChars);
    const signal = options.signal;
    const finish = (rest: Omit<RunCommandResult, 'stdout' | 'stderr' | 'elapsedMs'>): RunCommandResult => ({
        ...rest,
        stdout: stdout.result(),
        stderr: stderr.result(),
        elapsedMs: Date.now() - started,
    });
    if (signal?.aborted) {
        return Promise.resolve(finish({ exitCode: null, signal: null, stoppedBy: 'interrupt' }));
    }

    let shell = '/bin/sh';
    if (options.shell && process.platform === 'win32') {
        try {
            shell = windowsShell ??= posixShell();
        } catch (error) {
            return Promise.resolve(finish({ exitCode: null, signal: null, stoppedBy: null, spawnError: (error as Error).message }));
        }
    }
    let [file, argv] = options.shell
        ? [shell, ['-c', options.command, 'sh', ...(options.args ?? [])]]
        : [options.command, options.args ?? []];
    if (options.limitMemory) [file, argv] = scopedCommand(file, argv);

    return new Promise<RunCommandResult>((resolve) => {
        let stoppedBy: RunCommandResult['stoppedBy'] = null;
        let closed = false;
        let reaping: Promise<void> | undefined;
        let timer: ReturnType<typeof setTimeout> | undefined;

        const child = spawn(file, argv, {
            cwd: options.cwd,
            env: options.env ?? process.env,
            windowsHide: true,
            detached: process.platform !== 'win32',
        });

        const stop = (why: 'timeout' | 'interrupt') => {
            if (stoppedBy || closed || typeof child.pid !== 'number') return;
            stoppedBy = why;
            if (timer) clearTimeout(timer);
            // Windows has no process groups: only the process itself can be signalled.
            const reaped = process.platform === 'win32' ? reapChild(child) : reapProcessGroup(child.pid);
            reaping = reaped.catch(() => {});
            void reaped.then(() => {
                // A process that left the group (setsid, a daemon) can still
                // hold our pipes, and `close` waits for them.
                setTimeout(() => {
                    if (closed) return;
                    child.stdout?.destroy();
                    child.stderr?.destroy();
                }, 500).unref?.();
            });
        };
        if (options.timeoutMs !== undefined) timer = setTimeout(() => stop('timeout'), options.timeoutMs);
        const onAbort = () => stop('interrupt');
        signal?.addEventListener('abort', onAbort, { once: true });
        const cleanUp = () => {
            if (timer) clearTimeout(timer);
            signal?.removeEventListener('abort', onAbort);
            closed = true;
        };

        // Decoding on the stream keeps a character split across two chunks whole.
        child.stdout?.setEncoding('utf8');
        child.stderr?.setEncoding('utf8');
        child.stdout?.on('data', (chunk: string) => { stdout.push(chunk); options.onOutput?.(chunk); });
        child.stderr?.on('data', (chunk: string) => { stderr.push(chunk); options.onOutput?.(chunk); });
        child.on('error', (error) => {
            cleanUp();
            resolve(finish({ exitCode: null, signal: null, stoppedBy: null, spawnError: error.message }));
        });
        child.on('close', (code, killedBy) => {
            cleanUp();
            // A stopped command answers once its whole group is gone, not when
            // its pipes close: a killed child closes its files before it
            // finishes exiting.
            void (reaping ?? Promise.resolve()).then(() => resolve(finish({ exitCode: code, signal: killedBy, stoppedBy })));
        });
    });
}
