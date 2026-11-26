/**
 * Artifacts: living documents a run keeps up to date for the user — a
 * benchmark dashboard, a status page, a results table that grows run by run.
 * Deliverables (`deliverables.ts`) are the one-off files a run publishes from
 * its working directory; an artifact is a folder that is written, read back
 * and displayed again and again, by any session that can reach it.
 *
 * An artifact is filed under a task, a project, or globally, and lives in the
 * user's own space rather than in any checkout: `~/.synagent/artifacts/`
 * (`SYNDATIS_ARTIFACTS_DIR` overrides it), on disk, apart from every
 * deliverables folder.
 *
 *   global/<slug>/                          artifact.json + files/
 *   projects/<projectId>/<slug>/
 *   tasks/<projectId>/<taskSlug>/<slug>/
 *
 * The id names the place (`global:<slug>`, `project:<projectId>:<slug>`,
 * `task:<projectId>:<taskSlug>:<slug>`), so finding an artifact is a path
 * computation with no index to drift. Its metadata sits beside `files/`, not
 * in it, so nothing written into the artifact can rewrite it. Below the root
 * nothing may be a symlink: an artifact is served over a bearer link, and a
 * symlink in it would serve whatever it points to. The root itself may be one
 * (the user's choice of disk).
 *
 * The server owns the links (signed with its secret), so core reaches it
 * through a provider slot, as deliverables do.
 */
import { randomUUID } from 'node:crypto';
import * as fs from 'node:fs/promises';
import * as path from 'node:path';

import { isAtomicWriteTemp, writeFileAtomic } from '../lib/atomic-write.js';
import { getExplicitWorkingDirectory } from '../lib/working-directory.js';

import { FileService } from './FileService.js';
import { isWithin, rejectSymlinksBelow } from './path-confinement.js';
import type { WorkspaceScope } from './workspace/types.js';
import { defaultTaskId, GENERAL_PROJECT_ID, slugify } from './workspace/WorkspaceRegistry.js';

export const ARTIFACTS_DIR_ENV = 'SYNDATIS_ARTIFACTS_DIR';
/** The metadata record of an artifact, beside its files. */
export const ARTIFACT_META_FILE = 'artifact.json';
/** The folder of an artifact that holds what is served. */
export const ARTIFACT_FILES_DIR = 'files';
/** The largest file an artifact takes (the server's viewing limit). */
export const MAX_ARTIFACT_FILE_BYTES = 50 * 1024 * 1024;

export type ArtifactScope = 'task' | 'project' | 'global';
export const ARTIFACT_SCOPES: readonly ArtifactScope[] = ['task', 'project', 'global'];

/** Where an artifact is filed. `taskId` is the full `<projectId>:<slug>`. */
export interface ArtifactPlace {
  scope: ArtifactScope;
  slug: string;
  projectId?: string;
  taskId?: string;
}

export interface ArtifactMeta extends ArtifactPlace {
  id: string;
  name: string;
  description?: string;
  /** The file it opens with: a page, or a `.js`/`.mjs` script run in a generated page. */
  entry?: string;
  /** Its HTML runs scripts (still sandboxed to an opaque origin). */
  scripts?: boolean;
  createdAt: string;
  updatedAt: string;
  createdBy?: string;
  updatedBy?: string;
}

export interface ArtifactHandle {
  meta: ArtifactMeta;
  /** Real path of the artifact's folder. */
  dir: string;
  /** Real path of its `files/` folder: what is served and written. */
  files: string;
}

export interface ArtifactFile { path: string; size: number; modified: string }

/** A folder name: what project ids, task slugs and artifact slugs are made of. */
const SEGMENT = /^[A-Za-z0-9][A-Za-z0-9._-]{0,99}$/;
const TEMP_PREFIX = '.artifact-';

/** Where artifacts are kept: `SYNDATIS_ARTIFACTS_DIR`, else `~/.synagent/artifacts`. */
export function artifactsRoot(env: NodeJS.ProcessEnv = process.env): string {
  const configured = env[ARTIFACTS_DIR_ENV]?.trim();
  return configured ? path.resolve(configured) : path.join(FileService.getSynagentDir(), 'artifacts');
}

