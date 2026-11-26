import { existsSync, mkdirSync, readFileSync } from 'node:fs';
import { dirname, join } from 'node:path';

import { writeFileAtomicSync } from '@syndatis-agent/core/lib/atomic-write';
import { FileService, type DeletionResult, type WorkspaceScope } from '@syndatis-agent/core/services';

import type { DetachedList } from './TodoService.js';

/**
 * Deleting a project or a task, as a sequence that can be finished.
 *
 * The deletion destroys things in several stores (knowledge, rules,
 * artifacts, TODO lists), then removes the registry entry and re-files the
 * sessions. No transaction spans them, so a failure part-way leaves some of
 * it gone. What this does about that:
 *
 *  - **Preflight.** Every store is asked whether it can do its part before
 *    anything is destroyed. A store that cannot answers a refusal with
 *    nothing removed.
 *  - **Every step can be repeated.** A step that already ran finds nothing
 *    left and removes nothing, so sending the same DELETE again finishes a
 *    deletion that stopped.
 *  - **The record comes first.** Before the first step destroys anything the
 *    deletion is written to the journal, and a journal that cannot be written
 *    refuses the deletion with nothing removed. The record is updated as each
 *    step finishes, so a server that stops between two steps leaves on file
 *    what was removed and which step was under way.
 *  - **Progress is on file.** When a step fails, what the steps before it
 *    removed is recorded, with the step that failed and why. The answer says
 *    exactly that, the pending deletion is listed until it is finished, and
 *    the finishing answer reports the totals over every attempt.
 *  - **The answer does not depend on the journal.** Once something may be
 *    gone, a journal write that fails (the disk that failed the step is often
 *    the journal's too) is reported beside the outcome, never instead of it:
 *    the caller still gets what was removed, what failed and what is left.
 *    The record written before the first step stays on file, so the deletion
 *    is still listed and the same DELETE still finishes it.
 *
 * Nothing destroyed is brought back: a deletion that stopped is finished,
 * not undone.
 */

export const DELETION_STEPS = ['knowledge', 'rules', 'artifacts', 'todos', 'registry', 'sessions'] as const;
export type DeletionStep = typeof DELETION_STEPS[number];

/** Which store refused a deletion, for clients that act on it without reading the message. */
export type DeletionRefusalReason = 'knowledge_unavailable' | 'rules_unwritable' | 'todos_unavailable' | 'journal_unwritable';

/** A store's refusal before anything was destroyed, with the HTTP status it answers and which store refused. */
export class DeletionRefused extends Error {
  constructor(message: string, readonly reason: DeletionRefusalReason, readonly status = 503) {
    super(message);
  }
}

/** What each step does. A count is what it removed (for `sessions`: how many it re-filed). */
export interface ScopeDeletionStores {
  /** Throws {@link DeletionRefused} when a store cannot do its part. Nothing may be destroyed here. */
  preflight(): Promise<void>;
  knowledge(): Promise<number>;
  /** Absent for a task: rules are global or a project's. */
  rules?(): Promise<number> | number;
  artifacts(): Promise<number>;
  todos(): Promise<{ deleted: number; kept: DetachedList[] }>;
  /** Removes the registry entry when it is still there. */
  registry(): Promise<void> | void;
  sessions(): Promise<{ reassigned: number; movedTo: WorkspaceScope }>;
}

/**
 * A deletion that has not finished, as it is kept on file until it has. It
 * is written before the first step and after each one, so it is there
 * whatever stops the deletion.
 */
export interface PendingDeletion {
  kind: 'project' | 'task';
  id: string;
  name: string;
  doomed: DeletionResult;
  startedAt: string;
  updatedAt: string;
  attempts: number;
  /** What each finished step removed, summed over the attempts so far. */
  completed: Partial<Record<DeletionStep, number>>;
  /**
   * The step that failed, when one did. Absent while an attempt is under
   * way, and on a record whose attempt ended without saying how: the server
   * stopped during it, or its outcome could not be written.
   */
  failed?: { step: DeletionStep; error: string; at: string };
  /** The step the last attempt was on when this was written, on a record with no `failed`. */
  underWay?: DeletionStep;
  notAttempted: DeletionStep[];
  /** TODO lists kept whole because a surviving run is bound into them. */
  todosKept: DetachedList[];
}

/** A deletion one of whose steps failed. */
export type StoppedDeletion = PendingDeletion & { failed: NonNullable<PendingDeletion['failed']> };

