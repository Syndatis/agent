import * as fsSync from 'fs';
import * as fs from 'fs/promises';
import * as path from 'path';
import { createInterface } from 'readline';
import { StringDecoder } from 'string_decoder';

import type { Tool } from '../../../classes/LLMExecutor.js';
import { searchInWorker } from '../../../lib/regex-search.js';
import { getToolAbortSignal } from '../../../lib/tool-abort.js';
import {
  changeWorkingDirectory, getEffectiveWorkingDirectory, getExplicitWorkingDirectory, switchableDirectories, workingDirectoryCovers,
} from '../../../lib/working-directory.js';
import { READ_TOOL_MAX_BYTES } from '../../../services/LongOutputStore.js';
import { resolveInsideRoot } from '../../../services/path-confinement.js';
import type { NativePlugin } from '../../types.js';
import { toolFailure as fail, toolSuccess as succeed } from '../tool-response.js';

const MAX_LINE_RANGE_LINES = 5000;
/** Lines read when only start_line is given. */
const OPEN_RANGE_LINES = 400;
const DEFAULT_MAX_GLOB_RESULTS = 1000;
/**
 * Widest character window fs_read returns, and the default when only
 * `start_char` is given: it survives inline once JSON-escaped in the result.
 */
const MAX_CHAR_WINDOW = 20_000;
/** A character window decodes from the start of the file, so the file is bounded. */
const MAX_CHAR_SCAN_BYTES = 256 * 1024 * 1024;
/** How many regex-match contexts fs_search returns by default. */
const DEFAULT_MAX_SEARCH_MATCHES = 50;
/** Default surrounding-context lines per fs_search hit. */
const DEFAULT_SEARCH_CONTEXT_LINES = 3;
/** Default cap on matches returned by fs_grep across files. */
const DEFAULT_MAX_GREP_MATCHES = 100;
/** Default cap on files inspected by fs_grep. */
const DEFAULT_MAX_GREP_FILES = 2_000;
/** Skip files larger than 2 MiB during recursive fs_grep sweeps. */
const MAX_GREP_FILE_BYTES = 2 * 1024 * 1024;
/** Directories skipped by default during recursive fs_grep walks. */
const DEFAULT_GREP_SKIP_DIRS = new Set([
  '.git', 'node_modules', 'dist', 'target', '.turbo', 'coverage', '__pycache__', '.venv',
]);
/**
 * fs_write refuses to replace an existing file of at least this size with
 * content under SHRINK_GUARD_RATIO of it, unless `allow_shrink` is set: a
 * whole-file rewrite from a partial read deletes everything that was not read.
 */
const SHRINK_GUARD_MIN_BYTES = 4 * 1024;
const SHRINK_GUARD_RATIO = 0.5;

async function scanLines(
  file: string,
  range?: { start: number; end: number },
): Promise<{ totalLines: number; selected: string[] }> {
  const reader = createInterface({
    input: fsSync.createReadStream(file, { encoding: 'utf-8' }),
    crlfDelay: Infinity,
  });
  const selected: string[] = [];
  let totalLines = 0;
  for await (const line of reader) {
    totalLines++;
    if (range && totalLines >= range.start && totalLines <= range.end) {
      selected.push(line);
    }
  }
  return { totalLines, selected };
}

const isHighSurrogate = (code: number) => code >= 0xd800 && code <= 0xdbff;
const isLowSurrogate = (code: number) => code >= 0xdc00 && code <= 0xdfff;

/**
 * An offset that falls between the two halves of a surrogate pair, moved back
 * to the pair's start. Both ends of a window snap the same way, so windows
 * stepped by their size neither lose nor repeat a character.
 */
function snapToCodePoint(text: string, offset: number): number {
  return offset > 0 && offset < text.length &&
    isLowSurrogate(text.charCodeAt(offset)) && isHighSurrogate(text.charCodeAt(offset - 1))
    ? offset - 1
    : offset;
}

/** Stream one UTF-16 window while counting the file or selected line. */
async function readCharWindow(
  file: string,
  start: number,
  maxChars: number,
  selectedLine?: number,
): Promise<{ totalChars: number; totalLines: number; start: number; end: number; content: string }> {
  const decoder = new StringDecoder('utf8');
  const parts: string[] = [];
  let consumed = 0;
  let scannedBytes = 0;
  let from = start;
  let to = start + maxChars;
  let located = false;
  const take = (text: string) => {
    const lo = consumed;
    const hi = lo + text.length;
    if (!located && start >= lo && start < hi) {
      from = lo + snapToCodePoint(text, start - lo);
      const width = isHighSurrogate(text.charCodeAt(from - lo)) ? 2 : 1;
      to = from + Math.max(maxChars, width);
      located = true;
    }
    if (to >= lo && to < hi) to = lo + snapToCodePoint(text, to - lo);
    if (from < hi && to > lo && from < to) parts.push(text.slice(Math.max(from, lo) - lo, Math.min(to, hi) - lo));
    consumed = hi;
  };
  let lineNumber = 1;
  let totalLines = 0;
  let skipLF = false;
  const decode = (text: string) => {
    if (!text) return;
    if (selectedLine === undefined) { take(text); return; }
    if (skipLF && text.startsWith('\n')) text = text.slice(1);
    if (!text) { skipLF = false; return; }
    skipLF = text.endsWith('\r');
    let offset = 0;
    for (const match of text.matchAll(/\r\n|\r|\n/g)) {
      if (lineNumber === selectedLine) take(text.slice(offset, match.index));
      totalLines = lineNumber++;
      offset = match.index + match[0].length;
    }
    if (offset < text.length) {
      if (lineNumber === selectedLine) take(text.slice(offset));
      totalLines = lineNumber;
    }
  };
  for await (const chunk of fsSync.createReadStream(file)) {
    scannedBytes += (chunk as Buffer).length;
    if (scannedBytes > MAX_CHAR_SCAN_BYTES) throw new Error('Character window scan exceeded the 256 MiB limit; use shell_exec.');
    decode(decoder.write(chunk as Buffer));
  }
  decode(decoder.end());
  const first = Math.min(from, consumed);
  return { totalChars: consumed, totalLines, start: first, end: Math.max(first, Math.min(to, consumed)), content: parts.join('') };
}

