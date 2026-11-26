import type { Tool } from '../../../classes/LLMExecutor.js';
import { getExplicitWorkingDirectory } from '../../../lib/working-directory.js';
import { getKnowledgeConfig, openKnowledgeBase } from '../../../services/knowledge/index.js';
import { SKILL_LIMITS } from '../../../services/knowledge/skill-format.js';
import type { KnowledgeScope } from '../../../services/knowledge/types.js';
import { approvedRepoSkills, type RepoSkill } from '../../../services/repo-skills/index.js';
import { getWorkspaceScope } from '../../../services/workspace/index.js';
import { compactFailure, compactSuccess } from '../tool-response.js';

import { findApprovedRepoSkill } from './skills-context.js';
import { isSharedSkillId, readSkillByIdOrName } from './skills-selection.js';
import { listSkills, readSkill, readSkillFiles, writeSkill, type SkillFile } from './skills-store.js';

export const SKILL_READ_TOOLS = ['skill_list', 'skill_read', 'skill_use'];
export const SKILL_WRITE_TOOLS = ['skill_add', 'skill_update'];

function text(v: unknown): string | undefined { return typeof v === 'string' ? v : undefined; }
function scope(value: unknown): { scope: KnowledgeScope; scopeId?: string } {
  const asked = value ?? 'project';
  if (asked === 'global') return { scope: 'global' };
  if (asked !== 'project' && asked !== 'task') throw new Error('scope must be global, project or task.');
  const current = getWorkspaceScope();
  const id = asked === 'project' ? current?.projectId : current?.taskId;
  if (!id) throw new Error(`This session has no ${asked} scope; choose global explicitly only for a portable skill.`);
  return { scope: asked, scopeId: id };
}
function files(value: unknown): SkillFile[] {
  const parsed = typeof value === 'string' ? JSON.parse(value) : value;
  if (!Array.isArray(parsed) || !parsed.every((f) => f && typeof f.path === 'string' && typeof f.text === 'string')) {
    throw new Error('files must be a JSON array of {path, text} objects.');
  }
  return parsed;
}

/** Approved repository skills around this call's working directory. */
function repoSkills(): RepoSkill[] {
  try { return approvedRepoSkills(getExplicitWorkingDirectory()); } catch { return []; }
}
function findRepoSkill(id: string): RepoSkill | undefined {
  try { return findApprovedRepoSkill(getExplicitWorkingDirectory(), id); } catch { return undefined; }
}
function repoSkillRow(skill: RepoSkill) {
  return { id: skill.id, name: skill.name, summary: skill.description, path: `${skill.label}/SKILL.md`, source: 'repository' };
}
function fail(error: unknown): string {
  return compactFailure(error instanceof Error ? error.message : String(error));
}