export function artifactIdOf(place: ArtifactPlace): string {
  if (place.scope === 'global') return `global:${place.slug}`;
  if (place.scope === 'project') return `project:${place.projectId}:${place.slug}`;
  return `task:${place.taskId}:${place.slug}`;
}

export function parseArtifactId(id: string): ArtifactPlace | null {
  const parts = id.trim().split(':');
  if (!parts.slice(1).every((p) => SEGMENT.test(p))) return null;
  if (parts[0] === 'global' && parts.length === 2) return { scope: 'global', slug: parts[1] };
  if (parts[0] === 'project' && parts.length === 3) return { scope: 'project', projectId: parts[1], slug: parts[2] };
  if (parts[0] === 'task' && parts.length === 4) return { scope: 'task', projectId: parts[1], taskId: `${parts[1]}:${parts[2]}`, slug: parts[3] };
  return null;
}

function placeOf(place: ArtifactPlace): ArtifactPlace {
  return { scope: place.scope, slug: place.slug, ...(place.projectId ? { projectId: place.projectId } : {}), ...(place.taskId ? { taskId: place.taskId } : {}) };
}

function placeSegments(place: ArtifactPlace): string[] {
  if (place.scope === 'global') return ['global', place.slug];
  if (place.scope === 'project') return ['projects', place.projectId!, place.slug];
  return ['tasks', place.projectId!, place.taskId!.slice(place.projectId!.length + 1), place.slug];
}

/** The place of an artifact named `name` in `scope`, as seen from a session filed under `workspace`. */
export function artifactPlaceFor(scope: ArtifactScope, name: string, workspace?: WorkspaceScope): ArtifactPlace {
  const slug = slugify(name);
  const projectId = workspace?.projectId ?? GENERAL_PROJECT_ID;
  const taskId = workspace?.taskId ?? defaultTaskId(projectId);
  const place: ArtifactPlace = scope === 'global' ? { scope, slug }
    : scope === 'project' ? { scope, slug, projectId }
      : { scope, slug, projectId, taskId };
  const id = artifactIdOf(place);
  if (!parseArtifactId(id) || (place.taskId !== undefined && !place.taskId.startsWith(`${projectId}:`))) {
    throw new Error(`This session's ${scope} (${scope === 'task' ? taskId : projectId}) cannot hold artifacts.`);
  }
  return place;
}

/** Refuse `target` if it leaves `root` or any existing component below `root` is a symlink. */
export async function rejectArtifactSymlinks(root: string, target: string, options: { skipLast?: boolean } = {}): Promise<void> {
  await rejectSymlinksBelow(root, target, {
    skipLast: options.skipLast,
    outside: 'Path leaves the artifact.',
    symlink: 'Symlinks are not allowed in artifacts.',
  });
}

/**
 * A path inside an artifact (`index.html`, `data/runs.jsonl`), normalised to
 * `/` separators, or an error. It may not be absolute or climb out.
 */
export function normalizeArtifactPath(value: string): string | { error: string } {
  const trimmed = value.trim().replace(/\\/g, '/');
  if (!trimmed) return { error: '`path` is empty.' };
  if (trimmed.includes('\0')) return { error: '`path` contains a NUL.' };
  if (trimmed.startsWith('/') || path.isAbsolute(trimmed)) return { error: '`path` is a path inside the artifact, not an absolute path.' };
  if (trimmed.split('/').includes('..')) return { error: `\`path\` "${value}" leaves the artifact.` };
  const normalized = path.posix.normalize(trimmed).replace(/\/+$/, '');
  if (!normalized || normalized === '.') return { error: '`path` names the artifact itself, not a file in it.' };
  return normalized;
}

async function resolveRoot(create: boolean): Promise<string | null> {
  const configured = artifactsRoot();
  if (create) await fs.mkdir(configured, { recursive: true, mode: 0o700 });
  return fs.realpath(configured).catch((err: NodeJS.ErrnoException) => {
    if (err.code === 'ENOENT' && !create) return null;
    throw err;
  });
}

