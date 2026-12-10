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
 *
 * The stored value is a frame, not a string: `fs_cwd` moves it
 * ({@link changeWorkingDirectory}), so the rest of the turn follows the
 * move, and the frame's owner (a chat, a workflow run) keeps it for its
 * next turn.
 */

import { AsyncLocalStorage } from 'node:async_hooks';
import * as fs from 'node:fs';
import * as path from 'node:path';

import { isWithin } from '../services/path-confinement.js';

/** `dir` with its symlinks followed when it exists, else as an absolute path. */
function canonical(dir: string): string {
  const absolute = path.resolve(dir);
  try {
    return fs.realpathSync.native(absolute);
  } catch {
    return absolute;
  }
}

/**
 * The directories a session may switch to with `fs_cwd` without asking: the
 * ones it was given or granted, and everything under them. Shared by every
 * run of one session (a chat and the subagents it delegates to), so a
 * directory granted once is granted to all of them.
 */
export class DirectoryGrants {
  private readonly dirs: string[] = [];

  /** `onAdd` hears each directory added after construction, so its owner can keep the list. */
  constructor(initial: Iterable<string | undefined | null> = [], private readonly onAdd?: (dir: string, all: string[]) => void) {
    for (const dir of initial) if (dir) this.insert(dir);
  }

  /** Absolute paths, in the order they were granted. */
  list(): string[] {
    return [...this.dirs];
  }

  /** Whether `dir` is a granted directory or inside one, symlinks followed. */
  covers(dir: string): boolean {
    const target = canonical(dir);
    return this.dirs.some((root) => isWithin(canonical(root), target));
  }

  /** Grant `dir`; false when it was already listed. */
  add(dir: string): boolean {
    if (!this.insert(dir)) return false;
    this.onAdd?.(path.resolve(dir), this.list());
    return true;
  }

  private insert(dir: string): boolean {
    const absolute = path.resolve(dir);
    if (this.dirs.includes(absolute)) return false;
    this.dirs.push(absolute);
    return true;
  }
}

interface WorkingDirectoryFrame {
  /** Where tools resolve paths now; `fs_cwd` moves it. */
  dir: string | undefined;
  /** Where this frame started: always open to it, whatever the grants say. */
  readonly home: string | undefined;
  readonly grants: DirectoryGrants;
  readonly onChange?: (dir: string) => void;
}

const store = new AsyncLocalStorage<WorkingDirectoryFrame>();

export interface WorkingDirectoryOptions {
  /**
   * The session's grants. Defaults to the enclosing frame's, so a subagent
   * shares its caller's, else to a new set holding `dir`.
   */
  grants?: DirectoryGrants;
  /** Where the run started, always open to it. Defaults to `dir`; a run that has moved since names its first one. */
  home?: string;
  /** Called after `fs_cwd` moved this frame, so its owner keeps the directory for its next turn. */
  onChange?: (dir: string) => void;
}

/**
 * Run `fn` with `dir` as the effective working directory for any tool
 * that consults {@link getEffectiveWorkingDirectory}. A falsy `dir` with no
 * options runs `fn` unchanged (inheriting any outer context); with options
 * it opens a frame of its own at the outer directory, so a chat without a
 * directory can still move. Nestable.
 */
export function runWithWorkingDirectory<T>(dir: string | undefined | null, fn: () => T, options?: WorkingDirectoryOptions): T {
  if (!dir && !options) return fn();
  const outer = store.getStore();
  const start = dir || outer?.dir;
  const grants = options?.grants ?? outer?.grants ?? new DirectoryGrants([start]);
  return store.run({ dir: start, home: options?.home ?? start, grants, onChange: options?.onChange }, fn);
}

/**
 * The directory the current async context should resolve relative paths
 * against. Falls back to `process.cwd()` when no agent run has
 * established one.
 */
export function getEffectiveWorkingDirectory(): string {
  return store.getStore()?.dir ?? process.cwd();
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
  return store.getStore()?.dir;
}

/** The grants of the current run's session, when a run established one. */
export function currentDirectoryGrants(): DirectoryGrants | undefined {
  return store.getStore()?.grants;
}

/** The directories the current run may switch to without asking: where it started, then its session's grants. */
export function switchableDirectories(): string[] {
  const frame = store.getStore();
  if (!frame) return [];
  const grants = frame.grants.list();
  const home = frame.home ? path.resolve(frame.home) : undefined;
  return home && !grants.includes(home) ? [home, ...grants] : grants;
}

/** Whether the current run may switch to `dir` without asking: it is, or is inside, where the run started or a granted directory. */
export function workingDirectoryCovers(dir: string): boolean {
  const frame = store.getStore();
  if (!frame) return false;
  if (frame.home && isWithin(canonical(frame.home), canonical(dir))) return true;
  return frame.grants.covers(dir);
}

/**
 * Move the current run to `dir` (absolute, an existing directory: the
 * caller checks) for the rest of this run, grant it to the session, and tell
 * the frame's owner. Throws when no run established a working directory.
 */
export function changeWorkingDirectory(dir: string): { previous: string | undefined; dir: string } {
  const frame = store.getStore();
  if (!frame) throw new Error('This run has no working directory of its own to change.');
  const previous = frame.dir;
  frame.dir = dir;
  frame.grants.add(dir);
  frame.onChange?.(dir);
  return { previous, dir };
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
