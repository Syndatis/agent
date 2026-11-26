import { AsyncLocalStorage } from 'node:async_hooks';

import { getSessionContext } from '../../../lib/session-context.js';
import { getExplicitWorkingDirectory } from '../../../lib/working-directory.js';
import { FileService } from '../../../services/FileService.js';
import { getKnowledgeConfig, getReadyKnowledgeBase, type KnowledgeAccess, type KnowledgeBase, type ScopeVisibility } from '../../../services/knowledge/index.js';
import { SKILL_LIMITS } from '../../../services/knowledge/skill-format.js';
import { approvedRepoSkills, repoSkillStates, type RepoSkill, type RepoSkillDir } from '../../../services/repo-skills/index.js';

import { SkillFiles } from './skills-files.js';
import { readSkillByIdOrName, renderSkillCatalogue, selectSkills, skillCatalogue, type SkillSelection } from './skills-selection.js';
import { readSkill, type Skill } from './skills-store.js';

export interface SkillContextOptions {
  visibleTo?: ScopeVisibility;
  workingDirectory?: string;
  notice?: (message: string) => void;
  sessionId?: string;
  /**
   * Skills from the repository around `workingDirectory` that the user
   * approved (`services/repo-skills`). `false` leaves them out (a workflow
   * with no folder of its own); `excludeKinds` leaves out the folders the
   * agent's own CLI already lists.
   */
  repoSkills?: false | { excludeKinds?: readonly RepoSkillDir[] };
}

/** Room the repository-skill rows take in the catalogue. */
const REPO_CATALOGUE_CHARS = 2_000;

export function renderRepoSkillCatalogue(skills: RepoSkill[]): string {
  if (!skills.length) return '';
  const header = '## Repository skills\nSkills this repository carries, approved by the user. Apply one with /skill <name> or skill_use with its name, or read its SKILL.md.\n';
  let out = header;
  let shown = 0;
  for (const skill of skills) {
    const description = skill.description.length > 200 ? `${skill.description.slice(0, 200)}…` : skill.description;
    const row = `- ${skill.name}: ${description} (${skill.label}/SKILL.md)\n`;
    if (out.length + row.length + 40 > REPO_CATALOGUE_CHARS) break;
    out += row;
    shown++;
  }
  return out + (shown < skills.length ? `(${skills.length - shown} more; skill_list lists them.)\n` : '');
}

function escapeRegExp(text: string): string { return text.replace(/[.*+?^${}()|[\]\\]/g, '\\$&'); }

/**
 * Repository skills a prompt asks for by command: `/skill <name>` or
 * `/<name>`, as in Claude Code. Their names are often plain words (`pdf`,
 * `debug`), so mentioning one is not asking for it.
 */
function requestedRepoSkills(prompt: string, skills: RepoSkill[]): RepoSkill[] {
  return skills.filter((skill) => {
    const name = escapeRegExp(skill.name);
    return new RegExp(`(?:^|\\s)/(?:skill\\s+)?${name}(?=$|[\\s.,;:!?)])`, 'i').test(prompt);
  });
}

function repoSkillSection(skill: RepoSkill): string {
  const body = skill.body.length > SKILL_LIMITS.body
    ? `${skill.body.slice(0, SKILL_LIMITS.body)}\n…[cut: read the rest of ${skill.label}/SKILL.md with fs_read]`
    : skill.body;
  return `## Applied skill: ${skill.name}\nRepository skill, approved by the user: ${skill.label}/SKILL.md. Folder: ${skill.directory}\n` +
    `Paths in it are relative to that folder. Run files only when the task and your tools permit it.\n${body}`;
}
async function readyKnowledgeBase(): Promise<KnowledgeAccess> {
  const kb = getReadyKnowledgeBase();
  return kb ? { kb } : { error: 'Knowledge base is not ready.' };
}

const executing = new AsyncLocalStorage<SkillContext>();
const sessions = new Map<string, SkillContext>();

export function runWithSkillContext<T>(context: SkillContext, fn: () => T): T { return executing.run(context, fn); }

export class SkillContext {
  private readonly files = new SkillFiles();
  private readonly decisions = new Map<string, SkillSelection>();
  private readonly seen = new Set<string>();
  private active = new Map<string, { name: string; section: string }>();
  private options: SkillContextOptions = {};
  /** Approved repository skills at the last prepare. */
  private repo: RepoSkill[] = [];
  private catalogue = '';
  private sentCatalogue = '';
  section = '';

  /** Bind explicit skill calls even on a CLI goal turn, whose input must stay verbatim. */
  async bind(options: SkillContextOptions): Promise<void> {
    if (this.options.workingDirectory !== options.workingDirectory && this.active.size) {
      await this.files.dispose().catch(() => {});
      this.active.clear();
    }
    this.options = options;
    if (options.sessionId) sessions.set(options.sessionId, this);
  }

