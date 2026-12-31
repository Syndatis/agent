import { AsyncLocalStorage } from 'node:async_hooks';

import { WorkflowService } from '@syndatis-agent/core/services';
import { afterEach, beforeEach, describe, expect, test, vi } from 'vitest';

import { createRunWorkflowTool, finishedRunMessage, reportFinishedRun, type FinishedRun } from '../../../src/services/workflow-runs.js';
import type { SessionManager } from '../../../src/sessions/SessionManager.js';

const run = (changes: Partial<FinishedRun> = {}): FinishedRun => ({
  executionId: 'exec_1', parentSessionId: 'sess_chat', outcome: 'completed', workflow: 'Security auditor',
  startTime: new Date(0), result: { report: '3 findings' }, ...changes,
});

beforeEach(() => { vi.spyOn(console, 'warn').mockImplementation(() => {}); });
afterEach(() => { vi.restoreAllMocks(); });

describe('finishedRunMessage', () => {
  test('names the run and carries its result', () => {
    const message = finishedRunMessage(run(), 'sess_run', 55 * 60_000);
    expect(message).toContain('"Security auditor" you started (sess_run, execution exec_1) finished after 55 min');
    expect(message).toContain('3 findings');
  });

  test('gives the outputs the End state names, not the run\'s other parameters', () => {
    const result = { content: JSON.stringify({ projectDirectory: '/work/app', __iterationCount: 9, __output: { auditReportPath: 'audit.md', summary: '3 findings' } }) };
    const message = finishedRunMessage(run({ result }), 's');
    expect(message).toContain('## auditReportPath\n\naudit.md\n\n## summary\n\n3 findings');
    expect(message).not.toContain('__iterationCount');
    expect(finishedRunMessage(run({ result: { content: '{}' } }), 's')).toContain('It returned no result');
  });

  test('cuts a long result, and says how to resume a run that failed', () => {
    expect(finishedRunMessage(run({ result: 'x'.repeat(9_000) }), 's')).toContain('[1000 more characters');
    const failed = finishedRunMessage(run({ outcome: 'error', error: '402 no credit' }), 's');
    expect(failed).toContain('Reason: 402 no credit');
    expect(failed).toContain('run_workflow with resume "exec_1"');
  });
});

describe('reportFinishedRun', () => {
  function sessions(changes: { paused?: boolean; refusal?: string; gone?: boolean } = {}) {
    const sendMessage = vi.fn(async () => {});
    return {
      sendMessage,
      getOrResumeSession: vi.fn(async () => (changes.gone ? null : { sendMessage, messageRefusal: () => changes.refusal ?? null })) as never,
      isTaskPaused: async () => changes.paused === true,
      sessionIdForExecution: () => 'sess_run',
    };
  }

  test('queues the outcome for the session that started the run, from the run', async () => {
    const s = sessions();
    await reportFinishedRun(s, run());
    expect(s.sendMessage).toHaveBeenCalledWith(expect.stringContaining('3 findings'), undefined,
      { delivery: 'queue', from: 'session', fromSessionId: 'sess_run', hops: 1 });
  });

  test.each([{ paused: true }, { refusal: 'busy' }, { gone: true }])('sends nothing and does not throw: %j', async (changes) => {
    const s = sessions(changes);
    await reportFinishedRun(s, run());
    expect(s.sendMessage).not.toHaveBeenCalled();
  });
});

