/**
 * LongOutputStore — cap-and-persist for chunks of text that would
 * otherwise blow out the LLM context window if shoved into a prompt
 * verbatim.
 *
 * The canonical use case is ExecutableProvider stdout/stderr: a
 * `bld.sh` run produces a 50 000-line cmake log that flows into
 * `__decisionValue` and from there into the next state's prompt via
 * `$memory("...")` substitution. The 15K cap on
 * `BaseLLMExecutor.setToolResponseLimit` only applies to MCP /
 * native-tool dispatches (`executeTool`), not to provider results, so
 * the build log slipped past every guardrail and dragged the prompt
 * to 130k+ tokens.
 *
 * `captureIfTooLong` writes the full content to `~/.synagent/logs/<id>.log`,
 * then returns a short head+tail extract with a marker line in the
 * middle that names the file. The LLM sees the most useful bits
 * (errors at the tail, configuration at the head) plus an absolute
 * path it can `fs_read` if it really needs the middle.
 *
 * Pure utility: no instrumentation, no global side effects beyond the
 * single write. Never throws — failures degrade to "return the
 * content untruncated" rather than blocking the caller.
 */

import { randomUUID } from 'crypto';
import { promises as fs } from 'fs';
import path from 'path';

import { FileService } from './FileService.js';

/** Default character budget — roughly 15 000 tokens at 4 chars/token. */
const DEFAULT_MAX_CHARS = 60_000;

/** Fraction of the head/tail budget kept as the head. The other half
 * (or whatever fraction's left) goes to the tail. Equal split by
 * default because most provider output is line-structured and the
 * relevant content can land at either end (config at top, errors at
 * bottom). */
const HEAD_FRACTION = 0.5;

/** Look this far back from the planned head/tail cut for the nearest
 * newline. Snap there if found so we don't slice mid-line on
 * line-oriented output (cmake, ctest, make). */
const LINE_SNAP_WINDOW = 200;

export interface TruncationResult {
  /** The text to embed in the prompt / hand back to callers. */
  text: string;
  /** True when the content overflowed and was persisted. */
  truncated: boolean;
  /** Absolute path to the full content on disk. Only set when truncated. */
  fullPath?: string;
  /** Original character length, before any truncation. */
  originalLength: number;
}

export interface CaptureOptions {
  /** Character cap. Defaults to 60 000 (≈15K tokens). */
  maxChars?: number;
  /**
   * Short identifier embedded in the persisted filename so a humans
   * eyeballing `~/.synagent/logs/` can tell what produced each log.
   * Sanitised to a-z0-9-; max 24 chars after sanitisation.
   */
  label?: string;
  /** Directory for persisted output; defaults to ~/.synagent/logs. */
  directory?: string;
}

function sanitiseLabel(label: string | undefined): string {
  if (!label) return 'output';
  const cleaned = label
    .toLowerCase()
    .replace(/[^a-z0-9]+/g, '-')
    .replace(/^-+|-+$/g, '')
    .slice(0, 24);
  return cleaned || 'output';
}

function snapHeadCutoff(content: string, planned: number): number {
  // Walk back from the planned cutoff to the nearest preceding
  // newline so we don't end the head extract mid-line. Snap window
  // bounded so we never lose too much budget chasing one.
  const start = Math.max(0, planned - LINE_SNAP_WINDOW);
  const nl = content.lastIndexOf('\n', planned);
  if (nl >= start) return nl + 1;
  return planned;
}

function snapTailCutoff(content: string, planned: number): number {
  // Move forward from the planned start to the next newline so the
  // tail extract begins on a fresh line.
  const end = Math.min(content.length, planned + LINE_SNAP_WINDOW);
  const nl = content.indexOf('\n', planned);
  if (nl !== -1 && nl <= end) return nl + 1;
  return planned;
}

/**
 * Persist `content` to `~/.synagent/logs/<id>.log` and return the absolute
 * path, or `null` if the write failed (read-only fs, disk full). Exposed so
 * callers that build their own truncation envelope (e.g. the JSON-valid one
 * in {@link captureToolResult}) reuse the same on-disk store that
 * {@link captureIfTooLong} writes to. `content` is written verbatim —
 * callers that want the spill reformatted do it themselves (see
 * {@link prettyPrintJson}). Never throws.
 */
