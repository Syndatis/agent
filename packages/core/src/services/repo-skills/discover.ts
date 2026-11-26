/**
 * Skills a repository carries in the folders Claude Code and Codex read them
 * from (`.claude/skills/<name>/SKILL.md`, `.agents/skills/<name>/SKILL.md`,
 * `.codex/skills/<name>/SKILL.md`), found from the checkout's root down to the
 * working directory, each with its scan report and a hash of everything in
 * its folder. A decision about a skill is bound to that hash.
 */
import { createHash } from 'node:crypto';
import * as fs from 'node:fs';
import * as path from 'node:path';

import { homeDirectory, projectDirectories } from '../../lib/project-directories.js';

import { scanText, summarize, type ScanFinding, type ScanReport } from './scan.js';

/** Where repositories keep skills, relative to a project directory. */
export const REPO_SKILL_DIRS = [
  path.join('.claude', 'skills'),
  path.join('.agents', 'skills'),
  path.join('.codex', 'skills'),
] as const;

export type RepoSkillDir = (typeof REPO_SKILL_DIRS)[number];

export const REPO_SKILL_LIMITS = Object.freeze({
  /** Skills read per project directory and kind of folder. */
  skillsPerDir: 64,
  /** Files checked in one skill's folder; the rest are hashed by size and time. */
  files: 200,
  /** Folder depth checked; deeper files are hashed by size and time. */
  depth: 8,
  /**
   * Entries that go into a skill's hash at all. A folder with more cannot be
   * bound to a hash, so it is never approved at its current contents.
   */
  entries: 10_000,
  /** A file over this is reported as not checked; it is still hashed whole. */
  fileBytes: 1024 * 1024,
  /** A file over this is hashed by size and time only. */
  hashBytes: 64 * 1024 * 1024,
  /** Bytes checked per skill; the rest is reported as not checked. */
  scanBytes: 4 * 1024 * 1024,
  name: 64,
  description: 400,
});

/** Never part of what a skill is: caches and VCS metadata. */
const SKIPPED = new Set(['.git', '__pycache__', 'node_modules', '.DS_Store', '.venv', '.mypy_cache', '.pytest_cache']);

export interface RepoSkill {
  /** `repo:` plus a hash of the folder's real path: stable while the folder stays where it is. */
  id: string;
  name: string;
  description: string;
  /** Absolute path of the skill's folder (as found, not resolved). */
  directory: string;
  /** Real path of the folder: what decisions are filed under. */
  realDirectory: string;
  /** Which kind of folder it came from. */
  kind: RepoSkillDir;
  /** The folder relative to the working directory it was found from, for display and fs_read. */
  label: string;
  /** SKILL.md without its frontmatter. */
  body: string;
  /** Other files in the folder, relative to it. */
  files: string[];
  /**
   * SHA-256 over every path in the folder, with the bytes of each checked
   * file and the size, time and mode of the others.
   */
  hash: string;
  /** False when the folder had more entries than the hash covers: no approval can hold. */
  complete: boolean;
  scan: ScanReport;
}

interface Frontmatter { name?: string; description?: string; body: string }

/** The `---` block's `name` and `description`: plain, quoted, folded (`>`) or literal (`|`) values. */
export function parseSkillMarkdown(text: string): Frontmatter {
  const source = text.replace(/^﻿/, '');
  const match = /^---[ \t]*\r?\n([\s\S]*?)\r?\n---[ \t]*(?:\r?\n|$)/.exec(source);
  if (!match) return { body: source.trim() };
  const lines = match[1].split(/\r?\n/);
  const values: Record<string, string> = {};
  for (let i = 0; i < lines.length; i++) {
    const key = /^([A-Za-z_][\w-]*):[ \t]*(.*)$/.exec(lines[i]);
    if (!key) continue;
    let value = key[2].trim();
    const block = /^([>|])[+-]?\d*$/.exec(value);
    const continuation: string[] = [];
    while (i + 1 < lines.length && (/^[ \t]+\S/.test(lines[i + 1]) || (block && lines[i + 1].trim() === ''))) {
      continuation.push(lines[++i].trim());
    }
    if (block) value = block[1] === '>' ? continuation.join(' ').replace(/\s+/g, ' ').trim() : continuation.join('\n').trim();
    else if (continuation.length) value = [value, ...continuation].join(' ').trim();
    if (/^".*"$/s.test(value)) {
      try { value = JSON.parse(value) as string; } catch { value = value.slice(1, -1); }
    } else if (/^'.*'$/s.test(value)) {
      value = value.slice(1, -1).replace(/''/g, "'");
    }
    values[key[1].toLowerCase()] = value;
  }
  return { name: values.name, description: values.description, body: source.slice(match[0].length).trim() };
}

