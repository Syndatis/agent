/**
 * Tests for the faster-whisper / whisper-cli wrapper.
 *
 * Two layers, deliberately separated:
 *
 *  - The real transcription is an INTEGRATION test. It shells out to a
 *    whisper binary and reads a multi-gigabyte model from a hardcoded path,
 *    so it can only run on a machine where those exist. It skips itself
 *    otherwise — the file already did this for a missing audio fixture, but
 *    not for the missing executable, so it failed rather than skipping on
 *    any machine without whisper installed.
 *
 *  - Everything the wrapper does *around* the subprocess — locating the
 *    executable, validating the input, choosing per-binary flags, reading
 *    back the JSON — is pure enough to test with `shelljs` mocked, and
 *    those tests run anywhere.
 */
import * as fs from 'fs';
import * as os from 'os';
import * as path from 'path';
import { fileURLToPath } from 'url';

import shell from 'shelljs';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';

import { transcribe } from '../../src/lib/faster-whisper';

const __filename = fileURLToPath(import.meta.url);
const __dirname = path.dirname(__filename);

const validAudioFilePath = path.resolve(__dirname, '..', 'docs', 'reptilianie.wav');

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

    const jsonData = transcribe(validAudioFilePath);
    const parsedData: string = jsonData.transcription
      ? (jsonData.transcription as Array<{ text: string }>).map((v) => v.text).join(' ')
      : jsonData.text;

    expect(parsedData).toContain(
      'Przybyłem dzisiaj tutaj do Was, aby przejąć kontrolę nad Waszymi mózgami',
    );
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
   * Pretend `exe` is installed and have `shell.exec` write the JSON the real
   * binary would leave behind, so the wrapper's own logic is exercised.
   */
  function stubWhisper(exe: string, payload: unknown, exitCode = 0): { commands: string[] } {
    const commands: string[] = [];
    vi.spyOn(shell, 'which').mockImplementation(
      ((name: string) => (name === exe ? ({ toString: () => `/usr/bin/${exe}` } as never) : null)) as never,
    );
    vi.spyOn(shell, 'exec').mockImplementation(((commandline: string) => {
      commands.push(commandline);
      if (exitCode === 0) {
        // Write where the real binary would, derived from the flags the
        // wrapper just built: whisper-cli takes `-of <dir>/<basename>` and
        // appends .json; faster-whisper takes `-o <dir>`.
        const args = commandline.split(' ');
        const ofIndex = args.indexOf('-of');
        const oIndex = args.indexOf('-o');
        const target =
          ofIndex !== -1
            ? `${args[ofIndex + 1]}.json`
            : path.join(args[oIndex + 1], 'sample.json');
        fs.writeFileSync(target, JSON.stringify(payload));
      }
      return { code: exitCode, stdout: '', stderr: '' } as never;
    }) as never);
    return { commands };
  }

  function sampleAudio(): string {
    const file = path.join(tmp, 'sample.wav');
    fs.writeFileSync(file, 'not really audio');
    return file;
  }

  it('reports clearly when no whisper executable is installed', () => {
    vi.spyOn(shell, 'which').mockReturnValue(null as never);
    expect(() => transcribe(sampleAudio())).toThrow(/Could not find any of the following/);
  });

  it('refuses a file that does not exist', () => {
    stubWhisper('whisper-cli', { text: 'unused' });
    expect(() => transcribe(path.join(tmp, 'absent.wav'))).toThrow(/File does not exist/);
  });

  it('parses whisper-cli output, which nests segments under `transcription`', () => {
    const { commands } = stubWhisper('whisper-cli', {
      transcription: [{ text: 'hello ' }, { text: 'world' }],
    });

    const result = transcribe(sampleAudio());

    expect(result.transcription).toHaveLength(2);
    // whisper-cli needs -oj/-of; the faster-whisper flags would be rejected.
    expect(commands[0]).toContain('-oj');
    expect(commands[0]).toContain('-of');
    expect(commands[0]).not.toContain('--beep-off');
  });

  it('parses faster-whisper output, which returns a flat `text`', () => {
    const { commands } = stubWhisper('faster-whisper-xxl', { text: 'hello world' });

    const result = transcribe(sampleAudio());

    expect(result.text).toBe('hello world');
    // faster-whisper takes a different flag set entirely.
    expect(commands[0]).toContain('--beep-off');
    expect(commands[0]).toContain('-f json');
    expect(commands[0]).not.toContain('-oj');
  });

  it('surfaces a non-zero exit code instead of returning empty output', () => {
    stubWhisper('whisper-cli', null, 3);
    expect(() => transcribe(sampleAudio())).toThrow(/Exit code: 3/);
  });

  it('cleans up its temporary directory on success and on failure', () => {
    const before = fs.readdirSync(os.tmpdir()).filter((d) => d.startsWith('whisper')).length;

    stubWhisper('whisper-cli', { transcription: [{ text: 'ok' }] });
    transcribe(sampleAudio());

    stubWhisper('whisper-cli', null, 1);
    expect(() => transcribe(sampleAudio())).toThrow();

    const after = fs.readdirSync(os.tmpdir()).filter((d) => d.startsWith('whisper')).length;
    expect(after).toBe(before);
  });
});