/**
 * `p` resolved against the run's working directory, or an error when it
 * lies outside it, lexically or through a symlink. Every native tool that
 * reads or copies a path the model names goes through this. Relative paths
 * resolve against the run's working directory (set by StateMachineAgent via
 * runWithWorkingDirectory), not the server's own cwd; outside any run that
 * is process.cwd().
 */
function resolveInWorkingDirectory(p: string): string {
  return resolveInsideRoot(getEffectiveWorkingDirectory(), p, {
    outside: `Path is outside the project working directory: ${p}`,
    symlink: `Path escapes the project working directory through a symlink: ${p}`,
  });
}

/**
 * The `source` of a copy (deliverable_publish, artifact_write) resolved
 * inside the working directory, as the file tools confine paths, or an
 * error. A copy is served by a link, so it must not reach a file the run
 * could not read. The source itself must not be a symlink.
 */
export async function resolveCopySource(source: string): Promise<string | { error: string }> {
  let from: string;
  try {
    from = resolveInWorkingDirectory(source);
  } catch (err) {
    return { error: `\`source\` must be inside the working directory: ${err instanceof Error ? err.message : String(err)}` };
  }
  const stat = await fs.lstat(from).catch(() => null);
  if (!stat) return { error: `\`source\` "${source}" does not exist.` };
  if (stat.isSymbolicLink()) return { error: `\`source\` "${source}" is a symlink; name the file or folder it points to.` };
  return from;
}

/**
 * How many of a path's parent directories do not exist yet.
 *
 * A write that has to invent several nested directories is usually a mistyped
 * path, not a deliberate new tree: `.work/project/src/a.ts` meant as
 * `/work/project/src/a.ts` resolves deep inside the working directory, reports
 * `ok: true`, and the agent then cannot find the file it has just written.
 */
async function missingParentDepth(resolved: string): Promise<number> {
  let dir = path.dirname(resolved);
  let missing = 0;
  while (dir !== path.dirname(dir)) {
    try {
      await fs.access(dir);
      return missing;
    } catch {
      missing++;
      dir = path.dirname(dir);
    }
  }
  return missing;
}