/** Replace `target` whole; a symlink planted at the path is replaced, never followed. */
async function writeAtomic(target: string, data: Buffer | string): Promise<void> {
  await writeFileAtomic(target, data, { followSymlinks: false });
}

function str(value: unknown): string | undefined {
  return typeof value === 'string' && value.trim() ? value.trim() : undefined;
}

/** The stored record, with the place taken from where it is (the path is the truth). */
async function readMeta(dir: string, place: ArtifactPlace): Promise<ArtifactMeta | null> {
  const record = await readMetaRecord(dir, place);
  return typeof record === 'object' ? record : null;
}

/**
 * The stored record, `'missing'` when there is none, or `'damaged'` when
 * the file is there but unreadable (a hand edit, a write cut short).
 */
async function readMetaRecord(dir: string, place: ArtifactPlace): Promise<ArtifactMeta | 'missing' | 'damaged'> {
  const metaPath = path.join(dir, ARTIFACT_META_FILE);
  const stat = await fs.lstat(metaPath).catch(() => null);
  if (!stat) return 'missing';
  if (!stat.isFile()) return 'damaged';
  let raw: Record<string, unknown>;
  try {
    const parsed: unknown = JSON.parse(await fs.readFile(metaPath, 'utf8'));
    if (!parsed || typeof parsed !== 'object' || Array.isArray(parsed)) return 'damaged';
    raw = parsed as Record<string, unknown>;
  } catch {
    return 'damaged';
  }
  const createdAt = str(raw.createdAt);
  if (!createdAt) return 'damaged';
  return {
    id: artifactIdOf(place),
    ...placeOf(place),
    name: str(raw.name) ?? place.slug,
    ...(str(raw.description) ? { description: str(raw.description) } : {}),
    ...(str(raw.entry) ? { entry: str(raw.entry) } : {}),
    ...(raw.scripts === true ? { scripts: true } : {}),
    createdAt,
    updatedAt: str(raw.updatedAt) ?? createdAt,
    ...(str(raw.createdBy) ? { createdBy: str(raw.createdBy) } : {}),
    ...(str(raw.updatedBy) ? { updatedBy: str(raw.updatedBy) } : {}),
  };
}

function stored(meta: ArtifactMeta): string {
  const { id: _id, slug: _slug, scope: _scope, projectId: _p, taskId: _t, ...rest } = meta;
  return `${JSON.stringify({ id: meta.id, scope: meta.scope, ...rest }, null, 2)}\n`;
}

async function folderOf(place: ArtifactPlace, create: boolean): Promise<{ dir: string; files: string } | null> {
  const root = await resolveRoot(create);
  if (!root) return null;
  const dir = path.join(root, ...placeSegments(place));
  const files = path.join(dir, ARTIFACT_FILES_DIR);
  await rejectArtifactSymlinks(root, path.join(dir, ARTIFACT_META_FILE));
  await rejectArtifactSymlinks(root, files);
  return { dir, files };
}

/** An artifact by id, or null when there is none (or it is not a well-formed one). */
export async function getArtifact(id: string): Promise<ArtifactHandle | null> {
  const place = parseArtifactId(id);
  if (!place) return null;
  const folder = await folderOf(place, false);
  if (!folder) return null;
  const meta = await readMeta(folder.dir, place);
  return meta ? { meta, ...folder } : null;
}

export interface ArtifactChanges {
  name?: string;
  description?: string;
  entry?: string;
  scripts?: boolean;
  by?: string;
}

function validEntry(entry: string | undefined): string | undefined {
  if (entry === undefined || entry === '') return undefined;
  const normalized = normalizeArtifactPath(entry);
  if (typeof normalized !== 'string') throw new Error(normalized.error.replace('`path`', '`entry`'));
  return normalized;
}

