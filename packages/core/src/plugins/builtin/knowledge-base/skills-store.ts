import { createHash } from 'node:crypto';

import { type KnowledgeBase, scopeFilter } from '../../../services/knowledge/KnowledgeBase.js';
import { SKILL_FILE_TYPE, SKILL_LIMITS, SKILL_TYPE, skillMetadata, skillMetadataTag, type SkillMetadata } from '../../../services/knowledge/skill-format.js';
import type { KnowledgeEntry, KnowledgeScope, ScopeVisibility } from '../../../services/knowledge/types.js';

import { checkGlobalFields } from './write-policy.js';

export interface Skill extends SkillMetadata {
  id: string;
  name: string;
  body: string;
  scope: KnowledgeScope;
  scopeId?: string;
  version: number;
  evidence?: string;
}
export interface SkillFile { path: string; text: string }
export interface SkillInput {
  name: string;
  summary: string;
  when: string;
  keywords: string[];
  body: string;
  files?: SkillFile[];
  evidence?: string;
  scope: KnowledgeScope;
  scopeId?: string;
  origin?: string;
}

function bounded(value: string, field: string, cap: number): void {
  if (typeof value !== 'string' || !value.trim() || value.length > cap) {
    throw new Error(`${field} must contain 1–${cap} characters.`);
  }
}

export function skillFilePath(value: string): string {
  if (typeof value !== 'string' || !value || value.length > SKILL_LIMITS.path ||
      /[\\:\x00-\x1f\x7f]/.test(value) || value.startsWith('/') ||
      value.split('/').some((p) => !p || p === '.' || p === '..' || p.trim() !== p)) {
    throw new Error('Skill file path must be relative, at most 240 characters, without traversal, controls or backslashes.');
  }
  return value;
}

export function validateSkill(input: SkillInput): void {
  bounded(input.name, 'name', SKILL_LIMITS.name);
  if (!/^[a-z0-9]+(?:-[a-z0-9]+)*$/.test(input.name)) throw new Error('Skill name must be lower-case words separated by hyphens.');
  bounded(input.summary, 'summary', SKILL_LIMITS.summary);
  bounded(input.when, 'when', SKILL_LIMITS.when);
  if (/[\r\n]/.test(input.summary + input.when)) throw new Error('summary and when must each be one line.');
  bounded(input.body, 'body', SKILL_LIMITS.body);
  if (input.evidence !== undefined && input.evidence.length > SKILL_LIMITS.evidence) throw new Error('Skill evidence must be at most 2000 characters; cite the report instead.');
  if (!Array.isArray(input.keywords) || !input.keywords.length || input.keywords.length > SKILL_LIMITS.keywords) {
    throw new Error(`Use 1–${SKILL_LIMITS.keywords} applicability keywords or phrases.`);
  }
  input.keywords.forEach((k) => bounded(k, 'keyword', SKILL_LIMITS.keyword));
  const files = input.files ?? [];
  if (files.length > SKILL_LIMITS.files) throw new Error(`A skill may carry at most ${SKILL_LIMITS.files} files.`);
  const paths: string[] = [];
  let bytes = 0;
  for (const file of files) {
    const path = skillFilePath(file.path);
    if (paths.some((p) => p.toLowerCase() === path.toLowerCase() ||
        p.toLowerCase().startsWith(path.toLowerCase() + '/') || path.toLowerCase().startsWith(p.toLowerCase() + '/'))) {
      throw new Error(`Skill file path collision: ${path}.`);
    }
    paths.push(path);
    if (typeof file.text !== 'string' || /[\x00-\x08\x0b\x0c\x0e-\x1f\x7f]/.test(file.text) ||
        Buffer.from(file.text, 'utf8').toString('utf8') !== file.text) throw new Error('Skill files must be valid UTF-8 text, without binary control bytes.');
    const size = Buffer.byteLength(file.text, 'utf8');
    if (size > SKILL_LIMITS.fileBytes) throw new Error(`Skill file '${path}' exceeds ${SKILL_LIMITS.fileBytes} UTF-8 bytes.`);
    bytes += size;
  }
  if (bytes > SKILL_LIMITS.totalBytes) throw new Error(`Skill files exceed ${SKILL_LIMITS.totalBytes} UTF-8 bytes in total.`);
  checkGlobalFields(input.scope, input.name, input.summary, input.when, input.body, input.evidence,
    ...input.keywords, ...files.flatMap((f) => [f.path, f.text]));
}

export function toSkill(entry: KnowledgeEntry): Skill {
  if (entry.type !== SKILL_TYPE || entry.status !== 'active') throw new Error('Skill is not current.');
  return { ...skillMetadata(entry.tags), id: entry.id, name: entry.title, body: entry.content,
    scope: entry.scope, scopeId: entry.scopeId, version: entry.version, evidence: entry.evidence };
}

