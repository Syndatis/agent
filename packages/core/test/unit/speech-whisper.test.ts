/**
 * Tests for the faster-whisper / whisper-cli wrapper.
 *
 * Two layers, deliberately separated:
 *
 *  - The real transcription is an INTEGRATION test. It runs a whisper
 *    binary on a model named by WHISPER_MODEL_PATH, so it skips itself on a
 *    machine without both.
 *
 *  - Everything the wrapper does *around* the subprocess — locating the
 *    executable, validating the input, choosing per-binary flags, reading
 *    back the JSON — is tested with `shelljs.which` and `runCommand` mocked,
 *    and those tests run anywhere.
 */
import * as fs from 'fs';
import * as os from 'os';
import * as path from 'path';
import { fileURLToPath } from 'url';

import shell from 'shelljs';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';

import { transcribe } from '../../src/lib/faster-whisper';
import * as runCommandModule from '../../src/lib/run-command';

const __filename = fileURLToPath(import.meta.url);
const __dirname = path.dirname(__filename);

const validAudioFilePath = path.resolve(__dirname, '..', 'docs', 'speech-sample.wav');

/** The binaries the wrapper knows how to drive, in its own preference order. */
const WHISPER_EXECUTABLES = [
  'faster-whisper-xxl.exe',
  'faster-whisper-xxl',
  'whisper-cli.exe',
  'whisper-cli',
];

function installedWhisper(): string | undefined {
  return WHISPER_EXECUTABLES.find((exe) => shell.which(exe));
}

describe('transcribe (integration)', () => {
  it('transcribes a real audio file', async () => {
    const executable = installedWhisper();
    if (!executable) {
      console.warn('Skipping: no whisper executable on PATH.');
      return;
    }
    if (!fs.existsSync(validAudioFilePath)) {
      console.warn(`Skipping: ${validAudioFilePath} not found.`);
      return;
    }
    if (!process.env.WHISPER_MODEL_PATH && !executable.includes('faster-whisper')) {
      console.warn('Skipping: WHISPER_MODEL_PATH is not set.');
      return;
    }

    const jsonData = await transcribe(validAudioFilePath);
    const parsedData: string = jsonData.transcription
      ? (jsonData.transcription as Array<{ text: string }>).map((v) => v.text).join(' ')
      : jsonData.text;

    // Compare words only: recognisers differ on case, punctuation and hyphens.
    const words = (s: string) => s.toLowerCase().replace(/[^a-z0-9]+/g, ' ').trim();
    expect(words(parsedData)).toContain(words('this is a short recording for the speech to text test'));
  }, 300000);
});

