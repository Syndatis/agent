import { SSEStreamInstrumentation } from '../../../src/instrumentation/SSEStreamInstrumentation.js';
import { WorkflowSession } from '../../../src/sessions/WorkflowSession.js';

function fakeManager(overrides: Partial<{
  getExecutionStatus: (id: string) => any;
  isAwaitingInput: (id: string) => boolean;
  provideHumanInput: (id: string, option: string, params?: any) => boolean;
  cancelWorkflow: (id: string) => boolean;
}> = {}) {
  return {
    getExecutionStatus: overrides.getExecutionStatus ?? vi.fn(() => ({ status: 'running', currentState: 'S1' })),
    isAwaitingInput: overrides.isAwaitingInput ?? vi.fn(() => false),
    provideHumanInput: overrides.provideHumanInput ?? vi.fn(() => true),
    cancelWorkflow: overrides.cancelWorkflow ?? vi.fn(() => true),
  } as any;
}

describe('WorkflowSession', () => {
  test('sendMessage is unsupported; throws with guidance', async () => {
    const session = new WorkflowSession('s', fakeManager(), 'exec-1', 'wf.json', new SSEStreamInstrumentation());
    await expect(session.sendMessage('hi')).rejects.toThrow(/input/);
  });

  test('provideInput forwards to manager.provideHumanInput', () => {
    const manager = fakeManager();
    const session = new WorkflowSession('s', manager, 'exec-1', 'wf.json', new SSEStreamInstrumentation());
    expect(session.provideInput('proceed', { foo: 1 })).toBe(true);
    expect(manager.provideHumanInput).toHaveBeenCalledWith('exec-1', 'proceed', { foo: 1 });
  });

  test('provideInput returning false propagates', () => {
    const manager = fakeManager({ provideHumanInput: vi.fn(() => false) });
    const session = new WorkflowSession('s', manager, 'exec-1', 'wf.json', new SSEStreamInstrumentation());
    expect(session.provideInput('x')).toBe(false);
  });

  test('getSnapshot maps awaiting input to waiting-input status', () => {
    const manager = fakeManager({
      isAwaitingInput: vi.fn(() => true),
      getExecutionStatus: vi.fn(() => ({ status: 'running', currentState: 'Sx' })),
    });
    const session = new WorkflowSession('s', manager, 'exec-1', 'wf.json', new SSEStreamInstrumentation());
    const snap = session.getSnapshot();
    expect(snap.status).toBe('waiting-input');
    expect(snap.awaitingInput).toBe(true);
    expect(snap.currentState).toBe('Sx');
    expect(snap.metadata).toMatchObject({ executionId: 'exec-1', workflowPath: 'wf.json' });
  });

  test('getSnapshot maps manager statuses to session statuses', () => {
    const statusCases: Array<[string, string]> = [
      ['running', 'running'],
      ['paused', 'waiting-input'],
      ['completed', 'completed'],
      ['error', 'error'],
    ];
    for (const [exec, expected] of statusCases) {
      const manager = fakeManager({
        getExecutionStatus: vi.fn(() => ({ status: exec })),
      });
      const session = new WorkflowSession('s', manager, 'exec-1', 'wf.json', new SSEStreamInstrumentation());
      expect(session.getSnapshot().status).toBe(expected);
    }
  });

  test('interrupt delegates to manager.cancelWorkflow', () => {
    // After interrupt the manager reports status 'interrupted'; the
    // session snapshot reads through to the manager rather than
    // tracking its own terminal status, so we assert on the
    // delegation + resulting map. interrupt() forwards an optional
    // reason as the second cancelWorkflow argument.
    const execState = { status: 'running' as string };
    const manager = fakeManager({
      getExecutionStatus: vi.fn(() => ({ ...execState })),
      cancelWorkflow: vi.fn(() => {
        execState.status = 'interrupted';
        return true;
      }),
    });
    const session = new WorkflowSession('s', manager, 'exec-1', 'wf.json', new SSEStreamInstrumentation());
    session.interrupt();
    expect(manager.cancelWorkflow).toHaveBeenCalledWith('exec-1', undefined);
    expect(session.getSnapshot().status).toBe('interrupted');
  });
});