describe('run_workflow', () => {
  const config = { name: 'Security auditor', inputParameters: [
    { name: 'projectDirectory', type: 'projectDirectory', required: true },
    { name: 'max', type: 'number', required: true, defaultValue: 40 },
    { name: 'focus', type: 'string', required: true },
  ] };
  const turn = new AsyncLocalStorage<string>();

  function setup(placement?: Parameters<typeof createRunWorkflowTool>[2]) {
    vi.spyOn(WorkflowService, 'getWorkflow').mockImplementation(async (id) => (id === 'auditor' ? config as never : null));
    vi.spyOn(WorkflowService, 'listWorkflows').mockResolvedValue([{ id: 'auditor', config: config as never }]);
    let context: string | undefined = 'unset';
    const manager = {
      getSession: (id: string) => ({ getHead: () => ({ metadata: id === 'sess_chat'
        ? { projectDirectory: '/work/app', projectId: 'security', taskId: 'security:default', connectionId: 'conn' } : { executionId: 'exec_1' } }) }),
      createWorkflowSession: vi.fn(async () => { context = turn.getStore(); return 'sess_run'; }),
      resumeStartedWorkflow: vi.fn(async () => ({ sessionId: 'sess_run', executionId: 'exec_1' })),
    };
    const tool = createRunWorkflowTool(manager as unknown as SessionManager, 'sess_chat', placement);
    const call = async (args: Record<string, unknown>) => JSON.parse(await turn.run('chat turn', () => tool.executor(args)) as string);
    return { manager, call, context: () => context };
  }

  test('says when the run waits for its connection', async () => {
    const { manager, call } = setup();
    const getSession = manager.getSession;
    manager.getSession = (id: string) => (id === 'sess_run'
      ? { getHead: () => ({ metadata: { executionId: 'exec_1', queued: true } }) } as never : getSession(id));
    for (const args of [{ workflow: 'auditor', params: { focus: 'bridge' } }, { resume: 'exec_1' }]) {
      expect(await call(args)).toMatchObject({ sessionId: 'sess_run', executionId: 'exec_1', status: 'queued', note: expect.stringContaining('starts when one of them ends') });
    }
  });

  test('starts the run under the chat, filed and placed as the chat is, outside its turn', async () => {
    const { manager, call, context } = setup();
    expect(await call({ workflow: 'auditor', params: { focus: 'bridge' } })).toMatchObject({ sessionId: 'sess_run', executionId: 'exec_1', status: 'running' });
    expect(manager.createWorkflowSession).toHaveBeenCalledWith(expect.objectContaining({
      workflowId: 'auditor', parentSessionId: 'sess_chat', projectId: 'security', taskId: 'security:default', connectionId: 'conn',
      params: { focus: 'bridge', projectDirectory: '/work/app' },
    }));
    expect(context()).toBeUndefined();
  });

  test('the coordinator files a run under the project it names, not where the coordinator works', async () => {
    const { manager, call } = setup((input) => (input.projectId === 'parser' ? { projectId: 'parser', taskId: 'parser:default', projectDirectory: '/work/parser' } : { projectId: 'general' }));
    expect((await call({ workflow: 'auditor', params: { focus: 'x' } })).error).toContain('Name a projectId');
    expect(manager.createWorkflowSession).not.toHaveBeenCalled();
    await call({ workflow: 'auditor', projectId: 'parser', params: { focus: 'x' }, model: 'big', effort: 'high' });
    expect(manager.createWorkflowSession).toHaveBeenCalledWith(expect.objectContaining({
      projectId: 'parser', taskId: 'parser:default', parentSessionId: 'sess_chat', connectionId: undefined, model: 'big', effort: 'high',
      params: { focus: 'x', projectDirectory: '/work/parser' },
    }));
  });

  test('names what is missing, and lists the workflows for an unknown one', async () => {
    const { manager, call } = setup();
    expect((await call({ workflow: 'auditor' })).error).toBe('Missing params: focus.');
    expect((await call({ workflow: '../etc/passwd' })).workflows).toHaveLength(1);
    expect(manager.createWorkflowSession).not.toHaveBeenCalled();
  });

  test('resumes a run by id', async () => {
    const { manager, call } = setup();
    expect(await call({ resume: 'exec_1' })).toMatchObject({ executionId: 'exec_1', status: 'running' });
    expect(manager.resumeStartedWorkflow).toHaveBeenCalledWith('sess_chat', 'exec_1');
  });
});
