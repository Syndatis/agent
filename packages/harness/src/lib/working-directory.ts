/**
 * Working Directory
 *
 * Resolves the directory and file arguments of harness tools against the
 * working directory of the run that calls them.
 */

import { resolve } from 'node:path';

import { getEffectiveWorkingDirectory } from '@syndatis-agent/core/lib/working-directory';

/**
 * The directory a tool should work in.
 *
 * A workflow run publishes its working directory, so a tool called without
 * `directory` works on the run's project rather than the server's own checkout.
 *
 * @param value - The tool's `directory` argument, absolute or relative
 * @returns An absolute directory: `value` resolved against the run's working directory, or that directory itself
 */
export function harnessDirectory(value?: unknown): string {
  const base = getEffectiveWorkingDirectory();
  return typeof value === 'string' && value.trim() ? resolve(base, value) : base;
}

/**
 * An absolute path for a tool's file argument, resolved against the run's working directory.
 *
 * @param file - Absolute or relative file path
 * @returns Absolute file path
 */
export function harnessPath(file: string): string {
  return resolve(getEffectiveWorkingDirectory(), file);
}