export async function persistFullOutput(
  content: string,
  label?: string,
  directory?: string,
): Promise<string | null> {
  const logsDir = directory ?? path.join(FileService.getSynagentDir(), 'logs');
  const filename = `${Date.now()}-${sanitiseLabel(label)}-${randomUUID()}.log`;
  const fullPath = path.join(logsDir, filename);
  try {
    await fs.mkdir(logsDir, { recursive: true });
    await fs.writeFile(fullPath, content, 'utf-8');
    return fullPath;
  } catch (err) {
    console.warn(
      `[LongOutputStore] Failed to persist log to ${fullPath}:`,
      err instanceof Error ? err.message : err,
    );
    return null;
  }
}

/**
 * Persist `content`, preferring `directory` and falling back to the default
 * `~/.synagent/logs` when that write fails. Returns the path actually written
 * (and whether the fallback was used), or `null` when both writes failed.
 *
 * The fallback is load-bearing: a spill directory inside the tool root is not
 * always writable — a read-only install tree, a packaged app, a container's
 * read-only rootfs, or `<cwd>/.synagent` existing as a *file* (ENOTDIR). The
 * default location is outside the file-system tools' root, so they may refuse
 * it, but losing the payload outright is worse: a shell-capable session can
 * still read it, and the envelope names the path that was actually used.
 */
async function persistWithFallback(
  content: string,
  label: string | undefined,
  directory: string | undefined,
): Promise<{ fullPath: string; usedFallback: boolean } | null> {
  if (directory) {
    const primary = await persistFullOutput(content, label, directory);
    if (primary) return { fullPath: primary, usedFallback: false };
    console.warn(
      `[LongOutputStore] Spill directory ${directory} was not writable; falling back to the default log directory.`,
    );
  }
  const fallback = await persistFullOutput(content, label);
  if (!fallback) return null;
  return { fullPath: fallback, usedFallback: !!directory };
}

/**
 * If `content` is at or under `maxChars`, return it unchanged.
 * Otherwise persist the full content to `~/.synagent/logs/<id>.log`,
 * then return a head+tail extract referencing that file in the
 * middle. Order: head first, marker, tail.
 *
 * Errors from the filesystem write degrade to a returned
 * `{ truncated: false }` so a failed cap never breaks the caller's
 * happy path — the caller still gets the full content as if no
 * truncation had been requested.
 */
export async function captureIfTooLong(
  content: string,
  options: CaptureOptions = {},
): Promise<TruncationResult> {
  const maxChars = Math.max(1024, options.maxChars ?? DEFAULT_MAX_CHARS);
  if (content.length <= maxChars) {
    return { text: content, truncated: false, originalLength: content.length };
  }

  // Persist the full content first so the marker can reference the real
  // path. If persistence fails entirely (both the requested directory and the
  // default are unwritable), fall through to returning the content
  // untruncated rather than mangling the payload.
  const persisted = await persistWithFallback(content, options.label, options.directory);
  if (!persisted) {
    return { text: content, truncated: false, originalLength: content.length };
  }
  const fullPath = persisted.fullPath;

  // Build the marker. Worst-case length budget so head + marker +
  // tail respects maxChars even when the marker grows after we
  // substitute the real omitted count.
  const buildMarker = (omittedChars: number) =>
    `\n\n[--- TRUNCATED: ${omittedChars} chars omitted from the middle. ` +
    `Full output saved to: ${fullPath} ---]\n\n`;
  const markerBudgetEstimate = buildMarker(content.length).length;

  const usableBudget = Math.max(512, maxChars - markerBudgetEstimate);
  const headBudget = Math.floor(usableBudget * HEAD_FRACTION);
  const tailBudget = usableBudget - headBudget;

  const headEnd = snapHeadCutoff(content, headBudget);
  const tailStart = snapTailCutoff(content, content.length - tailBudget);

  // Guard against a degenerate overlap (small content with weird
  // budgets) — bail and return the original.
  if (tailStart <= headEnd) {
    return { text: content, truncated: false, originalLength: content.length };
  }

  const head = content.slice(0, headEnd);
  const tail = content.slice(tailStart);
  const omitted = content.length - head.length - tail.length;
  const marker = buildMarker(omitted);

  return {
    text: head + marker + tail,
    truncated: true,
    fullPath,
    originalLength: content.length,
  };
}

function isParseableJson(s: string): boolean {
  try {
    JSON.parse(s);
    return true;
  } catch {
    return false;
  }
}