interface WalkedFile {
  rel: string; abs: string; size: number; mtimeMs: number; mode: number; link?: string;
  /** Past the file or depth limit: hashed by size and time, never read. */
  unchecked?: boolean;
}

interface Walk { files: WalkedFile[]; complete: boolean }

/**
 * Every file under the folder, without following links. Files past the
 * file or depth limit are still listed, marked unchecked, so a change to
 * one changes the hash; past `entries` the walk stops and is incomplete.
 */
function walk(root: string, findings: ScanFinding[]): Walk {
  const out: WalkedFile[] = [];
  let checked = 0;
  let entriesSeen = 0;
  let complete = true;
  let tooMany = false;
  const visit = (dir: string, rel: string, depth: number) => {
    let entries: fs.Dirent[];
    try { entries = fs.readdirSync(dir, { withFileTypes: true }); } catch { return; }
    entries.sort((a, b) => a.name.localeCompare(b.name));
    for (const entry of entries) {
      if (!complete) return;
      if (SKIPPED.has(entry.name) || entry.name.endsWith('.pyc')) continue;
      const relPath = rel ? `${rel}/${entry.name}` : entry.name;
      const abs = path.join(dir, entry.name);
      if (++entriesSeen > REPO_SKILL_LIMITS.entries) {
        complete = false;
        findings.push({ severity: 'high', rule: 'too-many-entries', title: `More than ${REPO_SKILL_LIMITS.entries} entries; the folder cannot be bound to a hash, so it cannot be approved`, file: relPath });
        return;
      }
      const beyond = depth > REPO_SKILL_LIMITS.depth;
      let stat: fs.Stats;
      try { stat = fs.lstatSync(abs); } catch { continue; }
      const unchecked = relPath !== 'SKILL.md' && (beyond || checked >= REPO_SKILL_LIMITS.files);
      if (unchecked && !beyond && !stat.isDirectory() && !tooMany) {
        tooMany = true;
        findings.push({ severity: 'medium', rule: 'too-many-files', title: `More than ${REPO_SKILL_LIMITS.files} files; the rest were not checked`, file: relPath });
      }
      if (stat.isSymbolicLink()) {
        let link = '';
        try { link = fs.readlinkSync(abs); } catch { /* unreadable link */ }
        const target = path.resolve(dir, link);
        const inside = target === root || target.startsWith(root + path.sep);
        findings.push({ severity: inside ? 'medium' : 'high', rule: 'symlink',
          title: inside ? 'Symbolic link (not followed)' : 'Symbolic link pointing outside the skill folder (not followed)',
          file: relPath, excerpt: `→ ${link}` });
        out.push({ rel: relPath, abs, size: 0, mtimeMs: stat.mtimeMs, mode: stat.mode, link });
      } else if (stat.isDirectory()) {
        if (depth === REPO_SKILL_LIMITS.depth) {
          findings.push({ severity: 'medium', rule: 'too-deep', title: 'Folder nested too deep; its contents were not checked', file: relPath });
        }
        visit(abs, relPath, depth + 1);
      } else if (stat.isFile()) {
        if (!unchecked) checked++;
        out.push({ rel: relPath, abs, size: stat.size, mtimeMs: stat.mtimeMs, mode: stat.mode, ...(unchecked ? { unchecked } : {}) });
      }
    }
  };
  visit(root, '', 0);
  // A walk cut short may have stopped before SKILL.md: it is still the skill.
  if (!complete && !out.some((f) => f.rel === 'SKILL.md')) {
    try {
      const abs = path.join(root, 'SKILL.md');
      const stat = fs.lstatSync(abs);
      if (stat.isFile()) out.push({ rel: 'SKILL.md', abs, size: stat.size, mtimeMs: stat.mtimeMs, mode: stat.mode });
    } catch { /* gone meanwhile */ }
  }
  return { files: out, complete };
}

