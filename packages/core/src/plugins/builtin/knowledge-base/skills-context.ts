import { AsyncLocalStorage } from 'node:async_hooks';

import { getSessionContext } from '../../../lib/session-context.js';
import { FileService } from '../../../services/FileService.js';
import { getKnowledgeConfig, getReadyKnowledgeBase, type KnowledgeAccess, type KnowledgeBase, type ScopeVisibility } from '../../../services/knowledge/index.js';
import { SKILL_LIMITS } from '../../../services/knowledge/skill-format.js';

import { SkillFiles } from './skills-files.js';
import { renderSkillCatalogue, selectSkills, skillCatalogue, type SkillSelection } from './skills-selection.js';
import { readSkill, type Skill } from './skills-store.js';

export interface SkillContextOptions {
  visibleTo?: ScopeVisibility;
  workingDirectory?: string;
  notice?: (message: string) => void;
  sessionId?: string;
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
  private active = new Map<string, { skill: Skill; section: string }>();
  private options: SkillContextOptions = {};
  private catalogue = '';
  private sentCatalogue = '';
  section = '';
  delta = '';

  async prepare(prompt: string, options: SkillContextOptions = {},
    open: () => Promise<KnowledgeAccess> = readyKnowledgeBase): Promise<string> {
    this.delta = '';
    if (!getKnowledgeConfig().skillsEnabled) { this.section = ''; return ''; }
    if (this.options.workingDirectory !== options.workingDirectory && this.active.size) {
      await this.files.dispose().catch(() => {});
      this.active.clear();
    }
    this.options = options;
    if (options.sessionId) sessions.set(options.sessionId, this);
    try {
      const { kb } = await open();
      if (!kb) { this.section = ''; return ''; }
      const catalogue = await skillCatalogue(kb, options.visibleTo);
      const visible = new Set(catalogue.skills.map((s) => s.id));
      for (const id of this.active.keys()) if (!visible.has(id)) this.active.delete(id);
      await this.files.retain(visible);
      this.catalogue = renderSkillCatalogue(catalogue.skills);
      const selected = await selectSkills(kb, prompt, catalogue, options.visibleTo, this.decisions);
      const additions: string[] = [];
      for (const skill of selected.skills) {
        if (this.active.has(skill.id)) continue;
        try {
          const applied = await this.apply(kb, skill);
          if (applied.fresh) additions.push(applied.section);
        } catch { /* Invalid files or an unavailable version do not block the prompt. */ }
      }
      this.section = this.assemble([...this.active.values()].map((s) => s.section));
      this.delta = this.assemble(additions, this.sentCatalogue !== this.catalogue);
      this.sentCatalogue = this.catalogue;
      if (selected.deferred.length) {
        const message = `Skill limit: apply ${selected.deferred.join(', ')} with skill_use (at most ${SKILL_LIMITS.selected} procedures per prompt).`;
        this.options.notice?.(message);
      }
      return this.section;
    } catch {
      this.section = '';
      this.delta = '';
      return '';
    }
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
    this.active.delete(skill.id);
    for (const [id, value] of this.active) if (value.skill.name === skill.name) this.active.delete(id);
    while (this.active.size >= SKILL_LIMITS.selected || [...this.active.values()].reduce((n, v) => n + v.section.length + 2, section.length) > SKILL_LIMITS.section) {
      this.active.delete(this.active.keys().next().value!);
    }
    this.active.set(skill.id, { skill, section });
    const fresh = !this.seen.has(skill.id);
    if (fresh) {
      this.seen.add(skill.id);
      this.options.notice?.(`Applied skill “${skill.name}” (v${skill.version})${directory ? `; files: ${directory}` : ''}.`);
    }
    return { section, fresh, directory };
  }

  async use(kb: KnowledgeBase, id: string): Promise<{ instruction: string; directory?: string }> {
    const skill = await readSkill(kb, id, this.options.visibleTo);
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
    this.delta = '';
    this.catalogue = '';
    this.sentCatalogue = '';
  }
}

export async function useSkillExplicitly(kb: KnowledgeBase, id: string): Promise<{ instruction: string; directory?: string }> {
  const sessionId = getSessionContext()?.sessionId;
  const context = executing.getStore() ?? (sessionId ? sessions.get(sessionId) : undefined);
  if (!context) throw new Error('skill_use needs an active agent session to materialize files and show a notice; skill_read can read the procedure here.');
  return context.use(kb, id);
}