/**
 * Re-serialize a JSON document with two-space indentation so the persisted
 * spill is multi-line and a line-range read can window it. Returns `content`
 * verbatim if it is not parseable, if re-serialization throws, or if the
 * compact round trip is not byte-identical.
 *
 * Only parse→stringify is safe here. Wrapping the RAW text at arbitrary
 * character offsets would insert newlines inside string literals and corrupt
 * the document; round-tripping through the JSON parser cannot.
 *
 * The identity guard matters: `JSON.parse`→`JSON.stringify` is NOT always the
 * identity. Integers above 2^53 are rewritten, duplicate keys collapse,
 * integer-like keys are reordered, and an overflowing numeric literal
 * (`1e400`) parses to `Infinity` and stringifies to `null`. When the compact
 * re-serialization differs from the input, indenting it would persist a lossy
 * copy of the tool result — so the raw bytes are written instead, and the
 * spill is exactly what the tool returned.
 *
 * Note that a top-level scalar (a JSON string, number, boolean or null) has
 * no structure to indent, so it stays a single line — nothing to window.
 */
function prettyPrintJson(content: string): string {
  try {
    const value: unknown = JSON.parse(content);
    // Round-trip through the compact form first: if that is not byte-equal,
    // the pretty form is not either.
    if (JSON.stringify(value) !== content) return content;
    return JSON.stringify(value, null, 2);
  } catch {
    return content;
  }
}

/** A multi-line string at least this long is also saved as its own text file. */
const TEXT_FIELD_MIN_CHARS = 4_000;
/** At most this many text files per spill: the longest values. */
const MAX_TEXT_FIELDS = 6;

export interface SpilledTextField {
  /** Where the value sits in the document: `report`, `results[2].report`. */
  field: string;
  path: string;
  lines: number;
  chars: number;
}

/**
 * The long multi-line string values of a JSON document, longest first. A
 * delegate's report or a fetched page is one such value, and in the JSON
 * spill it is ONE line however long it is: a line-range read returns all of
 * it, only to be spilled again. Saved on its own with its real line breaks,
 * it pages like any file. Values without line breaks gain nothing from this
 * and are left to the JSON spill.
 */
function longTextValues(content: string): Array<{ field: string; text: string }> {
  let root: unknown;
  try {
    root = JSON.parse(content);
  } catch {
    return [];
  }
  const found: Array<{ field: string; text: string }> = [];
  const walk = (value: unknown, at: string, depth: number) => {
    if (depth > 8) return;
    if (typeof value === 'string') {
      if (value.length >= TEXT_FIELD_MIN_CHARS && value.includes('\n')) found.push({ field: at || '(value)', text: value });
    } else if (Array.isArray(value)) {
      value.forEach((item, i) => walk(item, `${at}[${i}]`, depth + 1));
    } else if (value && typeof value === 'object') {
      for (const [key, item] of Object.entries(value)) walk(item, at ? `${at}.${key}` : key, depth + 1);
    }
  };
  walk(root, '', 0);
  return found.sort((a, b) => b.text.length - a.text.length).slice(0, MAX_TEXT_FIELDS);
}

async function persistTextFields(
  content: string,
  label: string | undefined,
  directory: string | undefined,
): Promise<SpilledTextField[]> {
  const out: SpilledTextField[] = [];
  for (const { field, text } of longTextValues(content)) {
    const persisted = await persistWithFallback(text, `${label ?? 'tool'}-${field}`, directory);
    if (persisted) out.push({ field, path: persisted.fullPath, lines: text.split('\n').length, chars: text.length });
  }
  return out;
}

/**
 * Recovery procedure for a spilled JSON tool result. The spill is readable
 * with the standard fs tools, but neither route is obvious: `fs_search`
 * matches PER LINE (never across lines), so a long value that sits on a single
 * line has to be windowed with per-line regex windows, while the short
 * structural lines come from ordinary line-range reads. `window` is passed in
 * because it is derived from the caller's budget — a window larger than the
 * budget would be spilled again the moment it was returned.
 *
 * The windowing rules matter because `fs_search` returns the match from the
 * EARLIEST line that satisfies the pattern. The head pattern (`^.{W}`) needs
 * only `len >= W`, so it always reports the first long line; an interior
 * pattern (`(?<=^.{OFFSET}).{W}`) needs `len >= OFFSET+W` and can therefore
 * land on a LATER line. Without the line-identity rule the caller would splice
 * that later line's text into the first one — a wrong value that still parses.
 * The stop rule (`OFFSET+W >= L`) and the interior-zero reading are what keep
 * the walk from stepping past the line or misreading its end as "no long line".
 *
 * `fellBackToDefault` is set when the requested spill directory was not
 * writable and the file landed in the default `~/.synagent/logs` instead —
 * usually outside the fs tools' root, so the hint has to say so.
 *
 * The shell route the hint offers is deliberately node, not `tail -c`/`head -c`:
 * those count BYTES, while `column`, the regex `.` and every offset here count
 * UTF-16 code units. On a spill with non-ASCII text (`≤`, `—`, emoji) a byte
 * offset starts in the wrong place — and can split a UTF-8 sequence — so the
 * slice silently disagrees with the window the regex route reports.
 * `String#slice` counts the same units the regex windows do, and the recipe
 * writes with `process.stdout.write` rather than `-p` so the slice is not
 * followed by a newline.
 */