export type ScopeDeletionOutcome =
  | {
    ok: true; counts: Record<DeletionStep, number>; todosKept: DetachedList[]; movedTo: WorkspaceScope; attempts: number;
    /** An earlier attempt ended without its outcome on file: the counts leave out what that attempt removed and could not record. */
    countsIncomplete?: true;
    /** The finished deletion could not be taken off the journal; the same DELETE again clears it. */
    journalError?: string;
  }
  | {
    ok: false; pending: StoppedDeletion;
    /** The journal could not be written with this outcome: what is on file is older than `pending`. */
    journalError?: string;
  };

const keyOf = (kind: PendingDeletion['kind'], id: string): string => `${kind}:${id}`;

/** The pending deletions, one JSON file, written whole and renamed into place. */
export class ScopeDeletionJournal {
  constructor(private readonly path: string = process.env.SYNDATIS_WORKSPACE_DELETIONS_FILE
    ?? join(FileService.getSynagentDir(), 'workspace-deletions.json')) {}

  private read(): Record<string, PendingDeletion> {
    if (!existsSync(this.path)) return {};
    try {
      const raw = JSON.parse(readFileSync(this.path, 'utf8')) as { pending?: Record<string, PendingDeletion> };
      return raw.pending && typeof raw.pending === 'object' ? raw.pending : {};
    } catch (error) {
      console.warn(`[scope-deletion] ${this.path} could not be read: ${error instanceof Error ? error.message : String(error)}`);
      return {};
    }
  }

  private write(pending: Record<string, PendingDeletion>): void {
    mkdirSync(dirname(this.path), { recursive: true });
    writeFileAtomicSync(this.path, `${JSON.stringify({ version: 1, pending }, null, 2)}\n`, { mode: 0o600 });
  }

  get(kind: PendingDeletion['kind'], id: string): PendingDeletion | undefined {
    return this.read()[keyOf(kind, id)];
  }

  list(): PendingDeletion[] {
    return Object.values(this.read());
  }

  put(entry: PendingDeletion): void {
    this.write({ ...this.read(), [keyOf(entry.kind, entry.id)]: entry });
  }

  clear(kind: PendingDeletion['kind'], id: string): void {
    const pending = this.read();
    if (!(keyOf(kind, id) in pending)) return;
    delete pending[keyOf(kind, id)];
    this.write(pending);
  }
}

const said = (error: unknown): string => error instanceof Error ? error.message : String(error);

/**
 * Run the deletion of one project or task. Throws {@link DeletionRefused}
 * when the preflight refuses, or when the deletion cannot be recorded
 * (nothing was removed by this attempt). From the first step on it does not
 * throw: a step that fails ends the attempt, the outcome is `ok: false` with
 * what was removed, what failed and what is left, and the same call again
 * carries on. A journal that cannot be written by then is named in the
 * outcome (`journalError`) and costs the caller nothing else.
 */
