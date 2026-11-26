import * as fs from 'fs';
import * as path from 'path';

import { FileService } from './FileService.js';
import { ensurePrivateDirectory, writePrivateFileSync } from './secure-files.js';

/**
 * Centralized reader for the syndatis-wide ~/.synagent/.env file.
 *
 * Canonical keys understood by the rest of the codebase:
 *  - DEFAULT_CONNECTION_ID  — the starred default: new chats start on it
 *    (it may be a Claude Code or Codex connection)
 *  - DEFAULT_NATIVE_CONNECTION_ID — the default native (text) connection:
 *    workflows, personas and one-shot requests run on it
 *    (`ConnectionService.resolveDefaultNative`)
 *  - TEST_CONNECTION_ID     — integration-test executor
 *  - TEST_TIMEOUT           — integration-test timeout in ms
 *  - PROJECT_ROOT           — default project directory pre-filled in the
 *    chat launcher (every chat operates within a project directory)
 *  - MISTRAL_API_KEY       — the key a Mistral executor falls back to when
 *    its connection has none. The other providers' fallback keys
 *    (OPENAI_API_KEY, ANTHROPIC_API_KEY, GEMINI_API_KEY) are read from
 *    process.env only; nothing copies this file into process.env.
 *
 * The file is parsed on demand (not cached) so edits pick up without a
 * process restart. `get` prefers the file's value over process.env.
 */
export class EnvService {
  /**
   * Read the ~/.synagent/.env file and return a plain key→value map.
   * Missing file or parse errors return an empty map — callers fall
   * back to process.env.
   */
  static readEnvFile(): Record<string, string> {
    const envPath = path.join(FileService.getSynagentDir(), '.env');
    if (!fs.existsSync(envPath)) return {};

    try {
      const content = fs.readFileSync(envPath, 'utf-8');
      const out: Record<string, string> = {};
      for (const rawLine of content.split('\n')) {
        const line = rawLine.trim();
        if (!line || line.startsWith('#')) continue;
        const eq = line.indexOf('=');
        if (eq < 0) continue;
        const key = line.substring(0, eq).trim();
        const raw = line.substring(eq + 1).trim();
        const value = raw.replace(/^["']|["']$/g, '');
        if (key) out[key] = value;
      }
      return out;
    } catch (err) {
      console.error(`[EnvService] Failed to parse ${envPath}:`, err);
      return {};
    }
  }

  /**
   * Get a single env value: ~/.synagent/.env takes precedence over
   * process.env so explicit user configuration always wins.
   */
  static get(key: string): string | undefined {
    const fromFile = this.readEnvFile()[key];
    if (fromFile !== undefined && fromFile !== '') return fromFile;
    const fromProc = process.env[key];
    if (fromProc !== undefined && fromProc !== '') return fromProc;
    return undefined;
  }

  /** True iff the key has a non-empty value in the env file OR process.env. */
  static has(key: string): boolean {
    return this.get(key) !== undefined;
  }

  /**
   * Write (or update, or with `value === null` remove) a single key in
   * ~/.synagent/.env, preserving all other lines including comments and
   * blank lines. Creates the file (and directory) if it doesn't exist.
   * Values containing whitespace are double-quoted. Because `get`/`readEnvFile`
   * parse on demand, the change is visible immediately without a restart.
   */
  static set(key: string, value: string | null): void {
    const dir = FileService.getSynagentDir();
    const envPath = path.join(dir, '.env');
    let lines: string[] = [];
    if (fs.existsSync(envPath)) {
      lines = fs.readFileSync(envPath, 'utf-8').split('\n');
    } else {
      ensurePrivateDirectory(dir);
    }

    const rendered =
      value === null
        ? null
        : `${key}=${/\s/.test(value) ? `"${value}"` : value}`;

    let replaced = false;
    const out: string[] = [];
    for (const rawLine of lines) {
      const trimmed = rawLine.trim();
      const isThisKey =
        trimmed && !trimmed.startsWith('#') && trimmed.substring(0, trimmed.indexOf('=')).trim() === key;
      if (isThisKey) {
        if (rendered !== null && !replaced) {
          out.push(rendered);
          replaced = true;
        }
        // when removing (rendered === null) or already replaced, drop the line
        continue;
      }
      out.push(rawLine);
    }
    if (rendered !== null && !replaced) {
      // Append (avoid a leading blank line on a fresh file).
      if (out.length > 0 && out[out.length - 1].trim() !== '') out.push('');
      out.push(rendered);
    }

    // Collapse a trailing run of blank lines to a single newline.
    let content = out.join('\n').replace(/\n+$/, '\n');
    if (!content.endsWith('\n')) content += '\n';
    writePrivateFileSync(envPath, content);
  }
}

export default EnvService;
