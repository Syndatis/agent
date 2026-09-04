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
 * {@link captureIfTooLong} writes to. Never throws.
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
  // path. If persistence fails (read-only fs, disk full), fall through to
  // returning the content untruncated rather than mangling the payload.
  const fullPath = await persistFullOutput(content, options.label, options.directory);
  if (!fullPath) {
    return { text: content, truncated: false, originalLength: content.length };
  }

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
 * Structure-aware variant of {@link captureIfTooLong} for LLM **tool
 * results**. Many tools return a JSON document (fs_read, fetch_content,
 * web_search, the structured-file tools, the delegate tool's
 * `{ok,output}`, …). Splicing a head+tail marker into the MIDDLE of such a
 * payload — which is exactly what `captureIfTooLong` does, and which is
 * right for line-oriented build/test logs — corrupts the JSON and breaks
 * every downstream `JSON.parse` (the bug this was written to fix).
 *
 * So when the content is valid JSON, this persists the full document and
 * returns a **valid JSON envelope** that names the on-disk copy and carries
 * a head preview, instead of mangling the structure. Non-JSON content falls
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
    const fullPath = await persistFullOutput(content, options.label, options.directory);
    const base = {
      _truncated: true,
      _note: fullPath
        ? 'Tool result exceeded the inline budget; the full JSON was saved to disk.'
        : 'Tool result exceeded the inline budget and could not be persisted; only a head preview is shown.',
      _originalLength: content.length,
      _fullOutputPath: fullPath,
      ...(fullPath
        ? { _readHint: 'Use a file-read tool on _fullOutputPath to retrieve the complete JSON.' }
        : {}),
    };
    // Size the preview against the SERIALIZED envelope, not the raw slice:
    // JSON.stringify can expand a slice by up to ~6x (control chars and lone
    // surrogates become \\uXXXX), so a raw-length budget can overshoot
    // maxChars — and even exceed the original. Binary-search the largest raw
    // preview whose stringified envelope still fits the cap. (build() length
    // is monotonic in previewLen, so the search is exact.)
    const build = (previewLen: number): string =>
      JSON.stringify({ ...base, _preview: content.slice(0, previewLen) });
    let lo = 0;
    let hi = Math.min(content.length, maxChars);
    let best = 0;
    while (lo <= hi) {
      const mid = (lo + hi) >>> 1;
      if (build(mid).length <= maxChars) {
        best = mid;
        lo = mid + 1;
      } else {
        hi = mid - 1;
      }
    }
    return {
      text: build(best),
      truncated: true,
      fullPath: fullPath ?? undefined,
      originalLength: content.length,
    };
  }

  // Non-JSON (build/test logs, plain text): head+tail+marker is ideal.
  return captureIfTooLong(content, options);
}
