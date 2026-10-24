/**
 * The wire shapes of `/api/knowledge`, mirrored from core's
 * `services/knowledge/types.ts`.
 *
 * Declared here rather than re-exported from `@syndatis-agent/api-client`
 * because that package does not carry the knowledge contract, and an editor
 * extension must not import core's source: the extension is bundled for the
 * plugin host and would drag the whole agent framework in with it. The types
 * below are therefore a copy, and the only thing keeping them honest is that
 * the server answers with core's own objects — so a field renamed there shows
 * up here as `undefined`, not as a compile error. Treat anything optional as
 * genuinely optional.
 */

/** Where a claim is valid, and therefore who can read it. */
export type KnowledgeScope = 'global' | 'project' | 'task';

/** How well the claim was checked when it was written. */
export type KnowledgeConfidence = 'verified' | 'likely' | 'unverified';

/**
 * - `active`: the current claim on its subject.
 * - `superseded`: replaced or retired; kept as history, not listed by default.
 * - `conflict`: two positions nobody could settle from evidence. This is the
 *   state the user owes a decision on, which is why the UI singles it out.
 */
export type KnowledgeStatus = 'active' | 'superseded' | 'conflict';

export interface KnowledgeEntry {
  id: string;
  scope: KnowledgeScope;
  /** The project id or task id the scope names; absent for global. */
  scopeId?: string;
  /**
   * What kind of entry: `library`, `tool`, `api`, `hardware`, `convention`,
   * `project`, `dataset`, `record`, or the internal `activity-log` / `guideline`.
   */
  type: string;
  /**
   * `general` for what agents write now (older entries carry theirs as a
   * `subtype:<x>` tag); the activity log keeps its project id here, a
   * guideline its area.
   */
  subtype: string;
  /** The subject itself: `ggml`, `d3`, `cmake`… */
  topic: string;
  title: string;
  /** The claim in full: what is true, for which version, with what caveats. */
  content: string;
  /** How it was established: sources, files, commands, observations. */
  evidence?: string;
  confidence: KnowledgeConfidence;
  status: KnowledgeStatus;
  /** For a `conflict` entry: the two positions, and what would settle them. */
  conflictNote?: string;
  tags: string[];
  /** Who wrote it — a persona id, `chat`, or a workflow name. */
  origin?: string;
  /** Provenance only: a directory is NOT a project. */
  workingDirectory?: string;
  version: number;
  supersededBy?: string;
  /** Free-form note, e.g. why an entry was retired. */
  note?: string;
  createdAt: string;
  updatedAt: string;
}

export interface KnowledgeTopic {
  type: string;
  subtype: string;
  topic: string;
  /** Live entries (active + conflict). */
  count: number;
  conflicts: number;
  updatedAt: string;
}

/**
 * One scope that holds knowledge, as `/scopes` reports it: core's
 * `ScopeSummary` plus the two things only the server can supply — what the
 * user calls this scope, and whether the project or task it names still
 * exists. An orphaned scope is not an error state; its entries are live and
 * are exactly what someone comes to this view to clean up.
 */
export interface KnowledgeScopeSummary {
  scope: KnowledgeScope;
  /** Absent for global. */
  scopeId?: string;
  name: string;
  entries: number;
  conflicts: number;
  /** Near-duplicate clusters the nightly sweep found here that await review (absent from older servers). */
  duplicates?: number;
  /** Most recent write in this scope. */
  updatedAt: string;
  orphaned: boolean;
}

/** An entry's place in the version history and in any unsettled conflict. */
export interface KnowledgeRelations {
  /** Newer entries that replaced this one. */
  supersededBy: string[];
  /** Older entries this one replaced. */
  supersedes: string[];
  /** For a conflict entry, the positions it holds. */
  conflictsWith: string[];
}

/** `GET /api/knowledge/status`: is the engine reachable at all. */
export interface KnowledgeAvailability {
  available: boolean;
  /** Why not, in the server's own words, when it is not. */
  error?: string;
}

/** Narrowing for `GET /api/knowledge/entries`. */
export interface KnowledgeEntryQuery {
  type?: string;
  subtype?: string;
  topic?: string;
  scope?: KnowledgeScope;
  scopeId?: string;
  /** Free text: a question, matched by meaning rather than by substring. */
  q?: string;
  limit?: number;
  includeSuperseded?: boolean;
}

/** The body of `PATCH /api/knowledge/entries/:id`. A reason is required. */
export interface KnowledgeEntryChanges {
  reason: string;
  title?: string;
  content?: string;
  evidence?: string;
  type?: string;
  subtype?: string;
  topic?: string;
  scope?: KnowledgeScope;
  scopeId?: string;
}
