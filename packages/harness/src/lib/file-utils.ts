/**
 * File Utilities
 *
 * Helper functions for file operations, pattern matching, and content filtering.
 */

import { readFileSync, statSync } from 'fs';
import { join, relative } from 'path';

import { searchInWorker, type SearchHit } from '@syndatis-agent/core/lib/regex-search';
import { getToolAbortSignal } from '@syndatis-agent/core/lib/tool-abort';
import fastGlob from 'fast-glob';

import type { FindFilesResult, FileMatch } from '../types/index.js';

import { harnessDirectory } from './working-directory.js';

// Wrapper for fast-glob which is a CommonJS module
const { glob } = fastGlob as { glob: (pattern: string, options: any) => Promise<string[]> };

/**
 * Read file contents safely.
 *
 * @param filePath - Path to the file
 * @returns File contents or null if error
 */
export function readFileSafe(filePath: string): string | null {
  try {
    return readFileSync(filePath, 'utf-8');
  } catch {
    return null;
  }
}

/**
 * Get file statistics.
 *
 * @param filePath - Path to the file
 * @returns File stats or null if error
 */
export function getFileStats(filePath: string): {
  size: number;
  lastModified: Date;
} | null {
  try {
    const stats = statSync(filePath);
    return {
      size: stats.size,
      lastModified: stats.mtime,
    };
  } catch {
    return null;
  }
}

/** Most content matches kept per file. */
const MAX_MATCHES_PER_FILE = 100;
/** Files handed to one regex worker. */
const SCAN_BATCH_FILES = 32;
/** Characters handed to one regex worker (a larger file goes alone). */
const SCAN_BATCH_CHARS = 2_000_000;

/**
 * Find files matching a pattern.
 *
 * With `contentExpression`, every globbed file is searched until `maxResults`
 * files match, so a match deep in a large tree is found. The regex runs in a
 * worker with a time budget, so a pattern that backtracks badly fails the
 * search instead of blocking the process.
 *
 * @param options - Search options
 * @returns Find files result
 */
export async function findFiles(options: {
  pattern: string;
  directory?: string;
  excludePattern?: string;
  contentExpression?: string;
  maxResults?: number;
}): Promise<FindFilesResult> {
  const { pattern, directory, excludePattern, contentExpression } = options;
  const absoluteDir = harnessDirectory(directory);
  const maxResults = resultLimit(options.maxResults);
  const regex = contentExpression ? contentRegex(contentExpression) : null;

  let filePaths: string[];
  try {
    filePaths = await glob(join(absoluteDir, pattern), {
      absolute: true,
      onlyFiles: true,
      ignore: excludePattern ? [join(absoluteDir, excludePattern)] : undefined,
    });
  } catch {
    return {
      files: [],
      count: 0,
      searchDirectory: absoluteDir,
    };
  }

  const matches: FileMatch[] = [];
  let truncated = false;

  const toMatch = (filePath: string): FileMatch | null => {
    const stats = getFileStats(filePath);
    if (!stats) return null;
    return {
      path: relative(absoluteDir, filePath),
      absolutePath: filePath,
      size: stats.size,
      lastModified: stats.lastModified,
    };
  };

  if (!regex) {
    for (const filePath of filePaths) {
      if (matches.length >= maxResults) {
        truncated = true;
        break;
      }
      const fileMatch = toMatch(filePath);
      if (fileMatch) matches.push(fileMatch);
    }
  } else {
    let batch: Array<{ filePath: string; content: string }> = [];
    let chars = 0;
    const scan = async (): Promise<void> => {
      const found = await contentMatches(batch.map((b) => b.content), regex);
      for (let i = 0; i < batch.length; i++) {
        if (found[i].length === 0) continue;
        if (matches.length >= maxResults) {
          truncated = true;
          break;
        }
        const fileMatch = toMatch(batch[i].filePath);
        if (!fileMatch) continue;
        fileMatch.contentMatches = found[i];
        matches.push(fileMatch);
      }
      batch = [];
      chars = 0;
    };
    for (const filePath of filePaths) {
      const content = readFileSafe(filePath);
      if (content === null) continue;
      if (batch.length >= SCAN_BATCH_FILES || (batch.length > 0 && chars + content.length > SCAN_BATCH_CHARS)) {
        await scan();
      }
      if (matches.length >= maxResults) {
        truncated = true;
        break;
      }
      batch.push({ filePath, content });
      chars += content.length;
    }
    if (batch.length > 0) await scan();
  }

  return {
    files: matches,
    count: matches.length,
    searchDirectory: absoluteDir,
    ...(truncated ? { truncated } : {}),
  };
}

function resultLimit(value: unknown): number {
  const n = Math.floor(Number(value));
  return Number.isFinite(n) && n > 0 ? n : 100;
}

function contentRegex(expression: string): RegExp {
  try {
    return new RegExp(expression, 'g');
  } catch (error) {
    throw new Error(`Invalid contentExpression: ${error instanceof Error ? error.message : String(error)}`);
  }
}

/**
 * The first matches of `regex` in each text, at most MAX_MATCHES_PER_FILE each.
 *
 * One worker call stops once it has collected its limit; texts it did not
 * reach, and a text it cut short below the per-file cap, are searched again.
 */
async function contentMatches(texts: string[], regex: RegExp): Promise<string[][]> {
  const found: string[][] = texts.map(() => []);
  let start = 0;
  while (start < texts.length) {
    const limit = MAX_MATCHES_PER_FILE * (texts.length - start);
    let hits: SearchHit[];
    try {
      hits = await searchInWorker(texts.slice(start), regex, limit, getToolAbortSignal());
    } catch (error) {
      const message = error instanceof Error ? error.message : String(error);
      if (/time budget/.test(message)) {
        throw new Error(`contentExpression "${regex.source}" exceeded its time budget. Use a literal or a bounded pattern (".{0,200}" rather than ".*").`);
      }
      throw error;
    }
    for (const hit of hits) {
      const list = found[start + hit.line - 1];
      if (list.length < MAX_MATCHES_PER_FILE) list.push(hit.match);
    }
    if (hits.length <= limit) break;
    const last = start + hits[hits.length - 1].line - 1;
    if (found[last].length >= MAX_MATCHES_PER_FILE) {
      start = last + 1;
    } else {
      found[last] = [];
      start = last;
    }
  }
  return found;
}
