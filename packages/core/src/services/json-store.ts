import * as fs from 'node:fs';
import * as path from 'node:path';

import { writeFileAtomic, writeFileAtomicSync } from '../lib/atomic-write.js';

/** What a store's JSON file holds: nothing yet, a parsed value, or something that cannot be read. */
export type JsonFileRead =
  | { state: 'missing' }
  | { state: 'ok'; value: unknown; mtimeMs: number; size: number }
  | { state: 'damaged'; error: Error };

export function readJsonFileSync(file: string): JsonFileRead {
  let stat: fs.Stats;
  try {
    stat = fs.statSync(file);
  } catch (error) {
    if ((error as NodeJS.ErrnoException).code === 'ENOENT') return { state: 'missing' };
    return { state: 'damaged', error: asError(error) };
  }
  try {
    return { state: 'ok', value: parseStore(fs.readFileSync(file, 'utf8')), mtimeMs: stat.mtimeMs, size: stat.size };
  } catch (error) {
    if ((error as NodeJS.ErrnoException).code === 'ENOENT') return { state: 'missing' };
    return { state: 'damaged', error: asError(error) };
  }
}

export async function readJsonFile(file: string): Promise<JsonFileRead> {
  let stat: fs.Stats;
  try {
    stat = await fs.promises.stat(file);
  } catch (error) {
    if ((error as NodeJS.ErrnoException).code === 'ENOENT') return { state: 'missing' };
    return { state: 'damaged', error: asError(error) };
  }
  try {
    return {
      state: 'ok',
      value: parseStore(await fs.promises.readFile(file, 'utf8')),
      mtimeMs: stat.mtimeMs,
      size: stat.size,
    };
  } catch (error) {
    if ((error as NodeJS.ErrnoException).code === 'ENOENT') return { state: 'missing' };
    return { state: 'damaged', error: asError(error) };
  }
}

/**
 * The refusal a store gives instead of writing over a file it could not
 * read: writing would replace whatever the user has in it.
 */
export function damagedStoreError(file: string, error: Error, action = 'saving'): Error {
  const what = error instanceof SyntaxError ? 'is not valid JSON' : 'could not be read';
  return new Error(`${file} ${what} (${error.message}); fix or move it before ${action}.`);
}

/**
 * A small JSON file a store reads often and writes whole: re-read whenever
 * its mtime or size changes (so a hand edit is picked up), written
 * atomically. A file that exists but does not parse refuses every write;
 * readers get the last good contents, or the empty value when the store
 * says `damagedReadsEmpty`.
 */
export class JsonFileStore<T> {
  private cache: { mtimeMs: number; size: number; data: T } | null = null;
  private lastGood: T | null = null;

  constructor(
    readonly filePath: string,
    private readonly options: {
      /** Turns whatever parsed (undefined for a missing file) into a usable value. */
      normalise: (raw: unknown) => T;
      /** Deep copy, so callers can change what they get. */
      clone: (data: T) => T;
      /** File mode of a write (default 0600). */
      mode?: number;
      /** How a write is named in the refusal ("changing rules"). */
      action?: string;
      /** Readers of a damaged file get the empty value rather than the last good contents. */
      damagedReadsEmpty?: boolean;
    },
  ) {}

  /** The contents as they are now; never throws. */
  read(): T {
    return this.options.clone(this.current().data);
  }

  /** The contents to change and write back; throws when the file cannot be read. */
  readForWrite(): T {
    const current = this.current();
    if (current.error) throw damagedStoreError(this.filePath, current.error, this.options.action);
    return this.options.clone(current.data);
  }

  write(data: T): void {
    const current = this.current();
    if (current.error) throw damagedStoreError(this.filePath, current.error, this.options.action);
    fs.mkdirSync(path.dirname(this.filePath), { recursive: true });
    writeFileAtomicSync(this.filePath, `${JSON.stringify(data, null, 2)}\n`, { mode: this.options.mode ?? 0o600 });
    const stat = fs.statSync(this.filePath);
    const copy = this.options.clone(data);
    this.cache = { mtimeMs: stat.mtimeMs, size: stat.size, data: copy };
    this.lastGood = copy;
  }

  private current(): { data: T; error?: Error } {
    let stat: fs.Stats | null = null;
    try {
      stat = fs.statSync(this.filePath);
    } catch (error) {
      if ((error as NodeJS.ErrnoException).code !== 'ENOENT') {
        return { data: this.fallback(), error: asError(error) };
      }
    }
    if (!stat) {
      this.cache = null;
      return { data: this.options.normalise(undefined) };
    }
    if (this.cache && this.cache.mtimeMs === stat.mtimeMs && this.cache.size === stat.size) {
      return { data: this.cache.data };
    }
    const read = readJsonFileSync(this.filePath);
    if (read.state === 'damaged') {
      return { data: this.fallback(), error: read.error };
    }
    const data = this.options.normalise(read.state === 'ok' ? read.value : undefined);
    if (read.state === 'ok') this.cache = { mtimeMs: read.mtimeMs, size: read.size, data };
    this.lastGood = data;
    return { data };
  }

  private fallback(): T {
    if (this.options.damagedReadsEmpty || !this.lastGood) return this.options.normalise(undefined);
    return this.lastGood;
  }
}

/** Write a store's JSON file atomically (0600 unless told otherwise), creating its folder. */
export async function writeJsonFile(file: string, value: unknown, mode = 0o600): Promise<void> {
  await fs.promises.mkdir(path.dirname(file), { recursive: true });
  await writeFileAtomic(file, `${JSON.stringify(value, null, 2)}\n`, { mode });
}

/** A blank file holds nothing to lose, so it reads like a missing one. */
function parseStore(text: string): unknown {
  return text.trim() === '' ? undefined : JSON.parse(text);
}

function asError(error: unknown): Error {
  return error instanceof Error ? error : new Error(String(error));
}
