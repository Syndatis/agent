/**
 * Per-run working-directory context for agent tools.
 *
 * The native file/shell tools (the `file-system` and `shell-exec`
 * plugins) resolve relative paths — and default a command's cwd —
 * against the PROCESS cwd. In a long-lived server that runs many
 * workflows, the process cwd is the server's own directory, so a
 * workflow told to operate on `/some/project` would silently
 * read / search / exec in the server directory instead. (The
 * `file:structured` tools already avoid this by taking an explicit cwd;
 * the native tools predate that pattern and used `process.cwd()`
 * directly.)
 *
 * Rather than thread a cwd argument through every tool call, the agent
 * publishes its working directory via an AsyncLocalStorage that
 * {@link runWithWorkingDirectory} sets for the duration of each LLM
 * turn. Any tool executed inside that turn — including nested delegate
 * subagents, which establish their own context — reads it through
 * {@link getEffectiveWorkingDirectory}. Outside any agent run (chat
 * sessions, tests, direct tool use) there is no store and it falls back
 * to `process.cwd()`, identical to the previous behaviour, so
 * non-workflow callers are unaffected.
 *
 * Concurrency-safe: AsyncLocalStorage scopes the value to a single
 * async call tree, so two workflows running concurrently in the same
 * process never see each other's directory.
 */

import { AsyncLocalStorage } from 'node:async_hooks';
import * as fs from 'node:fs';
import * as path from 'node:path';

const store = new AsyncLocalStorage<string>();

/**
 * Run `fn` with `dir` as the effective working directory for any tool
 * that consults {@link getEffectiveWorkingDirectory}. A falsy `dir`
 * runs `fn` unchanged (inheriting any outer context). Nestable.
 */
export function runWithWorkingDirectory<T>(dir: string | undefined | null, fn: () => T): T {
  if (!dir) return fn();
  return store.run(dir, fn);
}

/**
 * The directory the current async context should resolve relative paths
 * against. Falls back to `process.cwd()` when no agent run has
 * established one.
 */
export function getEffectiveWorkingDirectory(): string {
  return store.getStore() ?? process.cwd();
}

/**
 * The EXPLICITLY established working directory, or undefined when the
 * current async context has none. Use instead of
 * {@link getEffectiveWorkingDirectory} when falling back to the server's
 * own cwd would be wrong (e.g. project-scoped persistence like the
 * project-notes file — notes must never silently land in the server
 * directory).
 */
export function getExplicitWorkingDirectory(): string | undefined {
  return store.getStore();
}

/**
 * Input-parameter names a workflow may use to declare the directory it
 * operates on, in priority order. Bundled workflows are inconsistent
 * (`projectDirectory` for the security auditor, `projectFolder` for the
 * coding/perf workflows), so we accept the common set rather than
 * mandating one.
 */
const WORKING_DIR_PARAM_KEYS = [
  'workingDirectory',
  'projectFolder',
  'projectDirectory',
  'projectPath',
  'projectDir',
  'directory',
  'cwd',
] as const;

/**
 * Resolve the working directory for a workflow run from its input
 * params, as an absolute path. When a recognised param is present it is
 * resolved (relative paths against `process.cwd()`) and used even if it
 * does not exist yet — so a typo surfaces as a clear "no such file"
 * against the INTENDED path rather than silently operating in the
 * server's directory. When no recognised param is present, falls back
 * to `process.cwd()`.
 */
export function resolveProjectWorkingDirectory(
  params: Record<string, unknown> | undefined | null,
): string {
  if (params) {
    for (const key of WORKING_DIR_PARAM_KEYS) {
      const raw = params[key];
      if (typeof raw === 'string' && raw.trim().length > 0) {
        const trimmed = raw.trim();
        const resolved = path.isAbsolute(trimmed) ? trimmed : path.resolve(process.cwd(), trimmed);
        if (!fs.existsSync(resolved)) {
          console.warn(
            `[working-directory] Workflow ${key}='${raw}' resolves to '${resolved}', which does not exist. ` +
              `Using it anyway so file operations fail against the intended path, not the server directory.`,
          );
        }
        return resolved;
      }
    }
  }
  return process.cwd();
}