/** Record changes to an artifact's metadata (and that it was updated now). */
export async function updateArtifact(handle: ArtifactHandle, changes: ArtifactChanges = {}): Promise<ArtifactMeta> {
  const current = (await readMeta(handle.dir, placeOf(handle.meta))) ?? handle.meta;
  const next: ArtifactMeta = { ...current, updatedAt: new Date().toISOString() };
  if (str(changes.name)) next.name = str(changes.name)!;
  if (changes.description !== undefined) {
    if (str(changes.description)) next.description = str(changes.description);
    else delete next.description;
  }
  if (changes.entry !== undefined) {
    const entry = validEntry(changes.entry);
    if (entry) next.entry = entry;
    else delete next.entry;
  }
  if (changes.scripts !== undefined) {
    if (changes.scripts) next.scripts = true;
    else delete next.scripts;
  }
  if (changes.by) next.updatedBy = changes.by;
  await writeAtomic(path.join(handle.dir, ARTIFACT_META_FILE), stored(next));
  handle.meta = next;
  return next;
}

/**
 * Create an artifact, or open the one already filed under that name in that
 * scope (applying any changes given): agents come back to an artifact across
 * sessions, and a second "Benchmark dashboard" next to the first helps no one.
 */
export async function createArtifact(input: {
  name: string;
  scope: ArtifactScope;
  workspace?: WorkspaceScope;
} & Omit<ArtifactChanges, 'name'>): Promise<{ handle: ArtifactHandle; created: boolean }> {
  const name = str(input.name);
  if (!name) throw new Error('An artifact needs a `name`.');
  const place = artifactPlaceFor(input.scope, name, input.workspace);
  const folder = (await folderOf(place, true))!;
  await fs.mkdir(folder.files, { recursive: true });
  const record = await readMetaRecord(folder.dir, place);
  if (record === 'damaged') throw damagedMetaError(place, folder.dir);
  const existing = record === 'missing' ? null : record;
  if (existing) {
    const handle = { meta: existing, ...folder };
    const { by, description, entry, scripts } = input;
    if (description !== undefined || entry !== undefined || scripts !== undefined) await updateArtifact(handle, { description, entry, scripts, by });
    return { handle, created: false };
  }
  const now = new Date().toISOString();
  const meta: ArtifactMeta = {
    id: artifactIdOf(place),
    ...place,
    name,
    ...(str(input.description) ? { description: str(input.description) } : {}),
    ...(validEntry(input.entry) ? { entry: validEntry(input.entry) } : {}),
    ...(input.scripts ? { scripts: true } : {}),
    createdAt: now,
    updatedAt: now,
    ...(input.by ? { createdBy: input.by, updatedBy: input.by } : {}),
  };
  // Create-if-absent: two sessions creating the same artifact at once must
  // not both win, or the loser's links (signed over `createdAt`) go dead.
  const temporary = path.join(folder.dir, `${TEMP_PREFIX}${randomUUID()}.tmp`);
  try {
    await fs.writeFile(temporary, stored(meta), { flag: 'wx' });
    await fs.link(temporary, path.join(folder.dir, ARTIFACT_META_FILE)).catch(async (err: NodeJS.ErrnoException) => {
      // A filesystem without hard links (exFAT): O_EXCL still lets one win.
      if (!['EPERM', 'ENOTSUP', 'EOPNOTSUPP', 'ENOSYS'].includes(err.code ?? '')) throw err;
      await fs.writeFile(path.join(folder.dir, ARTIFACT_META_FILE), stored(meta), { flag: 'wx' });
    });
  } catch (err) {
    if ((err as NodeJS.ErrnoException).code !== 'EEXIST') throw err;
    const raced = await readMeta(folder.dir, place);
    if (raced) return { handle: { meta: raced, ...folder }, created: false };
    throw damagedMetaError(place, folder.dir);
  } finally {
    await fs.rm(temporary, { force: true });
  }
  return { handle: { meta, ...folder }, created: true };
}

function damagedMetaError(place: ArtifactPlace, dir: string): Error {
  return new Error(
    `Artifact ${artifactIdOf(place)} has a damaged ${ARTIFACT_META_FILE} (${path.join(dir, ARTIFACT_META_FILE)}); ` +
      'fix that file, or delete the artifact and create it again.',
  );
}