function buildReadHint(window: number, fullReadRefused: boolean, fellBackToDefault: boolean): string {
  return (
    (fellBackToDefault
      ? "The project-local spill directory was not writable, so the spill went to the fallback path in _fullOutputPath; if fs_read refuses that path, read it with shell_exec. "
      : '') +
    'Read _fullOutputPath for the complete result — the JSON tool result saved to disk. ' +
    (fullReadRefused
      ? "A full-file read is refused because the spill exceeds the read tool's 30,720-byte cap; the refusal names total_lines. "
      : 'A full-file read may return it whole; if it is refused as too large, the refusal names total_lines. ') +
    'Call fs_read(path=_fullOutputPath, start_line=1, end_line=1) to learn total_lines, then read the short structural lines with line ranges. ' +
    'If total_lines is 1 the file is one line, and a line-range read returns it only to be re-spilled as this head preview — skip to the fs_search windows below. ' +
    `fs_search matches PER LINE (never across lines), so a value on one long line must be windowed within that line. Find that line with fs_search(path=_fullOutputPath, pattern="^.{${window}}", context_lines=0, max_matches=1): the match is the head of the FIRST line of at least ${window} chars; its 1-based line number is "line"; "truncated": true means more qualifying lines exist. If THAT head probe returns match_count 0, no line is that long, so read it with line ranges: fs_read(start_line=N, end_line=N), which has no byte cap. ` +
    `Window exactly ONE line: the one the head probe returned. Take head pattern="^.{${window}}" (offset 0), then tail pattern=".{${window}}$" (it reports that same line; its column-1+${window} is that line's length L), then middle pattern="(?<=^.{OFFSET}).{${window}}" for OFFSET=${window},${window * 2},... while OFFSET+${window} < L, every call with context_lines=0, max_matches=1. Step OFFSET by ${window} — NOT by the returned "column" (=OFFSET+1, which never advances). Every probe's "line" MUST equal the head probe's: if it changes, the pattern landed on a LATER, longer line — STOP and do not splice that text in. A middle probe's match_count 0 means you stepped past L, not that no line is that long. Each window is ≤${window} chars, so it survives inline. ` +
    `Cost: tail/middle probes are quadratic in L (seconds at 100 KB, minutes past 500 KB); fs_search's scan is synchronous, so each one blocks the whole server. If L is more than ~5x ${window}, stop and report or narrow the query, don't tile. Cheap shell route (O(${window})): sed -n 'Np' _fullOutputPath | node -e 'process.stdout.write(require("fs").readFileSync(0,"utf8").slice(OFFSET,OFFSET+${window}))' (N = the line's number; slice = UTF-16 units, an emoji is 2; shell_exec is not confined to the working directory).`
  );
}

/**
 * Structure-aware variant of {@link captureIfTooLong} for LLM **tool
 * results**. Many tools return a JSON document (fs_read, fetch_content,
 * web_search, the structured-file tools, the delegate tool's
 * `{ok,output}`, …). Splicing a head+tail marker into the MIDDLE of such a
 * payload — which is exactly what `captureIfTooLong` does, and which is
 * right for line-oriented build/test logs — corrupts the JSON and breaks
 * every downstream `JSON.parse` (the bug this was written to fix).
 *
 * So when the content is valid JSON, this persists the full document —
 * pretty-printed, so a line-range read can window it — and returns a
 * **valid JSON envelope** that names the on-disk copy and carries a head
 * preview, instead of mangling the structure. Non-JSON content falls
 * through to the head+tail+marker path. Never throws.
 */
