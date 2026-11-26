/**
 * The activity log and session history tools: what sessions did and when.
 *
 * The log is a knowledge-base category, but a record, not a claim: claim
 * queries, the topic index and consolidation leave it out. Reading it — and
 * reading sessions — follows the history rule, not claim scoping: a session
 * in a project reads that project (all its tasks); one in General reads the
 * whole workspace.
 */
import { afterEach, beforeEach, describe, expect, it } from 'vitest';

import { runWithSessionContext } from '../../src/lib/session-context.js';
import { createKnowledgeBasePlugin, resetKnowledgeIndexCache } from '../../src/plugins/builtin/knowledge-base/index.js';
import {
  closeKnowledgeBase,
  configureKnowledgeBase,
  resolveKnowledgeConfig,
  setKnowledgeStoreForTests,
} from '../../src/services/knowledge/index.js';
import {
  parseInstant,
  setSessionHistoryProvider,
  type SessionHistoryOptions,
  type SessionListFilter,
  type SessionSummary,
} from '../../src/services/session-history.js';
import { runWithWorkspaceScope } from '../../src/services/workspace/scope-context.js';

import { InMemoryKnowledgeStore } from './knowledgeStoreFake.js';

async function run(name: string, args: Record<string, unknown>): Promise<Record<string, any>> {
  const tool = createKnowledgeBasePlugin().tools.find((t) => t.name === name)!;
  const result = await tool.executor(args);
  return JSON.parse(typeof result === 'string' ? result : result.content);
}

const llama = { projectId: 'llama-cpp', taskId: 'llama-cpp:glm-5-3' };
const llamaOther = { projectId: 'llama-cpp', taskId: 'llama-cpp:default' };
const lemonade = { projectId: 'lemonade', taskId: 'lemonade:default' };
const general = { projectId: 'general', taskId: 'general:default' };

beforeEach(() => {
  configureKnowledgeBase(resolveKnowledgeConfig({}, {}));
  setKnowledgeStoreForTests(new InMemoryKnowledgeStore());
  resetKnowledgeIndexCache();
});

afterEach(async () => {
  await closeKnowledgeBase();
  setKnowledgeStoreForTests(null);
  setSessionHistoryProvider(undefined);
});

async function logAs(scope: typeof llama, sessionId: string, summary: string, extra: Record<string, unknown> = {}) {
  return runWithWorkspaceScope(scope, () =>
    runWithSessionContext({ sessionId, kind: 'codex' }, () => run('activity_log', { summary, ...extra })));
}

describe('activity_log', () => {
  it('files what a session did under its project and task, with the time and the session', async () => {
    const logged = await logAs(llama, 'sess_a', 'Benchmarked the k-pool baseline', {
      details: 'Vulkan A2 control: 41.2 t/s.', outcome: 'done',
    });
    expect(logged).toMatchObject({ ok: true, path: 'activity-log/llama-cpp/llama-cpp:glm-5-3' });

    const read = await runWithWorkspaceScope(llama, () => run('activity_query', {}));
    expect(read.entries).toHaveLength(1);
    // The log reads as one line per entry; the details are a second step.
    expect(read.entries[0]).toEqual({
      id: logged.id, at: expect.any(String), project: 'llama-cpp', task: 'llama-cpp:glm-5-3', session: 'sess_a', outcome: 'done',
      summary: 'Benchmarked the k-pool baseline',
    });
    const one = await runWithWorkspaceScope(llama, () => run('activity_get', { id: logged.id }));
    expect(one).toMatchObject({ ok: true, id: logged.id, session: 'sess_a', outcome: 'done', by: 'chat', summary: 'Benchmarked the k-pool baseline' });
    expect(one.details).toContain('Session: sess_a (codex)');
    expect(one.details).toContain('Vulkan A2 control');
  });

  it('refuses details too long to be a log line, and says what to do instead', async () => {
    const refused = await logAs(llama, 'sess_a', 'Long', { details: 'x'.repeat(2_001) });
    expect(refused).toMatchObject({ ok: false, error: expect.stringMatching(/2,001 characters; the limit is 2,000.*put the long text in a file and cite its path/) });
    expect((await logAs(llama, 'sess_a', 'Fits', { details: 'x'.repeat(2_000) })).ok).toBe(true);
  });

  it('activity_get reads only activity entries, within the reader\'s reach', async () => {
    const logged = await logAs(lemonade, 'sess_c', 'Lemonade PR');
    expect(await runWithWorkspaceScope(llama, () => run('activity_get', { id: logged.id })))
      .toMatchObject({ ok: false, error: expect.stringContaining("filed under project 'llama-cpp'") });
    expect((await runWithWorkspaceScope(general, () => run('activity_get', { id: logged.id }))).summary).toBe('Lemonade PR');
    const claim = await runWithWorkspaceScope(llama, () => run('kb_add', { type: 'library', subtype: 'ml', topic: 'ggml', title: 'claim', content: 'A claim.' }));
    expect(await runWithWorkspaceScope(llama, () => run('activity_get', { id: claim.id })))
      .toMatchObject({ ok: false, error: expect.stringContaining('kb_get') });
  });

  it('stays out of claim queries, the topic index and consolidation', async () => {
    await runWithWorkspaceScope(llama, async () => {
      await run('kb_add', { type: 'library', topic: 'ggml', title: 'claim', content: 'A claim.', scope: 'task' });
      await logAs(llama, 'sess_a', 'First step');
      await logAs(llama, 'sess_a', 'Second step');
      expect((await run('kb_query', { question: 'step' })).count).toBe(0);
      expect((await run('kb_query', {})).entries.map((e: { title: string }) => e.title)).toEqual(['claim']);
      const topics = await run('kb_topics', {});
      expect(topics.here.map((t: { path: string }) => t.path)).toEqual(['library/ggml']);
      expect(topics.everywhere).toEqual([{ area: 'library', topics: 1, entries: 1 }]);
      // Two entries on one task are a log, not a conflict to consolidate.
      expect((await run('kb_find_conflicts', {})).groups).toEqual([]);
      // Asked for by type, it is there.
      expect((await run('kb_query', { type: 'activity-log' })).count).toBe(2);
    });
  });

  it('requires a summary and a known outcome', async () => {
    expect(await logAs(llama, 's', '')).toMatchObject({ ok: false, error: expect.stringContaining('summary') });
    expect(await logAs(llama, 's', 'x', { outcome: 'great' })).toMatchObject({ ok: false, error: expect.stringContaining('outcome') });
  });
});