export function makeSkillTools(origin?: string): Tool[] {
  const wrap = (run: (kb: NonNullable<Awaited<ReturnType<typeof openKnowledgeBase>>['kb']>, args: Record<string, unknown>) => Promise<unknown>) =>
    async (args: Record<string, unknown>): Promise<string> => {
      try {
        if (!getKnowledgeConfig().skillsEnabled) throw new Error('Skills are disabled (skillsEnabled / SYNDATIS_KB_SKILLS_ENABLED).');
        const access = await openKnowledgeBase();
        if (!access.kb) throw new Error(access.error);
        return compactSuccess(await run(access.kb, args) as Record<string, unknown>);
      } catch (error) {
        return fail(error);
      }
    };
  const fields: Tool['parameters'] = [
    { name: 'name', type: 'string', description: 'Unique lower-case hyphenated name in this scope (at most 64 characters).', required: true },
    { name: 'summary', type: 'string', description: 'One line describing the reusable capability (at most 160 characters).', required: true },
    { name: 'when', type: 'string', description: 'When the procedure applies, including exclusions (at most 240 characters).', required: true },
    { name: 'keywords', type: 'string', description: '1–12 comma-separated applicability words or phrases; automatic search starts only when one appears in the prompt.', required: true },
    { name: 'body', type: 'string', description: `Full internal procedure, up to ${SKILL_LIMITS.body} characters. State acceptance checks and how to run any files.`, required: true },
    { name: 'files', type: 'string', description: 'Optional JSON array of {path, text}. Relative text files only, 16 files max, 32 KiB each / 128 KiB total. Stored without executing.', required: false },
    { name: 'evidence', type: 'string', description: 'How this reusable procedure was verified; a pointer, not a run transcript.', required: false },
    { name: 'scope', type: 'string', description: 'project (default), task, or explicitly global. Global checks include scripts and inherited fields.', required: false },
  ];
  const write = (update: boolean): Tool => ({
    name: update ? 'skill_update' : 'skill_add',
    description: update
      ? 'Replace a reusable procedure with a new version, preserving history. Omitted fields and files are inherited; files: [] removes files. Read the current skill first. Old versions cannot be used. Use kb_retire to stop offering a skill.'
      : 'File a durable procedure with its applicability and optional scripts/templates. It is selected automatically for matching prompts, including restricted workers and validators. List existing skills first; update a close procedure. Facts belong in kb_add, one-sentence delegation rules in guideline_add, run outcomes in activity_log. Defaults to this project.',
    parameters: update ? [
      { name: 'id', type: 'string', description: 'Current skill id.', required: true },
      { name: 'reason', type: 'string', description: 'Why the procedure changes.', required: true },
      ...fields.map((f) => ({ ...f, required: false })),
    ] : fields,
    executor: wrap(async (kb, args) => {
      const visibleTo = getWorkspaceScope();
      const old = update ? await readSkill(kb, text(args.id) ?? '', visibleTo) : undefined;
      const fileSet = args.files !== undefined ? files(args.files) : old ? await readSkillFiles(kb, old, visibleTo) : [];
      const written = await writeSkill(kb, {
        ...(args.scope !== undefined || !old ? scope(args.scope) : { scope: old.scope, scopeId: old.scopeId }),
        name: text(args.name) ?? old?.name ?? '', summary: text(args.summary) ?? old?.summary ?? '',
        when: text(args.when) ?? old?.when ?? '', body: text(args.body) ?? old?.body ?? '',
        keywords: text(args.keywords)?.split(',').map((k) => k.trim()).filter(Boolean) ?? old?.keywords ?? [],
        files: fileSet, evidence: text(args.evidence) ?? old?.evidence, origin,
      }, { id: old?.id, reason: text(args.reason), visibleTo });
      return { id: written.id, name: written.name, scope: written.scope, scopeId: written.scopeId,
        version: written.version, ...(old ? { supersedes: old.id } : {}) };
    }),
  });
  return [write(false), write(true), {
    name: 'skill_list',
    readOnly: true,
    description: 'Find shared skills (global, own project and task) and approved skills in this working directory. Search by name, /name or applicability. Pass a returned id to skill_read or skill_use.',
    parameters: [
      { name: 'query', type: 'string', description: 'Case-insensitive words to find in name, summary, applicability or keywords.', required: false },
      { name: 'page', type: 'integer', description: 'Page from 1; 20 skills per page.', required: false },
    ],
    executor: async (args: Record<string, unknown>): Promise<string> => {
      const query = (text(args.query) ?? '').trim().toLowerCase().replace(/^\/(?:skill\s+)?/, '').split(/\s+/).filter(Boolean);
      // The repository's approved skills are files and need no knowledge base.
      const repo = repoSkills().filter((s) => query.every((q) => `${s.name} ${s.description}`.toLowerCase().includes(q))).map(repoSkillRow);
      const listed = JSON.parse(await wrap(async (kb) => {
        const all = (await listSkills(kb, getWorkspaceScope())).filter((s) => query.every((q) => `${s.name} ${s.summary} ${s.when} ${s.keywords.join(' ')}`.toLowerCase().includes(q)));
        const page = Math.max(1, Math.floor(Number(args.page) || 1));
        return { count: all.length, page, pages: Math.ceil(all.length / SKILL_LIMITS.listPage), skills: all.slice((page - 1) * SKILL_LIMITS.listPage, page * SKILL_LIMITS.listPage)
          .map(({ id, name, summary, when, scope, scopeId }) => ({ id, name, summary, when, scope, scopeId })) };
      })(args)) as Record<string, unknown>;
      if (!repo.length) return JSON.stringify(listed);
      return JSON.stringify(listed.ok ? { ...listed, repositorySkills: repo } : { ok: true, repositorySkills: repo, knowledgeBase: listed.error });
    },
  }, {
    name: 'skill_read',
    readOnly: true,
    description: 'Read one current visible skill in full, including applicability, evidence and its file manifest. Files are not executed or materialized by reading. Use skill_use when the automatic selector missed a procedure you need.',
    parameters: [{ name: 'id', type: 'string', description: 'Current skill id from skill_list, exact name, or /name.', required: true }],
    executor: async (args: Record<string, unknown>): Promise<string> => {
      const ref = (text(args.id) ?? '').trim().replace(/^\//, '');
      const repo = isSharedSkillId(ref) ? undefined : findRepoSkill(ref);
      if (repo) return JSON.stringify({ ok: true, skill: { ...repoSkillRow(repo), directory: repo.directory, files: repo.files, body: repo.body } });
      return wrap(async (kb) => ({ skill: await readSkillByIdOrName(kb, ref, getWorkspaceScope()) }))(args);
    },
  }, {
    name: 'skill_use',
    description: 'Apply one current visible skill explicitly, even if automatic matching missed it. Returns its full instructions and materializes its text files in a run directory, with a visible notice. Never executes a file or grants tool permissions. Retired and superseded versions are refused.',
    parameters: [{ name: 'id', type: 'string', description: 'Current skill id from skill_list, exact name, or /name.', required: true }],
    executor: async (args: Record<string, unknown>): Promise<string> => {
      const { useRepoSkillExplicitly, useSkillExplicitly } = await import('./skills-context.js');
      const ref = (text(args.id) ?? '').trim().replace(/^\//, '');
      try {
        const repo = isSharedSkillId(ref) ? undefined : useRepoSkillExplicitly(ref);
        if (repo) return JSON.stringify({ ok: true, ...repo });
      } catch (error) {
        return fail(error);
      }
      return wrap(async (kb) => useSkillExplicitly(kb, ref))(args);
    },
  }];
}
