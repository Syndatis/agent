/**
 * Skills from the repository a session works in.
 *
 * Found in `.claude/skills`, `.agents/skills` and `.codex/skills` from the
 * checkout's root down to the working directory, scanned (`scan.ts`), and
 * offered to agents only once the user has approved them at their current
 * content. A top-level chat asks before its turn (`repoSkillReview`); a
 * delegate, persona or workflow never asks and sees approved skills only.
 * `SYNDATIS_REPO_SKILLS_DISABLED=1` switches the whole mechanism off.
 */
import { getRepoSkillRecord, setRepoSkillRecord, type RepoSkillRecord } from './approvals.js';
import { discoverRepoSkills, type RepoSkill, type RepoSkillDir } from './discover.js';
import { isClean, type ScanFinding } from './scan.js';

export { REPO_SKILL_DIRS, REPO_SKILL_LIMITS, discoverRepoSkills, parseSkillMarkdown, readRepoSkill, type RepoSkill, type RepoSkillDir } from './discover.js';
export { getRepoSkillRecord, repoSkillsFile, setRepoSkillRecord, type RepoSkillDecision, type RepoSkillRecord } from './approvals.js';
export { isClean, scanText, summarize, MAX_FINDINGS, type FindingSeverity, type ScanFinding, type ScanReport } from './scan.js';

/**
 * `unreviewed`: never decided. `changed`: decided on other contents, so asked
 * again and not loaded meanwhile.
 */
export type RepoSkillStatus = 'approved' | 'declined' | 'unreviewed' | 'changed';

export interface RepoSkillState {
  skill: RepoSkill;
  status: RepoSkillStatus;
  record?: RepoSkillRecord;
}

export function repoSkillsEnabled(): boolean {
  return process.env.SYNDATIS_REPO_SKILLS_DISABLED !== '1';
}

/** Every skill around `cwd` with the user's decision about it. */
export function repoSkillStates(cwd: string | undefined | null): RepoSkillState[] {
  if (!cwd || !repoSkillsEnabled()) return [];
  let skills: RepoSkill[];
  try { skills = discoverRepoSkills(cwd); } catch { return []; }
  return skills.map((skill) => {
    let record: RepoSkillRecord | undefined;
    try { record = getRepoSkillRecord(skill.realDirectory); } catch { record = undefined; }
    // A folder too large to hash whole cannot be shown to be the one approved.
    const status: RepoSkillStatus = !record ? 'unreviewed'
      : record.hash !== skill.hash || (record.decision === 'approved' && !skill.complete) ? 'changed'
        : record.decision;
    return { skill, status, ...(record ? { record } : {}) };
  });
}

/**
 * Skills the user approved at their current contents. `excludeKinds` leaves
 * out the folders an agent's own CLI already lists (Claude Code `.claude/skills`,
 * Codex `.agents/skills`).
 */
export function approvedRepoSkills(cwd: string | undefined | null, options: { excludeKinds?: readonly RepoSkillDir[] } = {}): RepoSkill[] {
  const excluded = new Set(options.excludeKinds ?? []);
  return repoSkillStates(cwd).filter((s) => s.status === 'approved' && !excluded.has(s.skill.kind)).map((s) => s.skill);
}

/** Skills waiting for the user: never decided, or changed since. */
export function pendingRepoSkills(cwd: string | undefined | null): RepoSkillState[] {
  return repoSkillStates(cwd).filter((s) => s.status === 'unreviewed' || s.status === 'changed');
}

export const REPO_SKILL_CHOICES = Object.freeze({
  none: 'repo-skills:none',
  clean: 'repo-skills:clean',
  all: 'repo-skills:all',
  later: 'repo-skills:later',
});

export interface ReviewOption { name: string; label: string; description?: string }

const SEVERITY_LABEL = { high: 'HIGH', medium: 'MEDIUM', low: 'low' } as const;
/** Findings listed per skill in the question; the rest are counted. */
const LISTED_FINDINGS = 8;

function findingLine(f: ScanFinding): string {
  const where = f.line ? `${f.file}:${f.line}` : f.file;
  return `   - ${SEVERITY_LABEL[f.severity]} ${where}: ${f.title}${f.excerpt ? ` — ${f.excerpt}` : ''}`;
}

function countsText(state: RepoSkillState): string {
  const { counts } = state.skill.scan;
  const parts = [counts.high && `${counts.high} high`, counts.medium && `${counts.medium} medium`, counts.low && `${counts.low} low`].filter(Boolean);
  return parts.length ? parts.join(', ') : 'nothing found';
}