/** A file's bytes into the hash, read in chunks so a large one is never held whole. */
function hashFileContents(hash: ReturnType<typeof createHash>, file: string): boolean {
  let fd: number;
  try { fd = fs.openSync(file, 'r'); } catch { return false; }
  try {
    const buffer = Buffer.allocUnsafe(1024 * 1024);
    for (;;) {
      const read = fs.readSync(fd, buffer, 0, buffer.length, null);
      if (read === 0) return true;
      hash.update(buffer.subarray(0, read));
    }
  } catch {
    return false;
  } finally {
    fs.closeSync(fd);
  }
}

const EXECUTABLE_MAGIC: Array<[string, Buffer]> = [
  ['ELF executable', Buffer.from([0x7f, 0x45, 0x4c, 0x46])],
  ['Windows executable', Buffer.from('MZ')],
  ['Mach-O executable', Buffer.from([0xcf, 0xfa, 0xed, 0xfe])],
  ['Mach-O executable', Buffer.from([0xfe, 0xed, 0xfa, 0xcf])],
  ['Mach-O executable', Buffer.from([0xca, 0xfe, 0xba, 0xbe])],
];

interface Cached { signature: string; skill: RepoSkill | null }
const cache = new Map<string, Cached>();
const CACHE_SIZE = 256;