/** Delete a whole artifact, also one whose metadata is damaged. False when there was none. */
export async function deleteArtifact(id: string): Promise<boolean> {
  const place = parseArtifactId(id);
  if (!place) return false;
  const folder = await folderOf(place, false);
  if (!folder) return false;
  if ((await readMetaRecord(folder.dir, place)) === 'missing') return false;
  await fs.rm(folder.dir, { recursive: true, force: true });
  return true;
}

function targetIn(handle: ArtifactHandle, relative: string): string {
  return path.join(handle.files, ...relative.split('/'));
}

/** Write (or append to) one file of an artifact: temp file, then rename over the old one. */
export async function writeArtifactFile(
  handle: ArtifactHandle,
  relative: string,
  data: Buffer,
  options: { append?: boolean; by?: string } = {},
): Promise<{ path: string; size: number }> {
  const target = targetIn(handle, relative);
  await rejectArtifactSymlinks(handle.files, target);
  const existing = await fs.stat(target).catch(() => null);
  if (existing?.isDirectory()) throw new Error(`"${relative}" is a folder in this artifact.`);
  const content = options.append && existing ? Buffer.concat([await fs.readFile(target), data]) : data;
  if (content.length > MAX_ARTIFACT_FILE_BYTES) throw new Error(`"${relative}" would exceed the ${MAX_ARTIFACT_FILE_BYTES / (1024 * 1024)} MB limit of an artifact file.`);
  await fs.mkdir(path.dirname(target), { recursive: true });
  await writeAtomic(target, content);
  await updateArtifact(handle, { by: options.by });
  return { path: target, size: content.length };
}

/**
 * Copy a file or folder into an artifact at `relative` (`.` for the artifact
 * itself). A file goes in like a write; a folder is copied beside its place
 * and swapped in, so the place holds the copy and nothing older.
 */
export async function copyIntoArtifact(
  handle: ArtifactHandle,
  relative: string,
  source: string,
  options: { by?: string } = {},
): Promise<{ path: string; folder: boolean; size?: number }> {
  const stat = await fs.stat(source).catch(() => null);
  if (!stat) throw new Error(`\`source\` "${source}" does not exist.`);
  const realFrom = await fs.realpath(source);
  await refusePrivateSource(realFrom);
  if (stat.isFile()) {
    if (relative === '.') throw new Error('A file needs a `path` inside the artifact.');
    if (stat.size > MAX_ARTIFACT_FILE_BYTES) throw new Error(`\`source\` exceeds the ${MAX_ARTIFACT_FILE_BYTES / (1024 * 1024)} MB limit of an artifact file.`);
    const written = await writeArtifactFile(handle, relative, await fs.readFile(realFrom), options);
    return { path: written.path, folder: false, size: written.size };
  }
  if (!stat.isDirectory()) throw new Error(`\`source\` "${source}" is not a file or folder.`);
  const target = relative === '.' ? handle.files : targetIn(handle, relative);
  if (isWithin(realFrom, handle.dir) || isWithin(realFrom, target)) throw new Error('`source` holds this artifact; copy a narrower folder.');
  await rejectArtifactSymlinks(handle.dir, target);
  await fs.mkdir(path.dirname(target), { recursive: true });
  const staging = path.join(path.dirname(target), `${TEMP_PREFIX}${randomUUID()}.tmp`);
  const retired = path.join(path.dirname(target), `${TEMP_PREFIX}${randomUUID()}.old`);
  let swapped = false;
  try {
    await fs.cp(realFrom, staging, {
      recursive: true,
      filter: async (src) => {
        const s = await fs.lstat(src);
        if (s.isSymbolicLink()) throw new Error('Source folders must not contain symlinks.');
        if (s.isFile() && s.size > MAX_ARTIFACT_FILE_BYTES) throw new Error(`"${path.relative(realFrom, src)}" exceeds the limit of an artifact file.`);
        return true;
      },
    });
    const present = await fs.lstat(target).catch(() => null);
    if (present) await fs.rename(target, retired);
    try {
      await fs.rename(staging, target);
      swapped = true;
    } finally {
      // The copy could not take its place: put the old content back.
      if (!swapped && present) await fs.rename(retired, target).catch(() => undefined);
    }
  } finally {
    await fs.rm(staging, { recursive: true, force: true });
    await fs.rm(retired, { recursive: true, force: true });
  }
  await updateArtifact(handle, { by: options.by });
  return { path: target, folder: true };
}