/**
 * The question a chat puts to the user: each skill, where it is, what it
 * says it does and what the scan found, with the choices. The first option
 * loads nothing, so whatever answers a question automatically picks it.
 */
export function repoSkillReview(states: RepoSkillState[]): { prompt: string; options: ReviewOption[] } {
  const one = states.length === 1;
  const clean = states.filter((s) => isClean(s.skill.scan));
  const lines: string[] = [
    one
      ? 'This repository has a skill that has not been reviewed. Approved, it is offered to the agents working here as a procedure they can follow. I checked its files for risky content first:'
      : `This repository has ${states.length} skills that have not been reviewed. Approved, they are offered to the agents working here as procedures they can follow. I checked their files for risky content first:`,
    '',
  ];
  states.forEach((state, i) => {
    const { skill } = state;
    const fileCount = skill.files.length ? ` + ${skill.files.length} file${skill.files.length === 1 ? '' : 's'}` : '';
    lines.push(`${i + 1}. ${skill.name} (${skill.label}/SKILL.md${fileCount})${state.status === 'changed' ? ` — changed since you ${state.record?.decision === 'declined' ? 'declined' : 'approved'} it` : ''}`);
    if (skill.description) lines.push(`   ${skill.description.length > 240 ? `${skill.description.slice(0, 240)}…` : skill.description}`);
    lines.push(`   Scan: ${countsText(state)}${isClean(skill.scan) ? '' : ' — read the lines below before loading it'}`);
    const listed = skill.scan.findings.filter((f) => f.severity !== 'low').slice(0, LISTED_FINDINGS);
    for (const f of listed) lines.push(findingLine(f));
    const unlisted = skill.scan.counts.high + skill.scan.counts.medium - listed.length;
    if (unlisted > 0) lines.push(`   - and ${unlisted} more`);
  });
  lines.push('', 'The scan looks for known risky patterns; it cannot prove a skill safe. Your choice is remembered until a skill\'s files change.');

  const options: ReviewOption[] = [
    { name: REPO_SKILL_CHOICES.none, label: one ? 'Don\'t load it' : 'Don\'t load any', description: 'Remembered until the files change.' },
  ];
  if (!one && clean.length > 0 && clean.length < states.length) {
    options.push({ name: REPO_SKILL_CHOICES.clean, label: `Load the ${clean.length} without warnings`,
      description: `Loads ${clean.map((s) => s.skill.name).join(', ')}; the others are declined.` });
  }
  const warned = states.length - clean.length;
  options.push({ name: REPO_SKILL_CHOICES.all,
    label: one ? (warned ? 'Load it anyway' : 'Load it') : (warned ? `Load all ${states.length} (${warned} with warnings)` : `Load all ${states.length}`) });
  options.push({ name: REPO_SKILL_CHOICES.later, label: 'Not now', description: 'Nothing is loaded; asked again in the next chat here.' });
  return { prompt: lines.join('\n'), options };
}

export interface ReviewOutcome {
  approved: RepoSkill[];
  declined: RepoSkill[];
  /** "Not now", or no answer: nothing recorded. */
  deferred: boolean;
}

/** Record the user's answer to {@link repoSkillReview} for the skills it named. */
export function applyRepoSkillReview(states: RepoSkillState[], choice: string | null, by = 'user'): ReviewOutcome {
  if (!choice || choice === REPO_SKILL_CHOICES.later || !(Object.values(REPO_SKILL_CHOICES) as string[]).includes(choice)) {
    return { approved: [], declined: [], deferred: true };
  }
  const approved: RepoSkill[] = [];
  const declined: RepoSkill[] = [];
  for (const { skill } of states) {
    const approve = choice === REPO_SKILL_CHOICES.all || (choice === REPO_SKILL_CHOICES.clean && isClean(skill.scan));
    (approve ? approved : declined).push(skill);
    setRepoSkillRecord(skill.realDirectory, { decision: approve ? 'approved' : 'declined', hash: skill.hash, name: skill.name, by });
  }
  return { approved, declined, deferred: false };
}

/** One line for the transcript saying what the answer did. */
export function describeReviewOutcome(outcome: ReviewOutcome): string {
  if (outcome.deferred) return 'Repository skills not loaded for now; you will be asked again in the next chat here.';
  const names = (list: RepoSkill[]) => list.map((s) => s.name).join(', ');
  return [
    outcome.approved.length ? `Loaded repository skill${outcome.approved.length === 1 ? '' : 's'}: ${names(outcome.approved)}.` : '',
    outcome.declined.length ? `Declined: ${names(outcome.declined)}.` : '',
  ].filter(Boolean).join(' ');
}