/** One skill folder, or null when it has no SKILL.md. Rescanned only when a file changed. */
export function readRepoSkill(directory: string, kind: RepoSkillDir, labelBase: string): RepoSkill | null {
  let realDirectory: string;
  try { realDirectory = fs.realpathSync(directory); } catch { return null; }
  const skillFile = path.join(realDirectory, 'SKILL.md');
  if (!fs.existsSync(skillFile)) return null;
  const walkFindings: ScanFinding[] = [];
  const { files, complete } = walk(realDirectory, walkFindings);
  if (!files.some((f) => f.rel === 'SKILL.md' && !f.link)) return null;
  const signature = JSON.stringify([directory, complete, files.map((f) => [f.rel, f.size, f.mtimeMs, f.mode, f.link ?? ''])]);
  const cached = cache.get(realDirectory);
  if (cached?.signature === signature) return cached.skill;

  const hash = createHash('sha256');
  const findings: ScanFinding[] = [...walkFindings];
  if (realDirectory !== path.resolve(directory)) {
    findings.push({ severity: 'medium', rule: 'linked-folder', title: 'The skill folder is a link to another place', file: '.', excerpt: `→ ${realDirectory}` });
  }
  let scanned = 0;
  let skillText = '';
  for (const file of files) {
    hash.update(`${file.rel}\0`);
    if (file.link !== undefined) { hash.update(`link\0${file.link}\0`); continue; }
    if (file.unchecked) { hash.update(`unchecked\0${file.size}\0${file.mtimeMs}\0${file.mode}\0`); continue; }
    if (file.size > REPO_SKILL_LIMITS.fileBytes) {
      hash.update(`large\0${file.size}\0`);
      const whole = file.size <= REPO_SKILL_LIMITS.hashBytes && hashFileContents(hash, file.abs);
      if (!whole) hash.update(`metadata\0${file.mtimeMs}\0${file.mode}\0`);
      findings.push({ severity: 'medium', rule: 'too-large', title: `Over ${REPO_SKILL_LIMITS.fileBytes / 1024 / 1024} MiB; contents not checked`, file: file.rel });
      continue;
    }
    let bytes: Buffer;
    try { bytes = fs.readFileSync(file.abs); } catch { continue; }
    hash.update(`${bytes.length}\0`).update(bytes);
    if (file.rel === 'SKILL.md') skillText = bytes.toString('utf8');
    if (file.rel !== 'SKILL.md' && (file.mode & 0o111)) {
      findings.push({ severity: 'low', rule: 'executable', title: 'Executable file', file: file.rel });
    }
    const magic = EXECUTABLE_MAGIC.find(([, m]) => bytes.subarray(0, m.length).equals(m) && (m.length > 2 || bytes.length > 64));
    if (magic) {
      findings.push({ severity: 'high', rule: 'binary-executable', title: `${magic[0]} (a program, not text a reader can check)`, file: file.rel });
      continue;
    }
    if (bytes.subarray(0, 8192).includes(0)) {
      findings.push({ severity: 'medium', rule: 'binary', title: 'Binary file; contents not checked', file: file.rel });
      continue;
    }
    if (scanned + bytes.length > REPO_SKILL_LIMITS.scanBytes) {
      findings.push({ severity: 'medium', rule: 'not-scanned', title: 'Past the scan budget; contents not checked', file: file.rel });
      continue;
    }
    scanned += bytes.length;
    findings.push(...scanText({ file: file.rel, text: bytes.toString('utf8') }));
  }

  const parsed = parseSkillMarkdown(skillText);
  const name = (parsed.name?.trim() || path.basename(directory)).slice(0, REPO_SKILL_LIMITS.name);
  const description = (parsed.description?.replace(/\s+/g, ' ').trim() || parsed.body.split('\n').find((l) => l.trim() && !l.startsWith('#'))?.trim() || '')
    .slice(0, REPO_SKILL_LIMITS.description);
  const skill: RepoSkill = {
    id: `repo:${createHash('sha256').update(realDirectory).digest('hex').slice(0, 16)}`,
    name,
    description,
    directory,
    realDirectory,
    kind,
    label: path.relative(labelBase, directory) || '.',
    body: parsed.body,
    files: files.filter((f) => f.rel !== 'SKILL.md' && !f.unchecked).map((f) => f.rel),
    hash: hash.digest('hex'),
    complete,
    scan: summarize(findings),
  };
  if (cache.size >= CACHE_SIZE) cache.delete(cache.keys().next().value!);
  cache.set(realDirectory, { signature, skill });
  return skill;
}

/**
 * Every skill the repository around `cwd` carries, root first. A folder
 * reached twice (a symlinked skills directory, `cwd` being the root) is
 * listed once.
 */
export function discoverRepoSkills(cwd: string): RepoSkill[] {
  const out: RepoSkill[] = [];
  const seen = new Set<string>();
  const base = path.resolve(cwd);
  const home = homeDirectory();
  for (const dir of projectDirectories(cwd)) {
    // In the home directory these folders are the CLIs' user-level skills, not a repository's.
    if (dir === home) continue;
    for (const kind of REPO_SKILL_DIRS) {
      const skillsDir = path.join(dir, kind);
      let entries: fs.Dirent[];
      try { entries = fs.readdirSync(skillsDir, { withFileTypes: true }); } catch { continue; }
      entries.sort((a, b) => a.name.localeCompare(b.name));
      let count = 0;
      for (const entry of entries) {
        if (count >= REPO_SKILL_LIMITS.skillsPerDir) break;
        if (!entry.isDirectory() && !entry.isSymbolicLink()) continue;
        const skill = readRepoSkill(path.join(skillsDir, entry.name), kind, base);
        if (!skill || seen.has(skill.realDirectory)) continue;
        seen.add(skill.realDirectory);
        out.push(skill);
        count++;
      }
    }
  }
  return out;
}
