import { PassThrough } from 'stream';

import Docker, { Container } from 'dockerode';

export interface PythonSandboxOptions {
    /** Give the container a network (default: none, so a script reaches neither the LAN nor the internet). */
    network?: boolean;
    /** Memory limit in bytes (default 1 GiB). */
    memoryBytes?: number;
    /** Process limit (default 256): a fork bomb stays inside. */
    pidsLimit?: number;
    /** How long one command may run before the container is stopped (default 120 s). */
    commandTimeoutMs?: number;
}

const DEFAULT_MEMORY_BYTES = 1024 * 1024 * 1024;
const DEFAULT_PIDS_LIMIT = 256;
const DEFAULT_COMMAND_TIMEOUT_MS = 120_000;

/**
 * A Docker container in which a model's Python and shell commands run. Each
 * command is its own `docker exec` (no shell between us and it, so a script
 * reaches Python byte for byte), bounded by a timeout that stops the
 * container. The container has no network unless asked for, and memory and
 * process limits.
 */
export default class PythonSandbox {
    private docker: Docker;
    private container?: Container;
    private image: string;
    private localDir: string;
    private mountPoint: string;
    private started: boolean = false;
    private readonly options: PythonSandboxOptions;

    constructor(image: string, localDir: string, mountPoint: string, options: PythonSandboxOptions = {}) {
        this.docker = new Docker();
        this.image = image;
        this.localDir = localDir;
        this.mountPoint = mountPoint;
        this.options = options;
    }

    async start(): Promise<void> {
        this.container = await this.docker.createContainer({
            Image: this.image,
            // Idle until commands are run in it with `exec`.
            Cmd: ['tail', '-f', '/dev/null'],
            Env: [
                'TERM=dumb',
                // A mounted workspace may be owned by the host user while the
                // container runs as root: no root-owned __pycache__ left behind.
                'PYTHONDONTWRITEBYTECODE=1',
                'PYTHONUNBUFFERED=1',
            ],
            HostConfig: {
                AutoRemove: true,
                Binds: [`${this.localDir}:${this.mountPoint}`],
                Memory: this.options.memoryBytes ?? DEFAULT_MEMORY_BYTES,
                PidsLimit: this.options.pidsLimit ?? DEFAULT_PIDS_LIMIT,
                ...(this.options.network ? {} : { NetworkMode: 'none' }),
            },
            WorkingDir: this.mountPoint,
        });
        await this.container.start();
        this.started = true;
    }

    isStarted(): boolean {
        return this.started;
    }

    /**
     * Run one command in the container and return its output, stdout and
     * stderr in the order they came. Past the timeout the container is
     * stopped.
     */
    private async run(cmd: string[]): Promise<string> {
        if (!this.container) throw new Error('Sandbox not started');
        const container = this.container;
        const exec = await container.exec({ Cmd: cmd, AttachStdout: true, AttachStderr: true, Tty: false, WorkingDir: this.mountPoint });
        const stream = await exec.start({ hijack: true, stdin: false });
        let output = '';
        const lineReader = (onLine: (line: string) => void) => {
            let pending = '';
            const sink = new PassThrough();
            sink.setEncoding('utf-8');
            sink.on('data', (chunk: string) => {
                pending += chunk;
                let newline: number;
                while ((newline = pending.indexOf('\n')) >= 0) {
                    onLine(pending.slice(0, newline + 1));
                    pending = pending.slice(newline + 1);
                }
            });
            return { sink, flush: () => { if (pending) onLine(pending); pending = ''; } };
        };
        const stdout = lineReader((line) => { output += line; });
        const stderr = lineReader((line) => { output += line; });
        this.docker.modem.demuxStream(stream, stdout.sink, stderr.sink);

        const timeoutMs = this.options.commandTimeoutMs ?? DEFAULT_COMMAND_TIMEOUT_MS;
        let timer: ReturnType<typeof setTimeout> | undefined;
        const finished = new Promise<'done'>((resolve) => {
            stream.on('end', () => resolve('done'));
            stream.on('close', () => resolve('done'));
            stream.on('error', () => resolve('done'));
        });
        const timedOut = new Promise<'timeout'>((resolve) => { timer = setTimeout(() => resolve('timeout'), timeoutMs); });
        const outcome = await Promise.race([finished, timedOut]);
        if (timer) clearTimeout(timer);
        stdout.flush();
        stderr.flush();
        if (outcome === 'timeout') {
            // A command cannot be killed on its own through the API; the container goes with it.
            await this.close();
            return `${output.trimEnd()}\n[stopped: the command ran longer than ${Math.round(timeoutMs / 1000)} s and the sandbox was shut down]`;
        }
        return output.trimEnd();
    }

    async executeShellCommand(command: string): Promise<string> {
        return this.run(['/bin/sh', '-c', command]);
    }

    async executePythonScript(script: string, args: string[] = []): Promise<string> {
        return this.run(['python', '-c', script, ...args]);
    }

    async close(): Promise<void> {
        const container = this.container;
        this.container = undefined;
        this.started = false;
        if (!container) return;
        // AutoRemove takes the container away once it has stopped.
        try {
            await container.kill();
        } catch (e) {
            console.error('[SANDBOX][CLOSE] Error stopping container:', e);
        }
    }
}