/**
 * Refuse a source in the user's private settings folder (connection keys,
 * `.env`, server tokens), or one that holds it: an artifact link opens
 * without signing in. A session working inside that folder (the dashboard
 * chat) may still copy from its own working directory.
 */
async function refusePrivateSource(realFrom: string): Promise<void> {
  const configured = FileService.getSynagentDir();
  const privateDir = await fs.realpath(configured).catch(() => path.resolve(configured));
  if (isWithin(realFrom, privateDir) && realFrom !== privateDir && !isWithin(privateDir, realFrom)) {
    throw new Error('`source` holds the private settings folder (~/.synagent); copy a narrower folder.');
  }
  if (!isWithin(privateDir, realFrom)) return;
  const explicit = getExplicitWorkingDirectory();
  const workingDir = explicit ? await fs.realpath(explicit).catch(() => null) : null;
  if (workingDir && workingDir !== privateDir && isWithin(privateDir, workingDir) && isWithin(workingDir, realFrom)) return;
  throw new Error('`source` is in the private settings folder (~/.synagent), which holds connection keys; copy from the working directory instead.');
}

/** Remove a file or folder inside an artifact. False when nothing was there. */
export async function removeArtifactPath(handle: ArtifactHandle, relative: string, options: { by?: string } = {}): Promise<boolean> {
  const target = targetIn(handle, relative);
  // The last component may be a symlink: removing one removes the link.
  await rejectArtifactSymlinks(handle.files, target, { skipLast: true });
  if (!(await fs.lstat(target).catch(() => null))) return false;
  await fs.rm(target, { recursive: true, force: true });
  await updateArtifact(handle, { by: options.by });
  return true;
}

/** What is at `relative` in an artifact: a file, a folder, or nothing. */
export async function artifactPathKind(handle: ArtifactHandle, relative: string): Promise<'file' | 'dir' | null> {
  const target = targetIn(handle, relative);
  await rejectArtifactSymlinks(handle.files, target);
  const stat = await fs.stat(target).catch(() => null);
  return stat?.isFile() ? 'file' : stat?.isDirectory() ? 'dir' : null;
}

export interface ArtifactRead {
  content: string;
  encoding: 'utf8' | 'base64';
  size: number;
  /** Where this part starts; a text part starts on a character, so it may be a little past the offset asked for. */
  offset: number;
  /** Bytes in this part. */
  length: number;
  truncated: boolean;
  /** Where the next part starts, when there is one. */
  nextOffset?: number;
}

/** Read part of one file: text when it is UTF-8 text, base64 otherwise. */
export async function readArtifactFile(handle: ArtifactHandle, relative: string, options: { offset?: number; maxBytes?: number } = {}): Promise<ArtifactRead> {
  const target = targetIn(handle, relative);
  await rejectArtifactSymlinks(handle.files, target);
  const stat = await fs.stat(target).catch(() => null);
  if (!stat) throw new Error(`"${relative}" does not exist in this artifact.`);
  if (!stat.isFile()) throw new Error(`"${relative}" is a folder; list it with artifact_list.`);
  const asked = Math.max(0, Math.min(Math.floor(options.offset ?? 0), stat.size));
  const wanted = Math.max(0, Math.min(options.maxBytes ?? 200_000, stat.size - asked));
  // Three bytes either side, so a part can be moved onto character boundaries.
  const start = Math.max(0, asked - 3);
  const buffer = Buffer.alloc(Math.min(wanted + (asked - start) + 3, stat.size - start));
  const file = await fs.open(target, 'r');
  let read: number;
  try {
    ({ bytesRead: read } = await file.read(buffer, 0, buffer.length, start));
  } finally {
    await file.close();
  }
  const window = buffer.subarray(0, read);
  const from = asked - start;
  const to = Math.min(from + wanted, window.length);
  const text = utf8Part(window, from, to, start + window.length >= stat.size);
  const part = text ?? { begin: from, end: to, content: window.subarray(from, to).toString('base64') };
  const offset = start + part.begin;
  const length = part.end - part.begin;
  const truncated = offset + length < stat.size;
  return {
    content: text ? text.content : part.content,
    encoding: text ? 'utf8' : 'base64',
    size: stat.size,
    offset,
    length,
    truncated,
    ...(truncated ? { nextOffset: offset + length } : {}),
  };
}