describe('transcribe (wrapper behaviour)', () => {
  let tmp: string;

  beforeEach(() => {
    tmp = fs.mkdtempSync(path.join(os.tmpdir(), 'whisper-test-'));
  });

  afterEach(() => {
    vi.restoreAllMocks();
    fs.rmSync(tmp, { recursive: true, force: true });
  });

  /**
   * Pretend `exe` is installed and have the command write the JSON the real
   * binary would leave behind, so the wrapper's own logic is exercised.
   */
  function stubWhisper(exe: string, payload: unknown, exitCode = 0): { commands: string[][] } {
    const commands: string[][] = [];
    vi.spyOn(shell, 'which').mockImplementation(
      ((name: string) => (name === exe ? ({ toString: () => `/usr/bin/${exe}` } as never) : null)) as never,
    );
    vi.spyOn(runCommandModule, 'runCommand').mockImplementation(async ({ command, args = [] }) => {
      commands.push([command, ...args]);
      if (exitCode === 0) {
        // whisper-cli takes `-of <dir>/<basename>` and appends .json; faster-whisper takes `-o <dir>`.
        const ofIndex = args.indexOf('-of');
        const target = ofIndex !== -1 ? `${args[ofIndex + 1]}.json` : path.join(args[args.indexOf('-o') + 1], 'sample.json');
        fs.writeFileSync(target, JSON.stringify(payload));
      }
      const empty = { text: '', truncated: false, length: 0 };
      return { exitCode, signal: null, stdout: empty, stderr: empty, stoppedBy: null, elapsedMs: 1 };
    });
    return { commands };
  }

  function sampleAudio(name = 'sample.wav'): string {
    const file = path.join(tmp, name);
    fs.writeFileSync(file, 'not really audio');
    return file;
  }

  it('reports clearly when no whisper executable is installed', async () => {
    vi.spyOn(shell, 'which').mockReturnValue(null as never);
    await expect(transcribe(sampleAudio())).rejects.toThrow(/Could not find any of the following/);
  });

  it('refuses a file that does not exist', async () => {
    stubWhisper('whisper-cli', { text: 'unused' });
    await expect(transcribe(path.join(tmp, 'absent.wav'), { modelPath: '/models/m.bin' })).rejects.toThrow(/File does not exist/);
  });

  it('asks for a model for whisper-cli rather than guessing a path', async () => {
    stubWhisper('whisper-cli', { text: 'unused' });
    const saved = process.env.WHISPER_MODEL_PATH;
    delete process.env.WHISPER_MODEL_PATH;
    try {
      await expect(transcribe(sampleAudio())).rejects.toThrow(/WHISPER_MODEL_PATH/);
    } finally {
      if (saved !== undefined) process.env.WHISPER_MODEL_PATH = saved;
    }
  });

  it('parses whisper-cli output, which nests segments under `transcription`', async () => {
    const { commands } = stubWhisper('whisper-cli', {
      transcription: [{ text: 'hello ' }, { text: 'world' }],
    });

    const result = await transcribe(sampleAudio(), { modelPath: '/models/m.bin' });

    expect(result.transcription).toHaveLength(2);
    // whisper-cli needs -oj/-of; the faster-whisper flags would be rejected.
    expect(commands[0]).toContain('-oj');
    expect(commands[0]).toContain('-of');
    expect(commands[0]).toContain('/models/m.bin');
    expect(commands[0]).not.toContain('--beep-off');
  });

  it('parses faster-whisper output, which returns a flat `text`', async () => {
    const { commands } = stubWhisper('faster-whisper-xxl', { text: 'hello world' });

    const result = await transcribe(sampleAudio());

    expect(result.text).toBe('hello world');
    // faster-whisper takes a different flag set entirely.
    expect(commands[0]).toContain('--beep-off');
    expect(commands[0].join(' ')).toContain('-f json');
    expect(commands[0]).not.toContain('-oj');
  });

  it('passes an audio path with spaces and shell characters as one argument', async () => {
    const { commands } = stubWhisper('faster-whisper-xxl', { text: 'ok' });
    const audio = sampleAudio('my $(rm -rf x); clip.wav');
    await expect(transcribe(audio)).rejects.toThrow(); // the stub writes sample.json, not this clip's name
    expect(commands[0].at(-1)).toBe(audio);
  });

  it('surfaces a non-zero exit code instead of returning empty output', async () => {
    stubWhisper('whisper-cli', null, 3);
    await expect(transcribe(sampleAudio(), { modelPath: '/models/m.bin' })).rejects.toThrow(/Exit code: 3/);
  });

  it('cleans up its temporary directory on success and on failure', async () => {
    const before = fs.readdirSync(os.tmpdir()).filter((d) => d.startsWith('whisper-')).length;

    stubWhisper('whisper-cli', { transcription: [{ text: 'ok' }] });
    await transcribe(sampleAudio(), { modelPath: '/models/m.bin' });

    stubWhisper('whisper-cli', null, 1);
    await expect(transcribe(sampleAudio(), { modelPath: '/models/m.bin' })).rejects.toThrow();

    const after = fs.readdirSync(os.tmpdir()).filter((d) => d.startsWith('whisper-')).length;
    expect(after).toBe(before);
  });
});
