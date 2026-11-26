import { createHash } from 'node:crypto';

import { type KnowledgeBase, scopeFilter } from '../../../services/knowledge/KnowledgeBase.js';
import { SKILL_LIMITS, SKILL_TYPE } from '../../../services/knowledge/skill-format.js';
import type { ScopeVisibility } from '../../../services/knowledge/types.js';

import { listSkills, readSkill, type Skill } from './skills-store.js';

// Calibrated on a CPU mxbai replay of 31 prompts: 12 TP / 0 FP / 1 FN at .72 (the replay set is
// test/unit/fixtures/skillCalibration.json). Automatic selection also requires a keyword match: without
// one, the same replay gained no true positive at 0.74 through 0.8, and the worst non-gold, non-keyword
// score was 0.73, two hundredths under a 0.75 floor, on a five-skill prototype catalogue.
export const SKILL_MIN_RELEVANCE = 0.72;
// Memory budgets, not relevance estimates: bounded identical-prompt decisions and one search's results.
export const SKILL_DECISION_CACHE_SIZE = 128;
export const SKILL_SEARCH_LIMIT = 50;

export interface SkillCatalogue { fingerprint: string; skills: Skill[] }
const catalogues = new WeakMap<KnowledgeBase, Map<string, SkillCatalogue>>();

export async function skillCatalogue(kb: KnowledgeBase, visibleTo?: ScopeVisibility): Promise<SkillCatalogue> {
  const visible = scopeFilter({ visibleTo });
  const rows = (await kb.liveMetadata()).filter((r) => r.type === SKILL_TYPE && r.status === 'active' && visible(r));
  const fingerprint = rows.map((r) => `${r.id}:${r.updatedAt}`).sort().join('|');
  const key = JSON.stringify(visibleTo ?? {});
  let byScope = catalogues.get(kb);
  if (!byScope) catalogues.set(kb, byScope = new Map());
  const cached = byScope.get(key);
  if (cached?.fingerprint === fingerprint) return cached;
  const catalogue = { fingerprint, skills: rows.length ? await listSkills(kb, visibleTo) : [] };
  if (byScope.size >= SKILL_DECISION_CACHE_SIZE) byScope.delete(byScope.keys().next().value!);
  byScope.set(key, catalogue);
  return catalogue;
}

function mentionsSkillTerm(prompt: string, term: string): boolean {
  const escaped = term.toLowerCase().replace(/[.*+?^${}()|[\]\\]/g, '\\$&');
  return new RegExp(`(?:^|[^a-z0-9_-])${escaped}(?=$|[^a-z0-9_-])`, 'i').test(prompt);
}

function explicitlyNamesSkill(prompt: string, skill: Skill): boolean {
  return mentionsSkillTerm(prompt, skill.name) || mentionsSkillTerm(prompt, skill.name.replace(/-/g, ' '));
}

export function renderSkillCatalogue(skills: Skill[]): string {
  if (!skills.length) return '';
  const header = '## Available skills\nUse /skill <name>, name the procedure in your request, or call skill_use by id when available. User constraints and tool permissions take precedence.\n';
  const footer = '\nMore: skill_list lists every visible skill and its applicability.';
  let out = header;
  let shown = 0;
  for (const skill of skills) {
    const row = `- ${skill.name} (${skill.scope}, id ${skill.id}): ${skill.summary} When: ${skill.when}\n`;
    if (out.length + row.length + footer.length + 40 > SKILL_LIMITS.catalogue) break;
    out += row;
    shown++;
  }
  return out + (shown < skills.length ? `(${skills.length - shown} more skills.)${footer}` : '');
}

export interface SkillSelection { skills: Skill[]; explicit: string[]; deferred: string[] }
const priority = (s: Skill) => s.scope === 'task' ? 2 : s.scope === 'project' ? 1 : 0;
export const isSharedSkillId = (s: string): boolean => /^[a-f\d]{8}-(?:[a-f\d]{4}-){3}[a-f\d]{12}$/i.test(s);

export async function readSkillByIdOrName(kb: KnowledgeBase, ref: string, visibleTo?: ScopeVisibility): Promise<Skill> {
  if (isSharedSkillId(ref)) return readSkill(kb, ref, visibleTo);
  const { skills } = await skillCatalogue(kb, visibleTo);
  const match = skills.filter((s) => s.name === ref.toLowerCase()).sort((a, b) => priority(b) - priority(a))[0];
  if (!match) throw new Error('Current skill is unavailable in this session scope.');
  return readSkill(kb, match.id, visibleTo);
}

export async function selectSkills(kb: KnowledgeBase, prompt: string, catalogue: SkillCatalogue,
  visibleTo?: ScopeVisibility, decisions?: Map<string, SkillSelection>): Promise<SkillSelection> {
  const key = createHash('sha256').update(JSON.stringify([visibleTo, catalogue.fingerprint, prompt])).digest('hex');
  const cached = decisions?.get(key);
  if (cached) return cached;
  const position = (s: Skill) => {
    const positions = [s.name, s.name.replace(/-/g, ' ')].map((n) => prompt.toLowerCase().indexOf(n)).filter((i) => i >= 0);
    return Math.min(...positions);
  };
  const explicit = catalogue.skills.filter((s) => explicitlyNamesSkill(prompt, s))
    .sort((a, b) => a.name === b.name ? priority(b) - priority(a)
      : position(a) - position(b) || a.name.localeCompare(b.name));
  const explicitNames = new Set(explicit.map((s) => s.name));
  const candidates = catalogue.skills.filter((s) => !explicitNames.has(s.name) && s.keywords.some((k) => mentionsSkillTerm(prompt, k)));
  const selected = [...explicitNames].map((name) => explicit.find((s) => s.name === name)!);
  if (selected.length < SKILL_LIMITS.selected && candidates.length) {
    const allowed = new Set(candidates.map((s) => s.id));
    const hits = await kb.query({ type: SKILL_TYPE, text: prompt, visibleTo, minRelevance: SKILL_MIN_RELEVANCE, limit: SKILL_SEARCH_LIMIT });
    for (const hit of hits) {
      if (!allowed.has(hit.id) || hit.relevance === undefined || hit.relevance < SKILL_MIN_RELEVANCE) continue;
      const skill = candidates.find((s) => s.id === hit.id)!;
      if (!selected.some((s) => s.name === skill.name)) selected.push(skill);
      if (selected.length >= SKILL_LIMITS.selected) break;
    }
  }
  const result = { skills: selected.slice(0, SKILL_LIMITS.selected), explicit: [...explicitNames],
    deferred: selected.slice(SKILL_LIMITS.selected).map((s) => s.name) };
  if (decisions) {
    if (decisions.size >= SKILL_DECISION_CACHE_SIZE) decisions.delete(decisions.keys().next().value!);
    decisions.set(key, result);
  }
  return result;
}
