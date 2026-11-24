import {
  applyRepoSkillReview,
  describeReviewOutcome,
  pendingRepoSkills,
  REPO_SKILL_CHOICES,
  repoSkillReview,
  type ReviewOption,
} from '@syndatis-agent/core/services/repo-skills/index';

export type AskUser = (prompt: string, options: ReviewOption[]) => Promise<string | null>;

/**
 * Puts a repository's unreviewed skills to the user before a session's turn:
 * what each one is, what the scan found, and whether to load them
 * (`core/services/repo-skills`). One per session: "Not now" holds for the rest
 * of that session, a decision is stored for every session.
 */
export class RepoSkillReviewer {
  /** Folder and content hash of skills put off with "Not now" in this session. */
  private readonly deferred = new Set<string>();

  async review(directory: string | undefined, ask: AskUser, notice: (message: string, level?: 'info' | 'error') => void, by: string): Promise<void> {
    if (!directory) return;
    const key = (s: { skill: { realDirectory: string; hash: string } }) => `${s.skill.realDirectory}:${s.skill.hash}`;
    const pending = pendingRepoSkills(directory).filter((s) => !this.deferred.has(key(s)));
    if (!pending.length) return;
    const { prompt, options } = repoSkillReview(pending);
    const choice = await ask(prompt, options);
    // No answer (the turn was stopped): nothing decided, asked again next turn.
    if (choice === null) return;
    if (choice === REPO_SKILL_CHOICES.later) for (const s of pending) this.deferred.add(key(s));
    try {
      notice(describeReviewOutcome(applyRepoSkillReview(pending, choice, by)));
    } catch (error) {
      notice(`Could not record the decision about repository skills: ${error instanceof Error ? error.message : String(error)}`, 'error');
    }
  }
}
