export const SKILL_TYPE = 'skill';
export const SKILL_FILE_TYPE = 'skill-file';
const META_TAG = 'skill-v1:';

// Product budgets: docs/skills.md; two 12k bodies fit a 26k section and a 40k bridge reply.
export const SKILL_LIMITS = Object.freeze({
  body: 12_000, name: 64, summary: 160, when: 240, keywords: 12, keyword: 64,
  files: 16, fileBytes: 32_768, totalBytes: 131_072, catalogue: 3_000,
  selected: 2, section: 26_000,
  evidence: 2_000, reason: 1_000, path: 240, listPage: 20,
});

export interface SkillFileRef { id: string; path: string; sha256: string }
export interface SkillMetadata {
  summary: string;
  when: string;
  keywords: string[];
  files: SkillFileRef[];
}

export function skillMetadataTag(meta: SkillMetadata): string {
  return META_TAG + Buffer.from(JSON.stringify(meta), 'utf8').toString('hex');
}

export function skillMetadata(tags: string[]): SkillMetadata {
  const tag = tags.find((t) => t.startsWith(META_TAG));
  if (!tag) throw new Error('Skill metadata is missing; file it with skill_add or skill_update.');
  const meta = JSON.parse(Buffer.from(tag.slice(META_TAG.length), 'hex').toString('utf8')) as SkillMetadata;
  if (typeof meta.summary !== 'string' || typeof meta.when !== 'string' ||
      !Array.isArray(meta.keywords) || !meta.keywords.every((k) => typeof k === 'string') ||
      !Array.isArray(meta.files) || !meta.files.every((f) => typeof f.id === 'string' && typeof f.path === 'string' && typeof f.sha256 === 'string')) {
    throw new Error('Skill metadata is invalid.');
  }
  return meta;
}

export function skillSearchText(title: string, tags: string[]): string {
  const meta = skillMetadata(tags);
  return `${title}\n${meta.summary}\n${meta.when}\n${meta.keywords.join(' ')}`;
}
