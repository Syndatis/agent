/**
 * `deleteScope` on injected stores and an injected journal, all in memory:
 * the sequence the final verification ran as probe J. Knowledge, rules and
 * artifacts are deleted, the TODO purge fails with SQLITE_FULL, and the
 * journal fails with ENOSPC. Before, the journal was first written in the
 * failure handler: its error replaced the partial outcome, and nothing was on
 * file. Now the record exists before the first destructive step, and the
 * outcome reaches the caller whatever the journal does afterwards.
 */
import { deleteScope, DeletionRefused, partialDeletionBody, type PendingDeletion, type ScopeDeletionStores } from '../../../src/services/scope-deletion.js';

const TARGET = { kind: 'project' as const, id: 'probe', name: 'Probe', doomed: { projectIds: ['probe'], taskIds: ['probe:default'] } };
const full = (code: string, message: string): Error => Object.assign(new Error(message), { code });

function probe(journalFails: (put: number) => boolean) {
  const events: string[] = [];
  const stores: ScopeDeletionStores = {
    preflight: async () => { events.push('preflight passed'); },
    knowledge: async () => { events.push('knowledge deleted'); return 4; },
    rules: () => { events.push('rules deleted'); return 2; },
    artifacts: async () => { events.push('artifacts deleted'); return 1; },
    todos: async () => { events.push('todos failed'); throw full('SQLITE_FULL', 'SQLITE_FULL: database or disk is full'); },
    registry: () => { events.push('registry deleted'); },
    sessions: async () => { events.push('sessions re-filed'); return { reassigned: 0, movedTo: { projectId: 'general', taskId: 'general:default' } }; },
  };
  let onFile: PendingDeletion | undefined;
  let puts = 0;
  const journal = {
    get: () => onFile,
    put: (entry: PendingDeletion) => {
      puts += 1;
      events.push('journal.put');
      if (journalFails(puts)) throw full('ENOSPC', 'ENOSPC: deletion journal cannot be written');
      onFile = structuredClone(entry);
    },
    clear: () => { onFile = undefined; },
  };
  return { events, stores, journal, persisted: () => onFile };
}

describe('deleteScope when the disk fills', () => {
  test('TODO SQLITE_FULL then journal ENOSPC: the partial outcome is returned, and the record made before the first step is on file', async () => {
    const warned = vi.spyOn(console, 'warn').mockImplementation(() => undefined);
    try {
      // Room for the first record; none from then on.
      const p = probe((put) => put > 1);
      const outcome = await deleteScope(TARGET, p.stores, p.journal);

      // The record precedes every destructive step.
      expect(p.events.slice(0, 3)).toEqual(['preflight passed', 'journal.put', 'knowledge deleted']);
      expect(p.events.filter((e) => e !== 'journal.put')).toEqual(['preflight passed', 'knowledge deleted', 'rules deleted', 'artifacts deleted', 'todos failed']);
      // The structured outcome reached the caller although the journal could not take it.
      expect(outcome).toMatchObject({
        ok: false,
        journalError: 'ENOSPC: deletion journal cannot be written',
        pending: {
          kind: 'project', id: 'probe', attempts: 1,
          completed: { knowledge: 4, rules: 2, artifacts: 1 },
          failed: { step: 'todos', error: 'SQLITE_FULL: database or disk is full' },
          notAttempted: ['registry', 'sessions'],
        },
      });
      if (outcome.ok) throw new Error('unreachable');
      const body = partialDeletionBody(outcome.pending, outcome.journalError);
      expect(body).toMatchObject({ partial: true, recordError: 'ENOSPC: deletion journal cannot be written' });
      expect(String(body.error)).toContain('Already removed and not recoverable: its knowledge (4), its rules (2), its artifacts (1)');
      // A recovery record survives: the deletion is known to have been attempted, with the step it had reached when last written.
      expect(p.persisted()).toMatchObject({ kind: 'project', id: 'probe', name: 'Probe', doomed: TARGET.doomed, attempts: 1, underWay: 'knowledge', completed: {} });
      expect(p.persisted()!.failed).toBeUndefined();
    } finally { warned.mockRestore(); }
  });

  test('the journal fills only with the failure: every finished step is on file with its count', async () => {
    const warned = vi.spyOn(console, 'warn').mockImplementation(() => undefined);
    try {
      // Start, then one record after each of the three finished steps; the fifth write is the failure's.
      const p = probe((put) => put > 4);
      const outcome = await deleteScope(TARGET, p.stores, p.journal);
      expect(outcome).toMatchObject({ ok: false, journalError: 'ENOSPC: deletion journal cannot be written', pending: { failed: { step: 'todos' } } });
      expect(p.persisted()).toMatchObject({ completed: { knowledge: 4, rules: 2, artifacts: 1 }, underWay: 'todos', notAttempted: ['registry', 'sessions'] });
    } finally { warned.mockRestore(); }
  });

  test('a journal that can be written records the failure itself, and nothing is said of the journal', async () => {
    const p = probe(() => false);
    const outcome = await deleteScope(TARGET, p.stores, p.journal);
    expect(outcome).toMatchObject({ ok: false, pending: { failed: { step: 'todos' } } });
    expect('journalError' in outcome).toBe(false);
    expect(p.persisted()).toMatchObject({ completed: { knowledge: 4, rules: 2, artifacts: 1 }, failed: { step: 'todos', error: 'SQLITE_FULL: database or disk is full' } });
    expect(p.persisted()!.underWay).toBeUndefined();
  });

  test('a journal that cannot be written at all: the deletion is refused with nothing destroyed', async () => {
    const p = probe(() => true);
    const refused = await deleteScope(TARGET, p.stores, p.journal).then(() => undefined, (error: unknown) => error);
    expect(refused).toBeInstanceOf(DeletionRefused);
    expect((refused as DeletionRefused).status).toBe(503);
    expect((refused as DeletionRefused).message).toMatch(/could not be written \(ENOSPC: deletion journal cannot be written\), so it was not started\. Nothing was removed/);
    expect(p.events).toEqual(['preflight passed', 'journal.put']);
    expect(p.persisted()).toBeUndefined();
  });
});
