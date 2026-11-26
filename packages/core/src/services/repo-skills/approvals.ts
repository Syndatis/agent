/**
 * The user's decisions about repository skills, in
 * `~/.synagent/repo-skills.json` (`SYNDATIS_REPO_SKILLS_FILE` overrides it).
 * Keyed by the skill folder's real path and bound to the hash of its
 * contents: a skill that changes after it was approved is asked about again.
 */
import * as fs from 'node:fs';
import * as path from 'node:path';

import { writeFileAtomicSync } from '../../lib/atomic-write.js';
import { FileService } from '../FileService.js';

export type RepoSkillDecision = 'approved' | 'declined';

export interface RepoSkillRecord {
  decision: RepoSkillDecision;
  /** The content hash the decision was made on. */
  hash: string;
  name: string;
  decidedAt: string;
  /** Who decided: `user`, or the route or session that recorded it. */
  by?: string;
}

interface StoreFile { version: 1; skills: Record<string, RepoSkillRecord> }

export function repoSkillsFile(): string {
  return process.env.SYNDATIS_REPO_SKILLS_FILE || path.join(FileService.getSynagentDir(), 'repo-skills.json');
}

interface Loaded {
  data: StoreFile;
  /** Why the file must not be written over: it exists and holds something that is not a store. */
  unreadable?: string;
}

function read(file: string): Loaded {
  const empty = (): StoreFile => ({ version: 1, skills: {} });
  let text: string;
  try {
    text = fs.readFileSync(file, 'utf8');
  } catch (error) {
    const code = (error as NodeJS.ErrnoException).code;
    return code === 'ENOENT' ? { data: empty() } : { data: empty(), unreadable: error instanceof Error ? error.message : String(error) };
  }
  // Nothing in it to lose: read as empty, written properly by the next decision.
  if (!text.trim()) return { data: empty() };
  try {
    const data = JSON.parse(text) as StoreFile;
    if (data && typeof data === 'object' && data.skills && typeof data.skills === 'object' && !Array.isArray(data.skills)) {
      return { data: { version: 1, skills: data.skills } };
    }
    return { data: empty(), unreadable: 'it has no "skills" object' };
  } catch (error) {
    return { data: empty(), unreadable: error instanceof Error ? error.message : String(error) };
  }
}

/** The recorded decision for a folder, whatever hash it was made on. A file that does not parse holds none. */
export function getRepoSkillRecord(realDirectory: string): RepoSkillRecord | undefined {
  const { skills } = read(repoSkillsFile()).data;
  return Object.hasOwn(skills, realDirectory) ? skills[realDirectory] : undefined;
}

/**
 * Record (or with `null`, forget) the decision for a folder at this content
 * hash. A file that exists but does not parse is refused, not replaced: it
 * holds every decision the user made.
 */
export function setRepoSkillRecord(realDirectory: string, record: Omit<RepoSkillRecord, 'decidedAt'> | null): void {
  const file = repoSkillsFile();
  const { data, unreadable } = read(file);
  if (unreadable) {
    throw new Error(`${file} could not be read (${unreadable}); it was left untouched. Fix it, or move it away to start with no decisions.`);
  }
  if (record) data.skills[realDirectory] = { ...record, decidedAt: new Date().toISOString() };
  else delete data.skills[realDirectory];
  fs.mkdirSync(path.dirname(file), { recursive: true });
  writeFileAtomicSync(file, `${JSON.stringify(data, null, 2)}\n`, { mode: 0o600 });
}
