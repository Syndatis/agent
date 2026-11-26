import { spawn } from 'node:child_process';

import { reapChild, reapProcessGroup } from './child-reaper.js';

export interface RunCommandOptions {
    /** The executable, or with `shell`, a script for `/bin/sh -c`. */
    command: string;
    /** Arguments, passed as they are (with `shell`, as the script's `$1`, `$2`, ...). */
    args?: string[];
    /** Run `command` as a `/bin/sh -c` script instead of an executable. */
    shell?: boolean;
    cwd?: string;
    /** The whole environment (default: the server's). */
    env?: NodeJS.ProcessEnv;
    /** Kill the command after this long. */
    timeoutMs?: number;
    /** Kill the command when this aborts. */
    signal?: AbortSignal;
    /** Each stream keeps its first and last half of this many characters (default 256K). */
    maxOutputChars?: number;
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

    const [file, argv] = options.shell
        ? ['/bin/sh', ['-c', options.command, 'sh', ...(options.args ?? [])]]
        : [options.command, options.args ?? []];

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
        child.stdout?.on('data', (chunk: string) => stdout.push(chunk));
        child.stderr?.on('data', (chunk: string) => stderr.push(chunk));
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