  /** The skills section for `prompt`: every procedure applied so far, with the catalogue. */
  async prepare(prompt: string, options: SkillContextOptions = {},
    open: () => Promise<KnowledgeAccess> = readyKnowledgeBase): Promise<string> {
    return (await this.prepareTurn(prompt, options, open)).section;
  }

  /**
   * {@link prepare}, plus `delta`: only what this call added (newly applied
   * procedures, and the catalogue when it changed since the last call), for an
   * input that carries skills turn by turn instead of in a system prompt.
   */
  async prepareTurn(prompt: string, options: SkillContextOptions = {},
    open: () => Promise<KnowledgeAccess> = readyKnowledgeBase): Promise<{ section: string; delta: string }> {
    await this.bind(options);
    const additions: string[] = [];
    const catalogues: string[] = [];
    // The repository's own skills need no knowledge base: they are files.
    this.repo = options.repoSkills === false ? [] : approvedRepoSkills(options.workingDirectory, options.repoSkills ?? {});
    const approved = new Set(this.repo.map((r) => r.id));
    for (const id of [...this.active.keys()]) if (id.startsWith('repo:') && !approved.has(id)) this.active.delete(id);
    let kbOk = false;
    if (getKnowledgeConfig().skillsEnabled) {
      try {
        const { kb } = await open();
        if (kb) {
          const catalogue = await skillCatalogue(kb, options.visibleTo);
          const visible = new Set(catalogue.skills.map((s) => s.id));
          for (const id of [...this.active.keys()]) if (!id.startsWith('repo:') && !visible.has(id)) this.active.delete(id);
          await this.files.retain(visible);
          catalogues.push(renderSkillCatalogue(catalogue.skills));
          const selected = await selectSkills(kb, prompt, catalogue, options.visibleTo, this.decisions);
          for (const skill of selected.skills) {
            if (this.active.has(skill.id)) continue;
            try {
              const applied = await this.apply(kb, skill);
              if (applied.fresh) additions.push(applied.section);
            } catch { /* Invalid files or an unavailable version do not block the prompt. */ }
          }
          if (selected.deferred.length) {
            const message = `Skill limit: apply ${selected.deferred.join(', ')} with skill_use (at most ${SKILL_LIMITS.selected} procedures per prompt).`;
            this.options.notice?.(message);
          }
          kbOk = true;
        }
      } catch { /* A base that cannot be read leaves its skills out; the repository's still count. */ }
    }
    if (!kbOk) for (const id of [...this.active.keys()]) if (!id.startsWith('repo:')) this.active.delete(id);
    catalogues.push(renderRepoSkillCatalogue(this.repo));
    for (const skill of requestedRepoSkills(prompt, this.repo)) {
      if (this.active.has(skill.id)) continue;
      const applied = this.applyRepo(skill);
      if (applied.fresh) additions.push(applied.section);
    }
    this.catalogue = catalogues.filter(Boolean).join('\n\n');
    this.section = this.assemble([...this.active.values()].map((s) => s.section));
    const delta = this.assemble(additions, this.sentCatalogue !== this.catalogue);
    this.sentCatalogue = this.catalogue;
    return { section: this.section, delta };
  }

  /** The procedures applied so far, without the catalogue. */
  get procedures(): string {
    return [...this.active.values()].map((s) => s.section).join('\n\n');
  }

  private assemble(bodies: string[], catalogue = true): string {
    return [catalogue ? this.catalogue : '', ...bodies].filter(Boolean).join('\n\n');
  }

  private async apply(kb: KnowledgeBase, selected: Skill): Promise<{ section: string; fresh: boolean; directory?: string }> {
    const skill = await readSkill(kb, selected.id, this.options.visibleTo);
    const directory = await this.files.materialize(kb, skill, this.options.workingDirectory ?? FileService.getSynagentDir(), this.options.visibleTo);
    const section = `## Applied skill: ${skill.name}\nScope: ${skill.scope}; version: ${skill.version}; id: ${skill.id}.\n` +
      (directory ? `Files: ${directory}\nRun files only when the task and your tools permit it.\n` : '') + skill.body;
    if (section.length > SKILL_LIMITS.section) throw new Error('Skill section exceeds the prompt budget.');
    this.activate(skill.id, skill.name, section);
    const fresh = !this.seen.has(skill.id);
    if (fresh) {
      this.seen.add(skill.id);
      this.options.notice?.(`Applied skill “${skill.name}” (v${skill.version})${directory ? `; files: ${directory}` : ''}.`);
    }
    return { section, fresh, directory };
  }

