
import fs from "fs";
import os from "os";
import path from "path";

import shell from "shelljs";

const executables = ['faster-whisper-xxl.exe', 'faster-whisper-xxl', 'whisper-cli.exe', 'whisper-cli'];
const whisperModel = "/home/dev/whisper.cpp/models/ggml-large-v3-turbo-q5_0.bin"

function findExecutable() {
    for (const exe of executables) {
        if (shell.which(exe)) {
            return exe;
        }
    }
    return null;
}

export function transcribe(filename: string): Record<string, any> {
    const executable = findExecutable();
    if (!executable) {
        throw new Error("Could not find any of the following executables in the path: " + executables.join(', '));
    }

    const res = path.resolve(filename);
    let tmpdir: fs.PathLike | undefined = undefined;
    if (!fs.existsSync(res)) {
        throw new Error("File does not exist: " + res);
    } else {
        try {
            tmpdir = fs.mkdtempSync(path.join(os.tmpdir(), 'whisper'));
            const args = [executable, "--model", whisperModel];
            const basename = path.parse(res).name;
            if (executable.includes("faster-whisper")) {
                args.push("--beep-off");
                args.push("-f");
                args.push("json");
                args.push("-o");
                args.push(tmpdir);
            } else {
                args.push("-oj");
                args.push("-l");
                args.push("auto");
                args.push("-of");
                args.push(path.join(tmpdir, basename));
            }
            args.push(res);
            const commandline = args.join(' ');
            const result = shell.exec(commandline, { silent: true });
            if (result.code !== 0) {
                throw new Error("Error executing Whisper! Exit code: " + result.code + ", result: " + result);
            } else {
                const output = path.join(tmpdir, basename + ".json");
                const jsonData = fs.readFileSync(output, 'utf-8');
                const parsedData = JSON.parse(jsonData);
                return parsedData;
            }
        } finally {
            try {
                if (tmpdir) {
                    fs.rmSync(tmpdir, { recursive: true });
                }
            } catch {
                // ignore errors while removing tmpdir
            }
        }    
    }
}