function createReadTool(): Tool {
  return {
    name: 'fs_read',
    readOnly: true,
    description:
      `Read a file from disk. Three modes:\n` +
      `  • Full-file: omit start_line/end_line. The whole file is returned but only up to ${READ_TOOL_MAX_BYTES} bytes; files larger than that fail with the total line count so you can ask for a window.\n` +
      `  • Line-range: pass start_line and end_line (1-indexed, inclusive). Always works regardless of file size — use this for big files. start_line alone reads ${OPEN_RANGE_LINES} lines from there; end_line alone reads from line 1. A result that stops before the end names next_start_line.\n` +
      `  • Character window: pass start_char (and max_chars, at most ${MAX_CHAR_WINDOW}) for characters of the whole file, or with start_line = end_line for characters of that ONE line — the way to read a line too long to return whole (a minified file, a one-line JSON value). Offsets count UTF-16 units, as String#slice and fs_search's column do; the result names total_chars (or line_chars) and next_start_char. Continue at next_start_char; boundaries keep emoji whole (a one-unit window may return two units).\n` +
      `To find content within a file use fs_search; to find files by name use fs_glob. Reading a 50K-line file end-to-end is almost never the right tool.`,
    parameters: [
      { name: 'path', type: 'string', description: 'Absolute or working-directory-relative file path', required: true },
      {
        name: 'start_line',
        type: 'number',
        description:
          `1-indexed first line to include (inclusive). Alone, reads ${OPEN_RANGE_LINES} lines from here.`,
        required: false,
      },
      {
        name: 'end_line',
        type: 'number',
        description:
          '1-indexed last line to include (inclusive). Alone, reads from line 1.',
        required: false,
      },
      {
        name: 'start_char',
        type: 'number',
        description:
          '0-based first character of a character window (UTF-16 units). Alone: within the whole file; with start_line = end_line: within that line.',
        required: false,
      },
      {
        name: 'max_chars',
        type: 'number',
        description: `Size of the character window (default and maximum ${MAX_CHAR_WINDOW}).`,
        required: false,
      },
      {
        name: 'max_bytes',
        type: 'number',
        description: `Cap for the full-file mode (default ${READ_TOOL_MAX_BYTES}). Ignored in line-range mode.`,
        required: false,
      },
      {
        name: 'encoding',
        type: 'string',
        description: 'Text encoding (default utf-8). Use "base64" for binary files.',
        required: false,
      },
    ],
    executor: async (args: Record<string, unknown>) => {
      const target = String(args.path ?? '').trim();
      if (!target) return fail('"path" is required');
      const startLine = typeof args.start_line === 'number' && args.start_line > 0
        ? Math.floor(args.start_line)
        : undefined;
      const endLine = typeof args.end_line === 'number' && args.end_line > 0
        ? Math.floor(args.end_line)
        : undefined;
      const maxBytes =
        typeof args.max_bytes === 'number' && args.max_bytes > 0
          ? Math.min(args.max_bytes, READ_TOOL_MAX_BYTES)
          : READ_TOOL_MAX_BYTES;
      const encoding = (typeof args.encoding === 'string' ? args.encoding : 'utf-8') as BufferEncoding;
      const charWindow = args.start_char !== undefined || args.max_chars !== undefined;

      try {
        const resolved = resolveInWorkingDirectory(target);
        const stat = await fs.stat(resolved);
        if (!stat.isFile()) return fail(`Not a regular file: ${resolved}`);

        if (charWindow) {
          const startChar = args.start_char ?? 0;
          const maxChars = args.max_chars ?? MAX_CHAR_WINDOW;
          if (typeof startChar !== 'number' || !Number.isSafeInteger(startChar) || startChar < 0) {
            return fail('start_char must be a whole number >= 0.');
          }
          if (typeof maxChars !== 'number' || !Number.isSafeInteger(maxChars) || maxChars < 1) {
            return fail('max_chars must be a whole number >= 1.');
          }
          if (maxChars > MAX_CHAR_WINDOW) {
            return fail(`max_chars is capped at ${MAX_CHAR_WINDOW.toLocaleString()}; read a longer stretch in several windows.`);
          }
          if (encoding !== 'utf-8' && encoding !== 'utf8') return fail('A character window reads UTF-8 text only.');
          if (stat.size > MAX_CHAR_SCAN_BYTES) {
            return fail(
              `A character window decodes the file from its start, and this one is ${stat.size.toLocaleString()} bytes ` +
              `(limit ${MAX_CHAR_SCAN_BYTES.toLocaleString()}); use line ranges or shell_exec.`,
            );
          }
          if (args.start_line !== undefined || args.end_line !== undefined) {
            if (!Number.isSafeInteger(args.start_line) || (args.start_line as number) < 1 || args.start_line !== args.end_line) {
              return fail('A character window covers the whole file, or ONE line: pass start_line and end_line equal, as positive whole numbers.');
            }
            const window = await readCharWindow(resolved, startChar, maxChars, startLine);
            if (startLine! > window.totalLines) return fail(`Line ${startLine} is past the end of the file (${window.totalLines.toLocaleString()} lines).`);
            return succeed({
              path: resolved,
              size: stat.size,
              total_lines: window.totalLines,
              line: startLine,
              line_chars: window.totalChars,
              start_char: window.start,
              end_char: window.end,
              ...(window.end < window.totalChars ? { next_start_char: window.end } : {}),
              content: window.content,
              mode: 'char_window',
            });
          }
          const window = await readCharWindow(resolved, startChar, maxChars);
          return succeed({
            path: resolved,
            size: stat.size,
            total_chars: window.totalChars,
            start_char: window.start,
            end_char: window.end,
            ...(window.end < window.totalChars ? { next_start_char: window.end } : {}),
            content: window.content,
            mode: 'char_window',
          });
        }

        // Line-range mode wins when *either* bound is set so a single
        // misspelled param still lands the LLM in the safer code path. A
        // missing bound is filled in: a model refused for sending start_line
        // alone tends to send the same call again and again.
        if (startLine !== undefined || endLine !== undefined) {
          const first = startLine ?? 1;
          const last = endLine ?? first + OPEN_RANGE_LINES - 1;
          if (last < first) {
            return fail(`end_line (${last}) must be >= start_line (${first}).`);
          }
          if (last - first + 1 > MAX_LINE_RANGE_LINES) {
            return fail(
              `Line ranges are capped at ${MAX_LINE_RANGE_LINES.toLocaleString()} lines; request a smaller window.`,
            );
          }
          const { totalLines, selected } = await scanLines(resolved, {
            start: first,
            end: last,
          });
          const lo = totalLines === 0 ? first : Math.min(first, totalLines);
          const hi = totalLines === 0 ? first - 1 : Math.min(last, totalLines);
          return succeed({
            path: resolved,
            size: stat.size,
            total_lines: totalLines,
            start_line: lo,
            end_line: hi,
            ...(hi < totalLines ? { next_start_line: hi + 1 } : {}),
            line_count: selected.length,
            content: selected.join('\n'),
            mode: 'line_range',
          });
        }

        // Full-file mode: refuse big files outright so the LLM has to
        // either pass a line range or fall back to fs_search.
        if (stat.size > maxBytes) {
          const { totalLines } = await scanLines(resolved);
          return fail(
            `File is too large for a full read (${stat.size.toLocaleString()} bytes > ${maxBytes.toLocaleString()} byte cap). ` +
            `Re-call with start_line / end_line (file has ${totalLines.toLocaleString()} lines), ` +
            `or use fs_search to find the section you need.`,
            {
              path: resolved,
              size: stat.size,
              total_lines: totalLines,
              max_bytes: maxBytes,
            },
          );
        }

        const fh = await fs.open(resolved, 'r');
        try {
          const size = stat.size;
          const readSize = Math.min(size, maxBytes);
          const buffer = Buffer.alloc(readSize);
          await fh.read(buffer, 0, readSize, 0);
          const content =
            encoding === 'base64' ? buffer.toString('base64') : buffer.toString(encoding);
          return succeed({
            path: resolved,
            size,
            bytes_read: readSize,
            encoding,
            content,
            mode: 'full',
          });
        } finally {
          await fh.close();
        }
      } catch (err) {
        return fail(err instanceof Error ? err.message : String(err));
      }
    },
  };
}

const countLines = (text: string) => (text ? text.split('\n').length - (text.endsWith('\n') ? 1 : 0) : 0);

const kilobytes = (bytes: number) => `${(bytes / 1024).toFixed(1)} KB`;

/**
 * Why a write that would shrink an existing file to under half its size is
 * refused, or null when it is not: a whole-file rewrite from a partial read
 * silently deletes everything that was not read.
 */
async function shrinkRefusal(resolved: string, content: string): Promise<{ error: string; existingLines: number; newLines: number } | null> {
  let existing: fsSync.Stats;
  try {
    existing = await fs.stat(resolved);
  } catch {
    return null;
  }
  const bytes = Buffer.byteLength(content, 'utf-8');
  if (!existing.isFile() || existing.size < SHRINK_GUARD_MIN_BYTES || bytes >= existing.size * SHRINK_GUARD_RATIO) {
    return null;
  }
  const { totalLines } = await scanLines(resolved);
  const newLines = countLines(content);
  return {
    existingLines: totalLines,
    newLines,
    error:
      `Refused: '${resolved}' has ${totalLines} lines (${kilobytes(existing.size)}) and this content has ` +
      `${newLines} (${kilobytes(bytes)}), so the write would delete most of the file. A whole-file rewrite ` +
      `from a partial read loses everything that was not read. To change part of the file use fs_edit; to ` +
      `rewrite it, read it whole first. If removing the rest is intended, re-call fs_write with allow_shrink=true.`,
  };
}