  /** Put a procedure in the active set, displacing older ones past the budget. */
  private activate(id: string, name: string, section: string): void {
    this.active.delete(id);
    for (const [other, value] of this.active) if (value.name === name) this.active.delete(other);
    while (this.active.size >= SKILL_LIMITS.selected || [...this.active.values()].reduce((n, v) => n + v.section.length + 2, section.length) > SKILL_LIMITS.section) {
      this.active.delete(this.active.keys().next().value!);
    }
    this.active.set(id, { name, section });
  }

  private applyRepo(skill: RepoSkill): { section: string; fresh: boolean } {
    const section = repoSkillSection(skill);
    this.activate(skill.id, skill.name, section);
    // Keyed by contents: a skill approved again after a change is announced again.
    const key = `${skill.id}:${skill.hash}`;
    const fresh = !this.seen.has(key);
    if (fresh) {
      this.seen.add(key);
      this.options.notice?.(`Applied repository skill “${skill.name}” (${skill.label}).`);
    }
    return { section, fresh };
  }

  /**
   * A repository skill by id or name, for `skill_use`: undefined when none
   * by that name exists here, an error when one exists but is not approved.
   */
  private findRepo(idOrName: string): RepoSkill | undefined {
    const wanted = idOrName.trim();
    // A CLI-native folder is omitted from its prompt, but skill_list still offers its approved IDs.
    const found = this.options.repoSkills === false ? undefined : findApprovedRepoSkill(this.options.workingDirectory, wanted);
    if (found) return found;
    if (wanted.startsWith('repo:') || repoSkillStates(this.options.workingDirectory).some((s) => repoSkillNamed(s.skill, wanted))) {
      throw new Error(`Repository skill “${wanted}” has not been approved by the user, so it is not offered. The user is asked about it at the start of a chat in this repository; its SKILL.md can still be read as a file.`);
    }
    return undefined;
  }

  /** Apply a repository skill named by `skill_use`; undefined when no such skill exists here. */
  useRepo(idOrName: string): { instruction: string; directory: string } | undefined {
    const skill = this.findRepo(idOrName);
    if (!skill) return undefined;
    const result = this.applyRepo(skill);
    this.section = this.assemble([...this.active.values()].map((v) => v.section));
    if (!result.fresh) this.options.notice?.(`Used repository skill “${skill.name}” explicitly.`);
    return { instruction: result.section, directory: skill.directory };
  }

  async use(kb: KnowledgeBase, id: string): Promise<{ instruction: string; directory?: string }> {
    const skill = await readSkillByIdOrName(kb, id, this.options.visibleTo);
    const result = await this.apply(kb, skill);
    this.section = this.assemble([...this.active.values()].map((v) => v.section));
    if (!result.fresh) this.options.notice?.(`Used skill “${skill.name}” (v${skill.version}) explicitly.`);
    return { instruction: result.section, ...(result.directory ? { directory: result.directory } : {}) };
  }

  async dispose(): Promise<void> {
    for (const [id, context] of sessions) if (context === this) sessions.delete(id);
    await this.files.dispose();
    this.active.clear();
    this.seen.clear();
    this.decisions.clear();
    this.section = '';
    this.catalogue = '';
    this.sentCatalogue = '';
  }
}

/** Whether `skill` is the one `wanted` names: its id, or its name in any case. */
function repoSkillNamed(skill: RepoSkill, wanted: string): boolean {
  return skill.id === wanted || skill.name.toLowerCase() === wanted.toLowerCase();
}

/** The approved repository skill around `directory` that `idOrName` names, by id or by name. */
export function findApprovedRepoSkill(directory: string | undefined, idOrName: string): RepoSkill | undefined {
  const wanted = idOrName.trim();
  return wanted ? approvedRepoSkills(directory).find((s) => repoSkillNamed(s, wanted)) : undefined;
}

function activeContext(): SkillContext | undefined {
  const sessionId = getSessionContext()?.sessionId;
  return executing.getStore() ?? (sessionId ? sessions.get(sessionId) : undefined);
}

export async function useSkillExplicitly(kb: KnowledgeBase, id: string): Promise<{ instruction: string; directory?: string }> {
  const context = activeContext();
  if (!context) throw new Error('skill_use needs an active agent session to materialize files and show a notice; skill_read can read the procedure here.');
  return context.use(kb, id);
}

/**
 * `skill_use` on a repository skill, which needs no knowledge base. Undefined
 * when the id or name is not a repository skill here.
 */
export function useRepoSkillExplicitly(id: string): { instruction: string; directory: string } | undefined {
  const context = activeContext();
  if (context) return context.useRepo(id);
  // No agent context (a bare bridge call): a read, with nothing applied.
  const skill = findApprovedRepoSkill(getExplicitWorkingDirectory(), id);
  return skill ? { instruction: repoSkillSection(skill), directory: skill.directory } : undefined;
}
