/**
 * What a reopened session shows, and what the executor's interventions look
 * like in the flow.
 *
 * Errors are reported once — live, where they happen — not again as the
 * banner on every reopen. Saving a long result to a file, compaction and the
 * executor's loop guards show as notices, like a stall does.
 */
import { describe, expect, it } from 'vitest';

import { applyEvent, concurrentSubagentRuns, seedFromSnapshot, type Entry, type SessionEventLike, type ViewState } from '../../src/index.js';

const notices = (state: ViewState) =>
  state.entries.filter((e): e is Extract<Entry, { kind: 'notice' }> => e.kind === 'notice').map((e) => [e.level, e.content]);

describe('reopening a session', () => {
  it('does not raise a logged failure again as the banner', () => {
    const state = seedFromSnapshot({ id: 's', type: 'chat', status: 'error', error: 'This content was flagged.', metadata: { hasEventLog: true } });
    expect(state.error).toBeUndefined();
  });

  it('keeps the banner for a legacy session whose log cannot carry the failure', () => {
    const state = seedFromSnapshot({ id: 's', type: 'chat', status: 'error', error: 'This content was flagged.' });
    expect(state.error).toBe('This content was flagged.');
  });

  it('closes a run a restart cut off without a failure line, and shows the restart notice', () => {
    let seq = 0;
    const ev = (type: string, data: Record<string, unknown>): SessionEventLike => ({ type, seq: ++seq, data });
    const run = { runId: 'r-cut', personaId: 'coder-plus-plus' };
    const state = [
      ev('subagent_started', { ...run, instruction: 'edit' }),
      ev('subagent_finished', { ...run, ok: false, interrupted: true, error: 'the session was interrupted before this run finished' }),
      ev('notice', { level: 'error', ephemeral: true, message: 'The server restarted while this session was running.' }),
    ].reduce(applyEvent, seedFromSnapshot({ id: 's', type: 'chat', status: 'idle' }));
    expect(concurrentSubagentRuns(state)).toBe(0);
    expect(notices(state)).toEqual([['error', 'The server restarted while this session was running.']]);
  });
});

describe('a followup\'s handoff note', () => {
  it('is markdown, marked by the server or recognised by its opening when stored before the mark', () => {
    let seq = 0;
    const ev = (data: Record<string, unknown>): SessionEventLike => ({ type: 'notice', seq: ++seq, data: { level: 'info', ...data } });
    const state = [
      ev({ message: '# Work', markdown: true }),
      ev({ message: 'Handoff note from OpenAI, model gpt-5:\n\n## Goal' }),
      ev({ message: 'A run ended: `*.ts`' }),
    ].reduce(applyEvent, seedFromSnapshot({ id: 's', type: 'chat', status: 'idle' }));
    expect(state.entries.map((e) => e.kind === 'notice' && e.markdown === true)).toEqual([true, true, false]);
  });
});

describe('the executor stepping in', () => {
  it('shows a saved tool result, a loop guard and a workflow\'s compaction', () => {
    let seq = 0;
    const ev = (type: string, data: Record<string, unknown>): SessionEventLike => ({ type, seq: ++seq, data });
    const state = [
      ev('tool_response_truncated', { toolName: 'run_coding_agent', originalLength: 150974, truncatedLength: 45000, persistedTo: '/x/a.log' }),
      ev('executor_notice', { kind: 'loop_guard', message: 'Refused to run `fs_read` again.' }),
      ev('context_condensed', { originalTokens: 190000, condensedTokens: 45000, strategy: 'summarize' }),
    ].reduce(applyEvent, seedFromSnapshot({ id: 's', type: 'workflow', status: 'running' }));
    expect(notices(state)).toEqual([
      ['info', 'Long result from `run_coding_agent` (150,974 chars) saved to a file; the agent sees the first 45,000 chars. Full output: /x/a.log'],
      ['info', 'Refused to run `fs_read` again.'],
    ]);
    expect(state.entries.find((e) => e.kind === 'compaction')).toMatchObject({ before: 190000, after: 45000 });
  });
});
