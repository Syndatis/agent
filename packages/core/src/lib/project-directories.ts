import * as fs from 'fs';
import * as os from 'os';
import * as path from 'path';

/** The user's home directory: `$HOME` when set (as `os.homedir()` reads it), resolved. */
export function homeDirectory(): string {
  return path.resolve(process.env.HOME || os.homedir());
}

/** Deepest checkout nesting looked through for a `.git`. */
const MAX_DEPTH = 16;

/**
 * Directories the walk does not climb into, read from git's own
 * `GIT_CEILING_DIRECTORIES` (absolute paths, separated like PATH), so the
 * checkout found is the one git would find.
 */
function ceilingDirectories(): Set<string> {
  const raw = process.env.GIT_CEILING_DIRECTORIES;
  if (!raw) return new Set();
  return new Set(raw.split(path.delimiter).filter((d) => path.isAbsolute(d)).map((d) => path.resolve(d)));
}

/**
 * The directories whose project files apply to `cwd`: the checkout's root
 * down to `cwd`, the way Claude Code and Codex read AGENTS.md / CLAUDE.md and
 * skills, so a delegate started in a package still sees the repository's.
 * Outside a checkout, `cwd` alone. The home directory is never an ancestor
 * here: a dotfiles repository there would make the user's own
 * `~/.claude/CLAUDE.md` and `~/.claude/skills` read as every project's. Nor
 * is a directory named in `GIT_CEILING_DIRECTORIES`.
 */
export function projectDirectories(cwd: string): string[] {
  const start = path.resolve(cwd);
  const home = homeDirectory();
  const ceilings = ceilingDirectories();
  const dirs: string[] = [];
  let dir = start;
  for (let i = 0; i < MAX_DEPTH; i++) {
    if (dir === home && dir !== start) break;
    dirs.unshift(dir);
    if (fs.existsSync(path.join(dir, '.git'))) return dirs;
    const parent = path.dirname(dir);
    if (parent === dir || ceilings.has(parent)) break;
    dir = parent;
  }
  return [start];
}