function createWriteTool(): Tool {
  return {
    name: 'fs_write',
    description:
      'Create a new file or fully overwrite an existing one at the given path. Parent directories are NOT created unless create_dirs=true. Returns the bytes written. ' +
      'To change only PART of an existing file, use fs_edit instead of rewriting it. ' +
      'Replacing an existing file of 4 KB or more with content under half its size is refused unless allow_shrink=true.',
    parameters: [
      { name: 'path', type: 'string', description: 'Absolute or working-directory-relative file path', required: true },
      { name: 'content', type: 'string', description: 'File contents to write', required: true },
      {
        name: 'create_dirs',
        type: 'boolean',
        description:
          'Explicitly create missing parent directories (default false). Set this only after checking that the full path is intended.',
        required: false,
      },
      {
        name: 'allow_shrink',
        type: 'boolean',
        description:
          'Replace an existing file with content under half its size (default false). Set this only when deleting the rest of the file is intended, never to rewrite a file you have read only part of.',
        required: false,
      },
    ],
    executor: async (args: Record<string, unknown>) => {
      const target = String(args.path ?? '').trim();
      if (!target) return fail('"path" is required');
      const content = typeof args.content === 'string' ? args.content : String(args.content ?? '');
      const createDirs = args.create_dirs === true;
      try {
        const resolved = resolveInWorkingDirectory(target);
        if (args.allow_shrink !== true) {
          const refusal = await shrinkRefusal(resolved, content);
          if (refusal) {
            return fail(refusal.error, {
              path: resolved,
              existing_lines: refusal.existingLines,
              new_lines: refusal.newLines,
            });
          }
        }
        // Measured BEFORE mkdir, since that is what makes them exist.
        const invented = createDirs ? await missingParentDepth(resolved) : 0;
        if (!createDirs) {
          try {
            await fs.access(path.dirname(resolved));
          } catch {
            return fail(
              `Parent directory does not exist for '${resolved}'. Re-check the path; if it is intentional, re-call fs_write with create_dirs=true.`,
              { path: resolved },
            );
          }
        }
        if (createDirs) {
          await fs.mkdir(path.dirname(resolved), { recursive: true });
        }
        await fs.writeFile(resolved, content, 'utf-8');
        return succeed({
          path: resolved,
          bytes_written: Buffer.byteLength(content, 'utf-8'),
          // Explicit opt-in prevents the accidental write in the usual case.
          // Keep a diagnostic for opt-in writes so the resolved target is
          // still prominent in the model's context.
          ...(invented >= 1
            ? {
                warning:
                  `This write created ${invented} new nested directories, which usually means ` +
                  `the path is not the one you intended. It was written to '${resolved}'` +
                  (path.isAbsolute(target)
                    ? '.'
                    : `, resolved from the relative path '${target}' against the working ` +
                      `directory '${getEffectiveWorkingDirectory()}'. If you meant an absolute ` +
                      `path, pass one beginning with '/'.`),
              }
            : {}),
        });
      } catch (err) {
        return fail(err instanceof Error ? err.message : String(err));
      }
    },
  };
}

function createEditTool(): Tool {
  return {
    name: 'fs_edit',
    description:
      'Replace an exact substring in an existing file (partial edit). By default old_string must occur exactly once; set replace_all=true to replace every occurrence. Returns the number of replacements made. ' +
      'To create or fully rewrite a file use fs_write.',
    parameters: [
      { name: 'path', type: 'string', description: 'Absolute or working-directory-relative file path', required: true },
      { name: 'old_string', type: 'string', description: 'Exact substring to replace', required: true },
      { name: 'new_string', type: 'string', description: 'Replacement substring', required: true },
      {
        name: 'replace_all',
        type: 'boolean',
        description: 'Replace every occurrence instead of failing when there are multiple matches (default false).',
        required: false,
      },
    ],
    executor: async (args: Record<string, unknown>) => {
      const target = String(args.path ?? '').trim();
      if (!target) return fail('"path" is required');
      const oldString = typeof args.old_string === 'string' ? args.old_string : '';
      const newString = typeof args.new_string === 'string' ? args.new_string : '';
      const replaceAll = args.replace_all === true;
      if (oldString.length === 0) return fail('"old_string" must be a non-empty string');
      try {
        const resolved = resolveInWorkingDirectory(target);
        const original = await fs.readFile(resolved, 'utf-8');
        let replaced = original;
        let count = 0;
        if (replaceAll) {
          // Use split/join to avoid regex-escape concerns
          const parts = original.split(oldString);
          count = parts.length - 1;
          if (count === 0) return fail(`"old_string" not found in ${resolved}`);
          replaced = parts.join(newString);
        } else {
          const first = original.indexOf(oldString);
          if (first === -1) return fail(`"old_string" not found in ${resolved}`);
          const second = original.indexOf(oldString, first + oldString.length);
          if (second !== -1) {
            return fail(
              `"old_string" matches ${original.split(oldString).length - 1} times in ${resolved} — pass more surrounding context, or set replace_all=true.`,
            );
          }
          replaced = original.slice(0, first) + newString + original.slice(first + oldString.length);
          count = 1;
        }
        await fs.writeFile(resolved, replaced, 'utf-8');
        return succeed({ path: resolved, replacements: count });
      } catch (err) {
        return fail(err instanceof Error ? err.message : String(err));
      }
    },
  };
}

/**
 * Anchor-aware regex parse. `pattern` may be either a bare regex body
 * or a `/.../flags` literal. Always uses 'g' so we can walk all matches,
 * and 'm' so `^`/`$` apply per line — the common case for file search.
 */
function compileSearchPattern(pattern: string): RegExp {
  const literal = /^\/(.+)\/([gimsuy]*)$/s.exec(pattern);
  let body: string;
  let flags: string;
  if (literal) {
    body = literal[1];
    flags = literal[2];
  } else {
    body = pattern;
    flags = '';
  }
  if (!flags.includes('g')) flags += 'g';
  if (!flags.includes('m')) flags += 'm';
  return new RegExp(body, flags);
}

/** fs_search refuses quadratic patterns (see `quadraticConstruct`) on files with a line this long. */
const LONG_SEARCH_LINE = 32_768;
/** A broad atom repeated this many times or more counts as a scan of the rest of the line. */
const BROAD_REPEAT_LIMIT = 1_000;
const QUANTIFIER = /(?:[*+?]|\{(\d+)(?:(,)(\d*))?\})\??/y;