export async function deleteScope(
  target: { kind: PendingDeletion['kind']; id: string; name: string; doomed: DeletionResult },
  stores: ScopeDeletionStores,
  journal: Pick<ScopeDeletionJournal, 'get' | 'put' | 'clear'>,
): Promise<ScopeDeletionOutcome> {
  const earlier = journal.get(target.kind, target.id);
  await stores.preflight();

  const startedAt = earlier?.startedAt ?? new Date().toISOString();
  const attempts = (earlier?.attempts ?? 0) + 1;
  const counts: Partial<Record<DeletionStep, number>> = { ...earlier?.completed };
  const add = (step: DeletionStep, removed: number) => { counts[step] = (counts[step] ?? 0) + removed; };
  let todosKept: DetachedList[] = earlier?.todosKept ?? [];
  let movedTo: WorkspaceScope | undefined;
  const steps: Array<[DeletionStep, () => Promise<void>]> = [
    ['knowledge', async () => add('knowledge', await stores.knowledge())],
    ['rules', async () => add('rules', stores.rules ? await stores.rules() : 0)],
    ['artifacts', async () => add('artifacts', await stores.artifacts())],
    ['todos', async () => {
      const result = await stores.todos();
      add('todos', result.deleted);
      todosKept = [...todosKept.filter((k) => !result.kept.some((n) => n.list === k.list)), ...result.kept];
    }],
    ['registry', async () => { await stores.registry(); add('registry', 0); }],
    ['sessions', async () => {
      const result = await stores.sessions();
      add('sessions', result.reassigned);
      movedTo = result.movedTo;
    }],
  ];

  /** The deletion as it stands, with step `index` under way. */
  const standing = (index: number): PendingDeletion => ({
    ...target, startedAt, updatedAt: new Date().toISOString(), attempts,
    completed: { ...counts },
    ...(index < steps.length ? { underWay: steps[index][0] } : {}),
    notAttempted: steps.slice(index + 1).map(([name]) => name),
    todosKept,
  });

  // On file before anything is destroyed. If this cannot be written, nothing is removed.
  try {
    journal.put(standing(0));
  } catch (error) {
    throw new DeletionRefused(
      `The record of this deletion could not be written (${said(error)}), so it was not started. `
      + `${earlier ? 'This attempt removed nothing' : 'Nothing was removed'} — retry when the record can be written.`,
      'journal_unwritable');
  }

  // From here something may be gone: a journal failure is kept beside the outcome, never thrown.
  let journalError: string | undefined;
  const record = (entry: PendingDeletion): void => {
    try {
      journal.put(entry);
      journalError = undefined;
    } catch (error) {
      journalError = said(error);
      console.warn(`[scope-deletion] The record of deleting ${target.kind} '${target.id}' could not be updated: ${journalError}`);
    }
  };

  for (const [index, [step, run]] of steps.entries()) {
    try {
      await run();
    } catch (error) {
      const now = new Date().toISOString();
      const { underWay: _underWay, ...progress } = standing(index);
      const pending: StoppedDeletion = { ...progress, updatedAt: now, failed: { step, error: said(error), at: now } };
      record(pending);
      return { ok: false, pending, ...(journalError ? { journalError } : {}) };
    }
    // What this step removed is on file before the next one starts.
    if (index + 1 < steps.length) record(standing(index + 1));
  }
  try {
    journal.clear(target.kind, target.id);
    journalError = undefined;
  } catch (error) {
    journalError = said(error);
    console.warn(`[scope-deletion] The finished deletion of ${target.kind} '${target.id}' could not be taken off the record: ${journalError}`);
  }
  return {
    ok: true,
    counts: Object.fromEntries(DELETION_STEPS.map((step) => [step, counts[step] ?? 0])) as Record<DeletionStep, number>,
    todosKept,
    movedTo: movedTo!,
    attempts,
    // The attempt before this one never said how it ended: what it removed after its last record is not counted.
    ...(earlier && !earlier.failed ? { countsIncomplete: true as const } : {}),
    ...(journalError ? { journalError } : {}),
  };
}

/** The steps that finished before the one that failed, in order, with what each removed. */
export function completedSteps(pending: PendingDeletion): Array<{ step: DeletionStep; removed: number }> {
  return DELETION_STEPS.filter((step) => step in pending.completed).map((step) => ({ step, removed: pending.completed[step] ?? 0 }));
}

const STEP_WORDS: Record<DeletionStep, string> = {
  knowledge: 'its knowledge', rules: 'its rules', artifacts: 'its artifacts', todos: 'its TODO lists',
  registry: 'its entry in the workspace', sessions: 're-filing its sessions',
};

/**
 * The answer for a deletion that stopped: what is gone, what failed, what is
 * left, and how to finish. `journalError`: this outcome could not be put on
 * file, so the answer is the only complete account of it.
 */
export function partialDeletionBody(pending: StoppedDeletion, journalError?: string): Record<string, unknown> {
  const done = completedSteps(pending);
  const gone = done.filter((d) => !['registry', 'sessions'].includes(d.step)).map((d) => `${STEP_WORDS[d.step]} (${d.removed})`);
  return {
    error:
      `The ${pending.kind} '${pending.name}' was only partly deleted. ` +
      `${gone.length ? `Already removed and not recoverable: ${gone.join(', ')}. ` : 'Nothing had been removed yet. '}` +
      `Removing ${STEP_WORDS[pending.failed.step]} failed: ${pending.failed.error}. ` +
      `${pending.notAttempted.length ? `Not attempted: ${pending.notAttempted.map((s) => STEP_WORDS[s]).join(', ')}. ` : ''}` +
      `${journalError ? `This outcome could not be recorded (${journalError}): keep this answer, the record on file is from before it. ` : ''}` +
      `Send the same DELETE again to finish; every step can be repeated.`,
    partial: true,
    deletion: {
      kind: pending.kind, id: pending.id, attempts: pending.attempts, startedAt: pending.startedAt,
      completed: done, failed: pending.failed, notAttempted: pending.notAttempted, todosKept: pending.todosKept,
    },
    ...(journalError ? { recordError: journalError } : {}),
  };
}
