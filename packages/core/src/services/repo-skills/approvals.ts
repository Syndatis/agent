/**
 * The user's decisions about repository skills, in
 * `~/.synagent/repo-skills.json` (`SYNDATIS_REPO_SKILLS_FILE` overrides it).
 * Keyed by the skill folder's real path and bound to the hash of its
 * contents: a skill that changes after it was approved is asked about again.
 */
import * as fs from 'node:fs';
import * as path from 'node:path';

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

function read(file: string): StoreFile {
  try {
    const data = JSON.parse(fs.readFileSync(file, 'utf8')) as StoreFile;
    if (data && typeof data === 'object' && data.skills && typeof data.skills === 'object') return { version: 1, skills: data.skills };
  } catch { /* absent or unreadable: no decisions */ }
  return { version: 1, skills: {} };
}

/** The recorded decision for a folder, whatever hash it was made on. */
export function getRepoSkillRecord(realDirectory: string): RepoSkillRecord | undefined {
  return read(repoSkillsFile()).skills[realDirectory];
}

/** Record (or with `null`, forget) the decision for a folder at this content hash. */
export function setRepoSkillRecord(realDirectory: string, record: Omit<RepoSkillRecord, 'decidedAt'> | null): void {
  const file = repoSkillsFile();
  const data = read(file);
  if (record) data.skills[realDirectory] = { ...record, decidedAt: new Date().toISOString() };
  else delete data.skills[realDirectory];
  fs.mkdirSync(path.dirname(file), { recursive: true });
  const tmp = `${file}.${process.pid}.${Date.now()}.tmp`;
  fs.writeFileSync(tmp, `${JSON.stringify(data, null, 2)}\n`, { mode: 0o600 });
  fs.renameSync(tmp, file);
}