/**
 * The part of a regex that makes it quadratic in a line's length, or null.
 *
 * fs_search runs the regex from every position of every line, synchronously in
 * the server. A broad atom (`.`, a negated class, `[\s\S]`, `\S`, `\D`, `\W`)
 * under an unbounded or large repetition then scans up to the rest of the line
 * from each position. Measured on one 100 KB line: `.*xyz` 4.0 s, `.{35000}$`
 * 4.6 s, `(?<=^.{20000}).{1000}` 3.1 s; `^.{100000}`, `dolor` and
 * `[^,]{1000}` 0–3 ms. A pattern opening with `^` (and no alternation) starts
 * once per line, so its repetitions are safe, except inside a lookbehind,
 * which is evaluated at every position. A narrow atom (`\w+`, `[a-z]*`) is not
 * caught: it is linear on ordinary text, though not on a line of nothing else.
 */
export function quadraticConstruct(source: string): string | null {
  const anchored = source.startsWith('^') && !source.includes('|');
  const groups: Array<{ lookbehind: boolean; broad: boolean; start: number }> = [];
  let i = 0;
  while (i < source.length) {
    let start = i;
    const ch = source[i];
    let broad = false;
    if (ch === '\\') {
      const next = source[i + 1] ?? '';
      broad = next !== '' && 'SDW'.includes(next);
      i += 2;
      if ('pPu'.includes(next) && source[i] === '{') i = source.indexOf('}', i) + 1 || source.length;
    } else if (ch === '[') {
      let j = i + 1;
      if (source[j] === '^') j++;
      if (source[j] === ']') j++;
      while (j < source.length && source[j] !== ']') j += source[j] === '\\' ? 2 : 1;
      const body = source.slice(i + 1, j);
      broad = body.startsWith('^') || /\\s\\S|\\S\\s|\\w\\W|\\W\\w|\\d\\D|\\D\\d/.test(body);
      i = j + 1;
    } else if (ch === '(') {
      const lookbehind = source.startsWith('(?<=', i) || source.startsWith('(?<!', i);
      groups.push({ lookbehind, broad: false, start: i });
      if (lookbehind) i += 4;
      else if (/^\(\?[:=!]/.test(source.slice(i, i + 3))) i += 3;
      else if (source.startsWith('(?<', i)) i = source.indexOf('>', i) + 1 || source.length;
      else i += 1;
      continue;
    } else if (ch === ')') {
      // A group repeats as a unit: broad if anything in it is.
      const group = groups.pop();
      broad = group?.broad ?? false;
      start = group?.start ?? start;
      i += 1;
    } else {
      broad = ch === '.';
      i += 1;
      if (ch === '^' || ch === '$' || ch === '|') continue;
    }
    QUANTIFIER.lastIndex = i;
    const q = QUANTIFIER.exec(source);
    let repeats = 1;
    if (q) {
      i = QUANTIFIER.lastIndex;
      if (q[0][0] === '*' || q[0][0] === '+') repeats = Infinity;
      else if (q[0][0] === '{') repeats = q[2] ? (q[3] ? Number(q[3]) : Infinity) : Number(q[1]);
    }
    if (broad && groups.length > 0) groups[groups.length - 1].broad = true;
    if (broad && repeats >= BROAD_REPEAT_LIMIT && (!anchored || groups.some((g) => g.lookbehind))) {
      return source.slice(start, i);
    }
  }
  return null;
}

function createSearchTool(): Tool {
  return {
    name: 'fs_search',
    readOnly: true,
    description:
      `Search for a regex INSIDE ONE file's contents and return each match with surrounding context lines (like grep on a single file). ` +
      `\`path\` MUST be a specific file — to search across a directory use fs_grep, and to find files by name use fs_glob. ` +
      `Pattern can be a bare regex body (e.g. "rows_per_cuda_block\\\\s*=") or a /.../flags literal. ` +
      `Default ${DEFAULT_SEARCH_CONTEXT_LINES} lines of context on each side, capped at ${DEFAULT_MAX_SEARCH_MATCHES} matches. ` +
      `Use this to find a definition / call site / config value within a known file instead of reading the whole file. ` +
      `In a file with a line of ${LONG_SEARCH_LINE.toLocaleString('en-US')}+ characters, likely quadratic patterns are refused and other searches have a time budget. Bound repetitions (".{0,200}") or read the line with fs_read's start_char.`,
    parameters: [
      { name: 'path', type: 'string', description: 'Absolute or working-directory-relative file path', required: true },
      { name: 'pattern', type: 'string', description: 'Regex body, or /pattern/flags literal', required: true },
      {
        name: 'context_lines',
        type: 'number',
        description: `Lines of context on each side of every match (default ${DEFAULT_SEARCH_CONTEXT_LINES}).`,
        required: false,
      },
      {
        name: 'max_matches',
        type: 'number',
        description: `Cap on returned matches (default ${DEFAULT_MAX_SEARCH_MATCHES}, hard cap 500).`,
        required: false,
      },
    ],
    executor: async (args: Record<string, unknown>) => {
      const target = String(args.path ?? '').trim();
      if (!target) return fail('"path" is required');
      const patternArg = String(args.pattern ?? '').trim();
      if (!patternArg) return fail('"pattern" is required');
      const contextLines =
        typeof args.context_lines === 'number' && args.context_lines >= 0
          ? Math.min(Math.floor(args.context_lines), 50)
          : DEFAULT_SEARCH_CONTEXT_LINES;
      const maxMatches =
        typeof args.max_matches === 'number' && args.max_matches > 0
          ? Math.min(Math.floor(args.max_matches), 500)
          : DEFAULT_MAX_SEARCH_MATCHES;

      let re: RegExp;
      try {
        re = compileSearchPattern(patternArg);
      } catch (err) {
        return fail(`Invalid regex: ${err instanceof Error ? err.message : String(err)}`);
      }

      try {
        const resolved = resolveInWorkingDirectory(target);
        const stat = await fs.stat(resolved);
        if (!stat.isFile()) return fail(`Not a regular file: ${resolved}`);
        const text = await fs.readFile(resolved, 'utf-8');
        const lines = text.split('\n');
        const totalLines = lines.length;

        let longest = 0;
        for (let i = 1; i < totalLines; i++) if (lines[i].length > lines[longest].length) longest = i;
        const longestChars = lines[longest]?.length ?? 0;
        const construct = longestChars >= LONG_SEARCH_LINE ? quadraticConstruct(re.source) : null;
        if (construct) {
          return fail(
            `Refused: "${construct}" repeats a broad match from every position, and line ${longest + 1} is ` +
              `${longestChars} characters long, so this search would take seconds to minutes and block the ` +
              `server while it runs. Bound the repetition (".{0,200}" rather than ".*"), anchor the pattern ` +
              `with "^", or read that line in character windows: fs_read(path, start_line=${longest + 1}, ` +
              `end_line=${longest + 1}, start_char=OFFSET, max_chars=${MAX_CHAR_WINDOW}).`,
          );
        }

        type Match = {
          line: number;
          column: number;
          match: string;
          before: string[];
          after: string[];
        };
        const matches: Match[] = [];

        if (longestChars >= LONG_SEARCH_LINE) {
          const hits = await searchInWorker(lines, re, maxMatches, getToolAbortSignal());
          for (const hit of hits) matches.push({
            ...hit,
            before: lines.slice(Math.max(0, hit.line - 1 - contextLines), hit.line - 1),
            after: lines.slice(hit.line, hit.line + contextLines),
          });
        } else {
          // Walk by line so the result naturally includes line numbers,
          // and so a single multi-line file is bounded by line count
          // rather than character offset.
          for (let i = 0; i < totalLines; i++) {
            re.lastIndex = 0;
            let m: RegExpExecArray | null;
            while ((m = re.exec(lines[i])) !== null) {
              const before = lines.slice(Math.max(0, i - contextLines), i);
              const after = lines.slice(i + 1, Math.min(totalLines, i + 1 + contextLines));
              matches.push({
                line: i + 1, // 1-indexed for human / LLM consumption
                column: m.index + 1,
                match: m[0],
                before,
                after,
              });
              if (matches.length > maxMatches) break;
              // Guard against zero-length matches advancing the cursor.
              if (m.index === re.lastIndex) {
                const code = lines[i].codePointAt(re.lastIndex);
                re.lastIndex += re.unicode && code !== undefined && code > 0xffff ? 2 : 1;
              }
            }
            if (matches.length > maxMatches) break;
          }
        }

        const truncated = matches.length > maxMatches;
        if (truncated) matches.length = maxMatches;

        return succeed({
          path: resolved,
          total_lines: totalLines,
          pattern: patternArg,
          match_count: matches.length,
          truncated,
          matches,
        });
      } catch (err) {
        return fail(err instanceof Error ? err.message : String(err));
      }
    },
  };
}

/** Compile a project-relative glob (`*`, `**`, `?`, `[abc]`) into a POSIX-path regex. */
function compileSimpleGlob(pattern: string): RegExp {
  const normalized = pattern.replace(/\\/g, '/').replace(/^\.\//, '');
  const hasSlash = normalized.includes('/');
  let out = '^';
  for (let i = 0; i < normalized.length; i++) {
    const ch = normalized[i];
    if (ch === '*') {
      if (normalized[i + 1] === '*') {
        if (normalized[i + 2] === '/') { out += '(?:.*/)?'; i += 2; }
        else { out += '.*'; i += 1; }
      } else {
        out += '[^/]*';
      }
    } else if (ch === '?') {
      out += '[^/]';
    } else if (ch === '[') {
      const end = normalized.indexOf(']', i + 1);
      if (end > i + 1) {
        out += normalized.slice(i, end + 1);
        i = end;
      } else {
        out += '\\[';
      }
    } else if ('\\^$.|+(){}'.includes(ch)) {
      out += `\\${ch}`;
    } else {
      out += ch;
    }
  }
  out += '$';
  return new RegExp(hasSlash ? out : `(?:^|/)${out.slice(1)}`);
}

function looksBinary(buf: Buffer): boolean {
  const sample = buf.subarray(0, Math.min(buf.length, 8192));
  return sample.includes(0);
}

function createGrepTool(): Tool {
  return {
    name: 'fs_grep',
    readOnly: true,
    description:
      `Search for a regex recursively across files in a directory (or a single file) inside the working directory, ` +
      `returning matches with relative file path, line, column and context lines. ` +
      `Skips .git, node_modules, dist, target, .turbo, coverage, __pycache__, .venv, binary files and files over 2 MiB by default. ` +
      `Use this instead of calling fs_search one file at a time across a repository.`,
    parameters: [
      { name: 'pattern', type: 'string', description: 'Regex body, or /pattern/flags literal', required: true },
      { name: 'path', type: 'string', description: 'Working-directory-relative or absolute directory or file to search (default ".")', required: false },
      { name: 'glob', type: 'string', description: 'Optional glob filter matched against relative paths or basenames, e.g. "*.ts" or "packages/server/**/*.ts"', required: false },
      { name: 'context_lines', type: 'number', description: 'Lines of context on each side of every match (default 1, max 20).', required: false },
      { name: 'max_matches', type: 'number', description: `Cap on total matches across all files (default ${DEFAULT_MAX_GREP_MATCHES}, hard cap 500).`, required: false },
      { name: 'max_files', type: 'number', description: `Cap on files scanned (default ${DEFAULT_MAX_GREP_FILES}, hard cap 10000).`, required: false },
    ],
    executor: async (args: Record<string, unknown>) => {
      const patternArg = String(args.pattern ?? '').trim();
      if (!patternArg) return fail('"pattern" is required');
      const rawPath = typeof args.path === 'string' && args.path.trim() ? args.path.trim() : '.';
      const globArg = typeof args.glob === 'string' && args.glob.trim() ? args.glob.trim() : undefined;
      if (globArg && (path.isAbsolute(globArg) || globArg.split(/[\\/]+/).includes('..'))) {
        return fail('Glob filters must stay inside the project working directory.');
      }
      const contextLines =
        typeof args.context_lines === 'number' && args.context_lines >= 0
          ? Math.min(Math.floor(args.context_lines), 20)
          : 1;
      const maxMatches =
        typeof args.max_matches === 'number' && args.max_matches > 0
          ? Math.min(Math.floor(args.max_matches), 500)
          : DEFAULT_MAX_GREP_MATCHES;
      const maxFiles =
        typeof args.max_files === 'number' && args.max_files > 0
          ? Math.min(Math.floor(args.max_files), 10_000)
          : DEFAULT_MAX_GREP_FILES;

      let re: RegExp;
      try {
        re = compileSearchPattern(patternArg);
      } catch (err) {
        return fail(`Invalid regex: ${err instanceof Error ? err.message : String(err)}`);
      }
      const globRe = globArg ? compileSimpleGlob(globArg) : null;
      const signal = getToolAbortSignal();

      try {
        const baseDir = resolveInWorkingDirectory('.');
        const target = resolveInWorkingDirectory(rawPath);
        const targetStat = await fs.stat(target);

        type GrepMatch = {
          path: string;
          line: number;
          column: number;
          match: string;
          before: string[];
          after: string[];
        };
        const matches: GrepMatch[] = [];
        let filesSearched = 0;
        let filesTruncated = false;
        let matchesTruncated = false;
        let skippedBinary = 0;
        let skippedLarge = 0;
        let skippedLongLine = 0;

        const searchFile = async (absPath: string) => {
          if (signal?.aborted) throw new Error('Search interrupted.');
          const rel = path.relative(baseDir, absPath).replace(/\\/g, '/');
          if (globRe && !globRe.test(rel)) return;
          if (filesSearched >= maxFiles) { filesTruncated = true; return; }
          const stat = await fs.stat(absPath).catch(() => null);
          if (!stat || !stat.isFile()) return;
          if (stat.size > MAX_GREP_FILE_BYTES) { skippedLarge++; return; }
          const buf = await fs.readFile(absPath).catch(() => null);
          if (!buf) return;
          if (looksBinary(buf)) { skippedBinary++; return; }
          filesSearched++;

          const lines = buf.toString('utf8').split('\n');
          const totalLines = lines.length;
          let longestChars = 0;
          for (let i = 0; i < totalLines; i++) {
            if (lines[i].length > longestChars) longestChars = lines[i].length;
          }
          if (longestChars >= LONG_SEARCH_LINE) {
            if (quadraticConstruct(re.source)) { skippedLongLine++; return; }
            const remaining = maxMatches - matches.length + 1;
            const hits = await searchInWorker(lines, re, remaining, signal);
            for (const hit of hits) {
              if (matches.length >= maxMatches) { matchesTruncated = true; return; }
              matches.push({
                path: rel,
                ...hit,
                before: lines.slice(Math.max(0, hit.line - 1 - contextLines), hit.line - 1),
                after: lines.slice(hit.line, hit.line + contextLines),
              });
            }
            return;
          }

          for (let i = 0; i < totalLines; i++) {
            re.lastIndex = 0;
            let m: RegExpExecArray | null;
            while ((m = re.exec(lines[i])) !== null) {
              if (matches.length >= maxMatches) { matchesTruncated = true; return; }
              matches.push({
                path: rel,
                line: i + 1,
                column: m.index + 1,
                match: m[0],
                before: lines.slice(Math.max(0, i - contextLines), i),
                after: lines.slice(i + 1, Math.min(totalLines, i + 1 + contextLines)),
              });
              if (m.index === re.lastIndex) {
                const code = lines[i].codePointAt(re.lastIndex);
                re.lastIndex += re.unicode && code !== undefined && code > 0xffff ? 2 : 1;
              }
            }
          }
        };

        const walk = async (dir: string) => {
          if (matchesTruncated || filesTruncated) return;
          if (signal?.aborted) throw new Error('Search interrupted.');
          const entries = await fs.readdir(dir, { withFileTypes: true }).catch(() => []);
          entries.sort((a, b) => a.name.localeCompare(b.name));
          for (const entry of entries) {
            if (matchesTruncated || filesTruncated) return;
            const full = path.join(dir, entry.name);
            if (entry.isDirectory()) {
              if (DEFAULT_GREP_SKIP_DIRS.has(entry.name)) continue;
              await walk(full);
            } else if (entry.isFile()) {
              await searchFile(full);
            } else if (entry.isSymbolicLink()) {
              let safePath: string;
              try {
                safePath = resolveInWorkingDirectory(full);
              } catch {
                continue;
              }
              const st = await fs.stat(safePath).catch(() => null);
              if (st?.isFile()) await searchFile(safePath);
            }
          }
        };

        if (targetStat.isFile()) {
          await searchFile(target);
        } else if (targetStat.isDirectory()) {
          await walk(target);
        } else {
          return fail(`Not a file or directory: ${target}`);
        }

        return succeed({
          root: target,
          pattern: patternArg,
          ...(globArg ? { glob: globArg } : {}),
          files_searched: filesSearched,
          match_count: matches.length,
          truncated: matchesTruncated || filesTruncated,
          ...(matchesTruncated ? { matches_truncated: true } : {}),
          ...(filesTruncated ? { files_truncated: true } : {}),
          ...(skippedBinary ? { skipped_binary: skippedBinary } : {}),
          ...(skippedLarge ? { skipped_large: skippedLarge } : {}),
          ...(skippedLongLine ? { skipped_long_line: skippedLongLine } : {}),
          matches,
        });
      } catch (err) {
        return fail(err instanceof Error ? err.message : String(err));
      }
    },
  };
}

function createGlobTool(): Tool {
  return {
    name: 'fs_glob',
    readOnly: true,
    description:
      'Find files and directories by name or path pattern — THE tool for exploring the project layout and locating files (think `ls` / `find`). ' +
      'Use it to list a directory (pattern `src/*`), find files by extension (`src/**/*.ts`), or locate a file whose exact path you do not know (`**/*BuildTool*`). ' +
      'Patterns support `*` (one segment), `**` (any depth), `?`, and `[abc]`. Returns a flat list of matching paths (capped). ' +
      'Do NOT use fs_search to browse directories or find files — fs_search greps INSIDE a single file. Flow: fs_glob to find files → fs_read / fs_search on the results.',
    parameters: [
      {
        name: 'pattern',
        type: 'string',
        description: 'Project-relative glob pattern, e.g. "src/**/*.ts"',
        required: true,
      },
      {
        name: 'cwd',
        type: 'string',
        description: 'Project-relative directory the pattern is interpreted against. Default: project root.',
        required: false,
      },
      {
        name: 'max_results',
        type: 'number',
        description: `Maximum number of matches to return (default ${DEFAULT_MAX_GLOB_RESULTS}, capped at 10000).`,
        required: false,
      },
    ],
    executor: async (args: Record<string, unknown>) => {
      const pattern = String(args.pattern ?? '').trim();
      if (!pattern) return fail('"pattern" is required');
      if (path.isAbsolute(pattern) || pattern.split(/[\\/]+/).includes('..')) {
        return fail('Glob patterns must stay inside the project working directory.');
      }
      const cwd = typeof args.cwd === 'string' && args.cwd.length > 0 ? resolveInWorkingDirectory(args.cwd) : resolveInWorkingDirectory('.');
      const maxResults =
        typeof args.max_results === 'number' && args.max_results > 0
          ? Math.min(args.max_results, 10000)
          : DEFAULT_MAX_GLOB_RESULTS;
      try {
        // Node 22 ships fs.promises.glob as an async iterable.
        type GlobFn = (pattern: string, options: { cwd: string }) => AsyncIterable<string>;
        const globFn = (fs as unknown as { glob?: GlobFn }).glob;
        if (typeof globFn !== 'function') {
          return fail('fs.promises.glob is not available on this Node runtime (requires Node >= 22).');
        }
        const matches: string[] = [];
        let truncated = false;
        for await (const m of globFn(pattern, { cwd })) {
          matches.push(m);
          if (matches.length > maxResults) {
            truncated = true;
            matches.length = maxResults;
            break;
          }
        }
        return succeed({ cwd, pattern, count: matches.length, truncated, matches });
      } catch (err) {
        return fail(err instanceof Error ? err.message : String(err));
      }
    },
  };
}

/**
 * `requested` when it is an absolute path with no `.`, `..` or doubled
 * separators, else why not. Permission rules match the path as written and
 * the user approves what they read, so both must name the folder the call
 * goes to.
 */
function cwdTarget(requested: string): string | { error: string } {
  // Not trimmed: a rule matching "/etc*" must not be passed by " /etc".
  if (!path.isAbsolute(requested)) return { error: `Give an absolute path; the working directory is ${getEffectiveWorkingDirectory()}.` };
  // A trailing separator is dropped unless the root is all there is ("/", "C:\\").
  const bare = (p: string) => { const cut = p.replace(/[\\/]+$/, ''); return cut && path.isAbsolute(cut) ? cut : p; };
  const normalized = bare(path.normalize(requested));
  if (normalized !== bare(requested)) return { error: `Write the path without ".", ".." or doubled separators: ${normalized}` };
  return normalized;
}

function createCwdTool(): Tool {
  return {
    name: 'fs_cwd',
    description:
      'Change your working directory: the folder the fs_* tools are confined to, relative paths resolve against, ' +
      'and shell_exec runs in by default. Use it to work on files outside the current folder. ' +
      'Moving to a folder you started in or already moved to (or anything inside one) needs no approval; ' +
      'a new folder may need the user\'s approval, depending on their permission settings. ' +
      'The move holds for the rest of the session until you move again. Without `path` it reports where you are and where you can move freely.',
    parameters: [
      { name: 'path', type: 'string', description: 'Absolute path of the folder to move to. Omit to see where you are.', required: false },
    ],
    // Reporting reaches nothing, a path the call refuses reaches nothing, and a folder the session has is not new.
    permissionExempt: (args) => {
      if (typeof args.path !== 'string' || !args.path.trim()) return true;
      const target = cwdTarget(args.path);
      return typeof target !== 'string' || workingDirectoryCovers(target);
    },
    executor: async (args: Record<string, unknown>) => {
      const requested = typeof args.path === 'string' ? args.path : '';
      if (!requested.trim()) {
        return succeed({ cwd: getExplicitWorkingDirectory() ?? null, switchable: switchableDirectories() });
      }
      const target = cwdTarget(requested);
      if (typeof target !== 'string') return fail(target.error);
      const stat = await fs.stat(target).catch(() => null);
      if (!stat) return fail(`No such folder: ${target}`);
      if (!stat.isDirectory()) return fail(`Not a folder: ${target}`);
      // The real path, so a grant and the confinement check agree on one name for the folder.
      const real = await fs.realpath(target);
      try {
        const { previous } = changeWorkingDirectory(real);
        return succeed({ cwd: real, previous: previous ?? null, switchable: switchableDirectories() });
      } catch (err) {
        return fail(err instanceof Error ? err.message : String(err));
      }
    },
  };
}

export function createFileSystemPlugin(): NativePlugin {
  const tools = [
    createReadTool(),
    createSearchTool(),
    createGrepTool(),
    createWriteTool(),
    createEditTool(),
    createGlobTool(),
    createCwdTool(),
  ];
  return {
    name: 'file-system',
    version: '0.5.0',
    description:
      'Lightweight, in-process file system tools (read / search / grep / write / edit / glob / change directory). ' +
      'Provides file:read, file:search, file:write, file:edit, file:list and file:cwd abilities without an MCP server.',
    abilities: {
      'file:read': ['fs_read', 'fs_search', 'fs_grep', 'fs_glob'],
      'file:search': ['fs_search', 'fs_grep', 'fs_glob'],
      'file:write': ['fs_write'],
      'file:edit': ['fs_edit'],
      'file:list': ['fs_glob'],
      'file:cwd': ['fs_cwd'],
    },
    tools,
  };
}