const isContinuation = (byte: number) => (byte & 0xc0) === 0x80;

/**
 * Bytes `from`..`to` of `window` as text, moved onto character boundaries
 * (forward at the start, back at the end unless the file ends there), or
 * null when they are not UTF-8 text (a NUL, or an invalid sequence).
 */
function utf8Part(window: Buffer, from: number, to: number, endsFile: boolean): { begin: number; end: number; content: string } | null {
  let begin = from;
  while (begin < to && begin - from < 3 && isContinuation(window[begin])) begin++;
  let end = to;
  if (end < window.length || !endsFile) {
    while (end > begin && to - end < 3 && isContinuation(window[end] ?? 0)) end--;
  }
  // A part too small for one character takes the whole character.
  if (end === begin && to > begin) {
    end = Math.min(begin + 1, window.length);
    while (end < window.length && isContinuation(window[end])) end++;
  }
  const bytes = window.subarray(begin, end);
  if (bytes.subarray(0, 8192).includes(0)) return null;
  try {
    return { begin, end, content: new TextDecoder('utf-8', { fatal: true }).decode(bytes) };
  } catch {
    return null;
  }
}

/** The files of an artifact (or of one folder in it), by path; symlinks and half-written files left out. */
export async function listArtifactFiles(handle: ArtifactHandle, options: { under?: string; limit?: number } = {}): Promise<{ files: ArtifactFile[]; truncated: boolean }> {
  const limit = options.limit ?? 500;
  const start = options.under ? targetIn(handle, options.under) : handle.files;
  await rejectArtifactSymlinks(handle.files, start);
  const files: ArtifactFile[] = [];
  let truncated = false;
  const walk = async (dir: string): Promise<void> => {
    const entries = await fs.readdir(dir, { withFileTypes: true }).catch(() => []);
    entries.sort((a, b) => a.name.localeCompare(b.name));
    for (const e of entries) {
      if (files.length >= limit) {
        truncated = true;
        return;
      }
      if (e.name.startsWith(TEMP_PREFIX) || isAtomicWriteTemp(e.name)) continue;
      const full = path.join(dir, e.name);
      if (e.isDirectory()) await walk(full);
      else if (e.isFile()) {
        const stat = await fs.stat(full).catch(() => null);
        if (stat) files.push({ path: path.relative(handle.files, full).split(path.sep).join('/'), size: stat.size, modified: stat.mtime.toISOString() });
      }
    }
  };
  await walk(start);
  return { files, truncated };
}

/** How many files an artifact holds, their size, and the newest change. */
export async function summarizeArtifact(handle: ArtifactHandle): Promise<{ fileCount: number; size: number; modified: string; truncated?: boolean }> {
  const { files, truncated } = await listArtifactFiles(handle, { limit: 2_000 });
  return {
    fileCount: files.length,
    size: files.reduce((sum, f) => sum + f.size, 0),
    modified: files.reduce((newest, f) => (f.modified > newest ? f.modified : newest), handle.meta.updatedAt),
    ...(truncated ? { truncated } : {}),
  };
}

async function realSubdirs(dir: string): Promise<string[]> {
  const entries = await fs.readdir(dir, { withFileTypes: true }).catch(() => []);
  return entries.filter((e) => e.isDirectory() && SEGMENT.test(e.name)).map((e) => e.name).sort();
}

export interface ArtifactFilter {
  scope?: ArtifactScope;
  /** A project's artifacts: its own and its tasks'. */
  projectId?: string;
  /** One task's artifacts. */
  taskId?: string;
}

