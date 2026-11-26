import fs from "fs";
import path from "path";

import shell from "shelljs";

import { runCommand } from "./run-command.js";
import { withTempDir } from "./temp-dir.js";

const executables = ['faster-whisper-xxl.exe', 'faster-whisper-xxl', 'whisper-cli.exe', 'whisper-cli'];

/** faster-whisper takes a model name and downloads it; whisper-cli needs a model file. */
const DEFAULT_FASTER_WHISPER_MODEL = 'large-v3-turbo';

export interface WhisperOptions {
    /**
     * The model: a file for whisper-cli, a file or a model name for
     * faster-whisper. Defaults to `WHISPER_MODEL_PATH`, then (faster-whisper
     * only) `large-v3-turbo`.
     */
    modelPath?: string;
    /** The language spoken, or "auto" (whisper-cli's default). */
    language?: string;
    signal?: AbortSignal;
    /** Default 30 minutes. */
    timeoutMs?: number;
}

function findExecutable(): string | null {
    for (const exe of executables) {
        if (shell.which(exe)) {
            return exe;
        }
    }
    return null;
}

/**
 * Transcribe an audio file with whichever local Whisper is on the PATH
 * (faster-whisper-xxl or whisper.cpp's whisper-cli), returning its JSON
 * output. The command runs with its arguments as they are, never through a
 * shell, so an audio path with spaces or shell characters is just a path.
 */
export async function transcribe(filename: string, options: WhisperOptions = {}): Promise<Record<string, any>> {
    const executable = findExecutable();
    if (!executable) {
        throw new Error("Could not find any of the following executables in the path: " + executables.join(', '));
    }
    const fasterWhisper = executable.includes("faster-whisper");
    const model = options.modelPath || process.env.WHISPER_MODEL_PATH || (fasterWhisper ? DEFAULT_FASTER_WHISPER_MODEL : undefined);
    if (!model) {
        throw new Error("No Whisper model configured: set the connection's metadata.modelPath or WHISPER_MODEL_PATH to a whisper.cpp model file.");
    }

    const res = path.resolve(filename);
    if (!fs.existsSync(res)) {
        throw new Error("File does not exist: " + res);
    }
    return withTempDir('whisper', async (tmpdir) => {
        const basename = path.parse(res).name;
        const args = ["--model", model];
        if (fasterWhisper) {
            args.push("--beep-off", "-f", "json", "-o", tmpdir);
            if (options.language && options.language !== 'auto') args.push("--language", options.language);
        } else {
            args.push("-oj", "-l", options.language || "auto", "-of", path.join(tmpdir, basename));
        }
        args.push(res);
        const result = await runCommand({ command: executable, args, signal: options.signal, timeoutMs: options.timeoutMs ?? 30 * 60_000 });
        if (result.spawnError) throw new Error(`Could not run ${executable}: ${result.spawnError}`);
        if (result.stoppedBy) throw new Error(`Whisper was ${result.stoppedBy === 'timeout' ? 'stopped at its time limit' : 'interrupted'}`);
        if (result.exitCode !== 0) {
            throw new Error(`Error executing Whisper! Exit code: ${result.exitCode ?? result.signal}, output: ${(result.stderr.text || result.stdout.text).slice(-2000)}`);
        }
        const jsonData = await fs.promises.readFile(path.join(tmpdir, basename + ".json"), 'utf-8');
        return JSON.parse(jsonData);
    });
}