export async function captureToolResult(
  content: string,
  options: CaptureOptions = {},
): Promise<TruncationResult> {
  const maxChars = Math.max(1024, options.maxChars ?? DEFAULT_MAX_CHARS);
  if (content.length <= maxChars) {
    return { text: content, truncated: false, originalLength: content.length };
  }

  // Only attempt a parse when the content plausibly IS JSON (object, array,
  // string, or a top-level scalar) so we never pay a multi-megabyte
  // JSON.parse on a giant plain-text build log that obviously isn't JSON.
  const firstChar = content.trimStart()[0];
  const looksJson = !!firstChar && '{["-tfn0123456789'.includes(firstChar);
  if (looksJson && isParseableJson(content)) {
    // Persist the document pretty-printed when it round-trips: compact JSON
    // (what the kb_* tools emit) is ONE line, and a one-line spill cannot be
    // windowed by a line-range read. Indenting gives every value its own
    // line, so the standard line-range read reaches any part of it. The
    // envelope below still derives from the RAW `content`, so the payload
    // the model sees is unchanged in size and semantics.
    //
    // Persist through the fallback helper: if the requested (project-local)
    // directory is unwritable the payload must still land somewhere, and the
    // envelope must name where it actually went.
    const persisted = await persistWithFallback(
      prettyPrintJson(content),
      options.label,
      options.directory,
    );
    const fullPath = persisted?.fullPath ?? null;
    const textFields = fullPath ? await persistTextFields(content, options.label, options.directory) : [];
    // Window for the search-based recovery, derived from the budget rather
    // than hardcoded: a window wider than the budget is spilled again the
    // moment it is returned, and the budget is not always the production
    // 45,000 chars (the field default is 4,000 tokens ⇒ 12,000 chars).
    // Halved for escape headroom — the window is re-serialized inside the
    // search tool's JSON result.
    const window = Math.max(512, Math.min(20_000, Math.floor(maxChars / 2)));
    // The read tool refuses a full-file read only when the file exceeds its
    // own 30,720-byte cap. A spill is longer than `maxChars` chars, so it is
    // certainly refused only while `maxChars` exceeds that cap.
    const fullReadRefused = maxChars > 30 * 1024;
    const readHint = (textFields.length
      ? 'Its long text values are ALSO saved as plain text, one file per value with its real line breaks — see _textFields ' +
        '(field, path, lines). Read those with fs_read line ranges (e.g. start_line=1, end_line=300, then onward): no windowing needed. ' +
        'What follows is only for the JSON file itself. '
      : '') + buildReadHint(window, fullReadRefused, persisted?.usedFallback ?? false);
    const hasHint = fullPath !== null;

    const base = (withHint: boolean) => ({
      _truncated: true,
      _note: fullPath
        ? 'Tool result exceeded the inline budget; the full JSON was saved to disk.'
        : 'Tool result exceeded the inline budget and could not be persisted; only a head preview is shown.',
      _originalLength: content.length,
      _fullOutputPath: fullPath,
      ...(textFields.length ? { _textFields: textFields } : {}),
      ...(withHint ? { _readHint: readHint } : {}),
    });
    // Size the preview against the SERIALIZED envelope, not the raw slice:
    // JSON.stringify can expand a slice by up to ~6x (control chars and lone
    // surrogates become \\uXXXX), so a raw-length budget can overshoot
    // maxChars — and even exceed the original. Binary-search the largest raw
    // preview whose stringified envelope still fits the cap. Every candidate
    // is length-checked before it is accepted, so an accepted build always
    // fits; the only effect of non-monotonicity (lone-surrogate boundaries)
    // is that the chosen preview can be smaller than the true maximum.
    const build = (previewLen: number, withHint: boolean): string =>
      JSON.stringify({ ...base(withHint), _preview: content.slice(0, previewLen) });
    const largestFittingPreview = (withHint: boolean): number => {
      let lo = 0;
      let hi = Math.min(content.length, maxChars);
      let best = 0;
      while (lo <= hi) {
        const mid = (lo + hi) >>> 1;
        if (build(mid, withHint).length <= maxChars) {
          best = mid;
          lo = mid + 1;
        } else {
          hi = mid - 1;
        }
      }
      return best;
    };
    let withHint = hasHint;
    let best = largestFittingPreview(withHint);
    // A very small budget can leave no room even for the recovery hint. Drop
    // it (as the unpersisted branch already does) rather than returning an
    // over-budget envelope with an empty preview.
    if (withHint && build(0, true).length > maxChars) {
      withHint = false;
      best = largestFittingPreview(false);
    }
    return {
      text: build(best, withHint),
      truncated: true,
      fullPath: fullPath ?? undefined,
      originalLength: content.length,
    };
  }

  // Non-JSON (build/test logs, plain text): head+tail+marker is ideal.
  return captureIfTooLong(content, options);
}