describe('activity_query reach', () => {
  beforeEach(async () => {
    await logAs(llama, 'sess_a', 'GLM work');
    await logAs(llamaOther, 'sess_b', 'Other llama task');
    await logAs(lemonade, 'sess_c', 'Lemonade PR');
  });

  it('a project session reads its whole project, and nothing else', async () => {
    const read = await runWithWorkspaceScope(llama, () => run('activity_query', {}));
    expect(read.reach).toBe('project llama-cpp');
    expect(read.entries.map((e: { summary: string }) => e.summary).sort()).toEqual(['GLM work', 'Other llama task']);
    const asked = await runWithWorkspaceScope(llama, () => run('activity_query', { projectId: 'lemonade' }));
    expect(asked).toMatchObject({ ok: false, error: expect.stringContaining("filed under project 'llama-cpp'") });
  });

  it('General reads the whole workspace, and can narrow it', async () => {
    const all = await runWithWorkspaceScope(general, () => run('activity_query', {}));
    expect(all.reach).toBe('all projects');
    expect(all.count).toBe(3);
    const one = await runWithWorkspaceScope(general, () => run('activity_query', { projectId: 'lemonade' }));
    expect(one.entries.map((e: { summary: string }) => e.summary)).toEqual(['Lemonade PR']);
    const bySession = await runWithWorkspaceScope(general, () => run('activity_query', { sessionId: 'sess_b' }));
    expect(bySession.entries.map((e: { summary: string }) => e.summary)).toEqual(['Other llama task']);
  });

  it('filters by time', async () => {
    const future = await runWithWorkspaceScope(general, () => run('activity_query', { since: '2999-01-01' }));
    expect(future.count).toBe(0);
    const recent = await runWithWorkspaceScope(general, () => run('activity_query', { since: '1h' }));
    expect(recent.count).toBe(3);
    expect(await runWithWorkspaceScope(general, () => run('activity_query', { since: 'last tuesday-ish' })))
      .toMatchObject({ ok: false, error: expect.stringContaining('Cannot read') });
  });
});

describe('activity_query search', () => {
  it('a question answers the closest entries first, not the newest', async () => {
    await logAs(llama, 'sess_a', 'Quantization kernel tuning for the matmul path');
    for (let i = 0; i < 5; i++) await logAs(llama, `sess_n${i}`, `Rebased branch ${i} and fixed a flaky test`);
    // Every entry shares a word with the question (its search text names the session), so all are hits.
    const read = await runWithWorkspaceScope(general, () => run('activity_query', { question: 'session: quantization kernel tuning for the matmul path', limit: 3 }));
    expect(read.ok).toBe(true);
    expect(read.entries.length).toBe(3);
    expect(read.entries[0].summary).toBe('Quantization kernel tuning for the matmul path');
  });

  it('finds one session\'s entries however many newer entries there are', async () => {
    await logAs(lemonade, 'sess_first', 'The first step');
    for (let i = 0; i < 500; i++) await logAs(lemonade, `sess_${i}`, `Step ${i}`);
    const first = await runWithWorkspaceScope(general, () => run('activity_query', { sessionId: 'sess_first' }));
    expect(first.entries.map((e: { summary: string }) => e.summary)).toEqual(['The first step']);
    const none = await runWithWorkspaceScope(general, () => run('activity_query', { until: '2000-01-01' }));
    expect(none.count).toBe(0);
  }, 30_000);
});