export async function readSkill(kb: KnowledgeBase, id: string, visibleTo?: ScopeVisibility): Promise<Skill> {
  const entry = await kb.get(id);
  if (!entry || !scopeFilter({ visibleTo })(entry) || entry.type !== SKILL_TYPE || entry.status !== 'active') {
    throw new Error('Current skill is unavailable in this session scope.');
  }
  return toSkill(entry);
}

export async function listSkills(kb: KnowledgeBase, visibleTo?: ScopeVisibility): Promise<Skill[]> {
  const rows = (await kb.liveMetadata()).filter((e) => e.type === SKILL_TYPE && e.status === 'active' && scopeFilter({ visibleTo })(e));
  const result: Skill[] = [];
  for (const row of rows) {
    const entry = await kb.get(row.id);
    if (entry && entry.status === 'active' && scopeFilter({ visibleTo })(entry)) result.push(toSkill(entry));
  }
  return result.sort((a, b) => a.name.localeCompare(b.name) || a.id.localeCompare(b.id));
}

export function fileHash(text: string): string { return createHash('sha256').update(text, 'utf8').digest('hex'); }

export async function readSkillFiles(kb: KnowledgeBase, skill: Skill, visibleTo?: ScopeVisibility): Promise<SkillFile[]> {
  const current = await readSkill(kb, skill.id, visibleTo);
  const files: SkillFile[] = [];
  for (const ref of current.files) {
    const entry = await kb.get(ref.id);
    if (!entry || entry.type !== SKILL_FILE_TYPE || entry.status !== 'active' ||
        entry.scope !== current.scope || entry.scopeId !== current.scopeId || !scopeFilter({ visibleTo })(entry)) {
      throw new Error('Skill file is unavailable in this session scope.');
    }
    const { text } = JSON.parse(entry.content) as { text: string };
    if (typeof text !== 'string' || fileHash(text) !== ref.sha256) throw new Error('Skill file checksum mismatch.');
    files.push({ path: ref.path, text });
  }
  validateSkill({ ...current, files });
  return files;
}

type WriteOptions = { id?: string; reason?: string; visibleTo?: ScopeVisibility };
const writes = new WeakMap<KnowledgeBase, Promise<unknown>>();

export function writeSkill(kb: KnowledgeBase, input: SkillInput, options: WriteOptions = {}): Promise<Skill> {
  const next = (writes.get(kb) ?? Promise.resolve()).catch(() => {}).then(() => writeSkillVersion(kb, input, options));
  writes.set(kb, next);
  return next;
}

async function writeSkillVersion(kb: KnowledgeBase, input: SkillInput, options: WriteOptions): Promise<Skill> {
  validateSkill(input);
  if (options.id) {
    await readSkill(kb, options.id, options.visibleTo);
    bounded(options.reason ?? '', 'reason', SKILL_LIMITS.reason);
    checkGlobalFields(input.scope, options.reason);
  }
  const existing = await kb.query({ type: SKILL_TYPE, scope: input.scope, scopeId: input.scopeId,
    visibleTo: options.visibleTo, includeAllScopes: true, limit: 10_000 });
  if (existing.some((e) => e.id !== options.id && e.title === input.name)) throw new Error('A skill with this name exists in this scope; use skill_update.');
  const staged: string[] = [];
  try {
    const meta: SkillMetadata = { summary: input.summary, when: input.when, keywords: [...new Set(input.keywords.map((k) => k.toLowerCase().trim()))], files: [] };
    for (const file of input.files ?? []) {
      const entry = await kb.add({ scope: input.scope, scopeId: input.scopeId, type: SKILL_FILE_TYPE,
        topic: input.name, title: file.path, content: JSON.stringify({ text: file.text }), origin: input.origin });
      staged.push(entry.id);
      meta.files.push({ id: entry.id, path: file.path, sha256: fileHash(file.text) });
    }
    const fields = { scope: input.scope, scopeId: input.scopeId, type: SKILL_TYPE, subtype: 'v1',
      topic: input.name, title: input.name, content: input.body, evidence: input.evidence,
      tags: [skillMetadataTag(meta)], origin: input.origin };
    const entry = options.id ? await kb.update(options.id, fields, options.reason!, input.origin) : await kb.add(fields);
    return toSkill(entry);
  } catch (error) {
    // A failed supersession can have published the new parent; never delete files it references.
    const parents = await kb.query({ type: SKILL_TYPE, includeAllScopes: true, limit: 10_000 });
    const referenced = new Set(parents.flatMap((p) => skillMetadata(p.tags).files.map((f) => f.id)));
    for (const id of staged) if (!referenced.has(id)) await kb.deleteEntry(id);
    throw error;
  }
}
