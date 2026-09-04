/**
 * File Utilities
 *
 * Helper functions for file operations, pattern matching, and content filtering.
 */

import { readFileSync, statSync } from 'fs';
import { join, relative, resolve } from 'path';

import fastGlob from 'fast-glob';

import type { FindFilesResult, FileMatch } from '../types/index.js';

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

/**
 * Find files matching a pattern.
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
  const {
    pattern,
    directory = process.cwd(),
    excludePattern,
    contentExpression,
    maxResults = 100,
  } = options;

  const matches: FileMatch[] = [];
  const absoluteDir = resolve(directory);

  try {
    // Build glob patterns for fast-glob
    const globPattern = join(absoluteDir, pattern);
    
    // Find matching files
    const filePaths = await glob(globPattern, {
      absolute: true,
      onlyFiles: true,
      ignore: excludePattern ? [join(absoluteDir, excludePattern)] : undefined,
    });

    // Limit results
    const limitedPaths = filePaths.slice(0, maxResults);

    // Process each file
    for (const filePath of limitedPaths) {
      const stats = getFileStats(filePath);
      if (!stats) {
        continue;
      }

      const relativePath = relative(absoluteDir, filePath);

      const fileMatch: FileMatch = {
        path: relativePath,
        absolutePath: filePath,
        size: stats.size,
        lastModified: stats.lastModified,
      };

      // If content expression provided, check file content
      if (contentExpression) {
        const content = readFileSafe(filePath);
        if (content) {
          const contentMatches = findContentMatches(content, contentExpression);
          if (contentMatches.length > 0) {
            fileMatch.contentMatches = contentMatches;
            matches.push(fileMatch);
          }
        }
      } else {
        matches.push(fileMatch);
      }

      // Stop if we've reached max results
      if (matches.length >= maxResults) {
        break;
      }
    }

    return {
      files: matches,
      count: matches.length,
      searchDirectory: absoluteDir,
    };
  } catch {
    return {
      files: [],
      count: 0,
      searchDirectory: absoluteDir,
    };
  }
}

/**
 * Find all matches of a regular expression in text.
 *
 * @param text - Text to search
 * @param expression - Regular expression pattern (as string)
 * @returns Array of matching strings
 */
export function findContentMatches(text: string, expression: string): string[] {
  try {
    const regex = new RegExp(expression, 'g');
    const matches: string[] = [];
    let match;
    while ((match = regex.exec(text)) !== null) {
      matches.push(match[0] || '');
    }
    return matches;
  } catch {
    // Invalid regex
    return [];
  }
}