describe('session_list and session_history', () => {
  const sessions: SessionSummary[] = [
    { id: 'sess_a', kind: 'codex', title: 'GLM bench', status: 'completed', projectId: 'llama-cpp', taskId: 'llama-cpp:glm-5-3', updatedAt: '2026-09-29T15:00:00Z', summary: 'done' },
    { id: 'sess_c', kind: 'claude-code', title: 'Lemonade PR', status: 'running', projectId: 'lemonade', taskId: 'lemonade:default', updatedAt: '2026-09-29T16:00:00Z', summary: 'working' },
  ];
  const seen: { list?: SessionListFilter; history?: SessionHistoryOptions } = {};
  beforeEach(() => {
    setSessionHistoryProvider({
      list: async (filter) => {
        seen.list = filter;
        return sessions.filter((s) => !filter.projectId || s.projectId === filter.projectId);
      },
      history: async (id, options) => {
        seen.history = options;
        const session = sessions.find((s) => s.id === id);
        if (!session) return null;
        return {
          session, first: 40, total: 42,
          items: [
            { at: '2026-09-29T15:00:01.000Z', who: 'user', kind: 'message', text: 'Bench it' },
            { at: '2026-09-29T15:00:02.000Z', who: 'agent', kind: 'tool', text: 'shell(make bench) → ok: 41.2 t/s' },
          ],
        };
      },
    });
  });

  it('lists sessions within the reader\'s reach, passing the filters through', async () => {
    const all = await runWithWorkspaceScope(general, () => run('session_list', { since: 'today', kind: 'codex', query: 'bench' }));
    expect(all).toMatchObject({ ok: true, reach: 'all projects' });
    expect(seen.list).toMatchObject({ kind: 'codex', text: 'bench', since: parseInstant('today') });
    const own = await runWithWorkspaceScope(lemonade, () => run('session_list', {}));
    expect(own.sessions.map((s: SessionSummary) => s.id)).toEqual(['sess_c']);
    expect(await runWithWorkspaceScope(lemonade, () => run('session_list', { projectId: 'llama-cpp' })))
      .toMatchObject({ ok: false });
  });

  it('reads one session as a timeline, says how to page back, and keeps other projects out', async () => {
    const read = await runWithWorkspaceScope(llama, () => run('session_history', { sessionId: 'sess_a', detail: 'messages', limit: 2 }));
    expect(read).toMatchObject({ ok: true, first: 40, total: 42, earlier: expect.stringContaining('before=40') });
    expect(read.timeline).toEqual(['2026-09-29 15:00:01 user: Bench it', '2026-09-29 15:00:02 agent: [tool] shell(make bench) → ok: 41.2 t/s']);
    expect(seen.history).toMatchObject({ detail: 'messages', limit: 2 });
    expect(await runWithWorkspaceScope(llama, () => run('session_history', { sessionId: 'sess_c' })))
      .toMatchObject({ ok: false, error: expect.stringContaining("filed under project 'llama-cpp'") });
    expect(await runWithWorkspaceScope(general, () => run('session_history', { sessionId: 'nope' })))
      .toMatchObject({ ok: false, error: expect.stringContaining('No session') });
  });

  it('says history is unavailable where no server provides it', async () => {
    setSessionHistoryProvider(undefined);
    expect(await run('session_list', {})).toMatchObject({ ok: false, error: expect.stringContaining('not available') });
  });
});

describe('parseInstant', () => {
  const now = new Date('2026-09-29T18:30:00Z');
  it('reads ISO, dates, spans and day words', () => {
    expect(parseInstant('2026-09-29T10:00:00Z', now)).toBe('2026-09-29T10:00:00.000Z');
    expect(parseInstant('24h', now)).toBe('2026-09-28T18:30:00.000Z');
    expect(parseInstant('90m', now)).toBe('2026-09-29T17:00:00.000Z');
    expect(parseInstant('today', now)).toBe(new Date(2026, 8, 29).toISOString());
    expect(parseInstant(undefined, now)).toBeUndefined();
    expect(() => parseInstant('soon', now)).toThrow('Cannot read');
  });
});