/** Artifacts on file, most recently updated first. */
export async function listArtifacts(filter: ArtifactFilter = {}): Promise<ArtifactHandle[]> {
  const root = await resolveRoot(false);
  if (!root) return [];
  const places: ArtifactPlace[] = [];
  const wants = (scope: ArtifactScope) => !filter.scope || filter.scope === scope;
  if (wants('global') && !filter.projectId && !filter.taskId) {
    for (const slug of await realSubdirs(path.join(root, 'global'))) places.push({ scope: 'global', slug });
  }
  if (wants('project') && !filter.taskId) {
    for (const projectId of await realSubdirs(path.join(root, 'projects'))) {
      if (filter.projectId && projectId !== filter.projectId) continue;
      for (const slug of await realSubdirs(path.join(root, 'projects', projectId))) places.push({ scope: 'project', projectId, slug });
    }
  }
  if (wants('task')) {
    for (const projectId of await realSubdirs(path.join(root, 'tasks'))) {
      if (filter.projectId && projectId !== filter.projectId) continue;
      for (const taskSlug of await realSubdirs(path.join(root, 'tasks', projectId))) {
        const taskId = `${projectId}:${taskSlug}`;
        if (filter.taskId && taskId !== filter.taskId) continue;
        for (const slug of await realSubdirs(path.join(root, 'tasks', projectId, taskSlug))) places.push({ scope: 'task', projectId, taskId, slug });
      }
    }
  }
  const handles: ArtifactHandle[] = [];
  for (const place of places) {
    const handle = await getArtifact(artifactIdOf(place)).catch(() => null);
    if (handle) handles.push(handle);
  }
  return handles.sort((a, b) => b.meta.updatedAt.localeCompare(a.meta.updatedAt));
}

/**
 * Delete the artifacts filed under these projects (with all their tasks) and
 * tasks: a project or task deleted, then recreated under the same name (ids
 * come from names), must not inherit them. Returns how many went.
 */
export async function purgeArtifactScopes(target: { projectIds: string[]; taskIds: string[] }): Promise<number> {
  const root = await resolveRoot(false);
  if (!root) return 0;
  let deleted = 0;
  for (const projectId of target.projectIds) {
    if (!SEGMENT.test(projectId)) continue;
    deleted += (await listArtifacts({ projectId })).length;
    await fs.rm(path.join(root, 'projects', projectId), { recursive: true, force: true });
    await fs.rm(path.join(root, 'tasks', projectId), { recursive: true, force: true });
  }
  for (const taskId of target.taskIds) {
    const split = taskId.indexOf(':');
    if (split <= 0) continue;
    const projectId = taskId.slice(0, split);
    const taskSlug = taskId.slice(split + 1);
    if (target.projectIds.includes(projectId) || !SEGMENT.test(projectId) || !SEGMENT.test(taskSlug)) continue;
    deleted += (await listArtifacts({ taskId })).length;
    await fs.rm(path.join(root, 'tasks', projectId, taskSlug), { recursive: true, force: true });
  }
  return deleted;
}

/**
 * Who may reach an artifact: a global one, anyone; a project's or task's, the
 * sessions of that project. Reading reaches further from General (the
 * dashboard, the coordinator), the way session history does.
 */
export function artifactReachableFrom(meta: ArtifactPlace, workspace: WorkspaceScope | undefined, access: 'read' | 'write'): boolean {
  if (meta.scope === 'global') return true;
  const projectId = workspace?.projectId ?? GENERAL_PROJECT_ID;
  if (meta.projectId === projectId) return true;
  return access === 'read' && projectId === GENERAL_PROJECT_ID;
}

export interface ArtifactLinkOptions {
  isDir?: boolean;
  query?: Record<string, string>;
}

export interface ArtifactLinkProvider {
  /** Absolute URL of `relative` inside the artifact; `''` is the artifact itself (its display). */
  link(meta: ArtifactMeta, relative?: string, options?: ArtifactLinkOptions): string;
}

let provider: ArtifactLinkProvider | undefined;

export function setArtifactLinkProvider(next: ArtifactLinkProvider | undefined): void {
  provider = next;
}

export function getArtifactLinkProvider(): ArtifactLinkProvider | undefined {
  return provider;
}
