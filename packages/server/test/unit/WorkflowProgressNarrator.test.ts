import { InstrumentationEventType } from '@syndatis-agent/core/lib/instrumentation';
import { ConnectionService } from '@syndatis-agent/core/services';
import { describe, it, expect, vi, beforeEach } from 'vitest';

import { WorkflowProgressNarrator } from '../../src/services/WorkflowProgressNarrator.js';

vi.mock('@syndatis-agent/core/services', () => ({
  ConnectionService: {
    getDefaultExecutorConnectionId: vi.fn(),
    createDefaultExecutor: vi.fn(),
  },
}));

const Mocked = ConnectionService as unknown as Record<string, ReturnType<typeof vi.fn>>;

function toolCall(name: string) {
  return {
    type: InstrumentationEventType.ToolCallRequested,
    data: { name, arguments: { path: 'src/x.ts' } },
    emitter: 'explore__primary',
  } as any;
}

function fakeSse() {
  // The narrator uses emitToAll (see the class for why keyed emitToClient
  // would be silently dropped by the per-execution SSE stream).
  return { emitToAll: vi.fn() } as any;
}

describe('WorkflowProgressNarrator', () => {
  beforeEach(() => {
    Mocked.getDefaultExecutorConnectionId.mockReturnValue('default-id');
    Mocked.createDefaultExecutor.mockResolvedValue({
      setSystemPrompt: vi.fn(),
      execute: vi.fn().mockResolvedValue({ content: 'The primary explorer is scanning the codebase.' }),
    });
  });

  it('emits a progress_narration after the tool-call threshold', async () => {
    const sse = fakeSse();
    const narrator = new WorkflowProgressNarrator(
      'exec-1',
      { name: 'coding-council', description: 'council', iterative: true },
      { projectFolder: '/p', query: 'fix the bug' },
      sse,
    );
    narrator.start();

    // 10 tool calls → threshold trips a summary.
    for (let i = 0; i < 10; i++) narrator.onEvent(toolCall(`tool_${i}`));

    await vi.waitFor(() => {
      expect(sse.emitToAll).toHaveBeenCalled();
    });

    const [event] = sse.emitToAll.mock.calls[0];
    expect(event.type).toBe('progress_narration');
    expect(event.data.content).toContain('primary explorer');

    // The default connection actually got asked to generate the update.
    expect(Mocked.createDefaultExecutor).toHaveBeenCalledTimes(1);
    narrator.stop();
  });

  it('does not fire before the threshold and stays inert with no default connection', async () => {
    // Under threshold: no summary.
    const sse1 = fakeSse();
    const n1 = new WorkflowProgressNarrator('e1', { name: 'w', iterative: true }, {}, sse1);
    n1.start();
    for (let i = 0; i < 9; i++) n1.onEvent(toolCall(`t${i}`));
    await new Promise((r) => setTimeout(r, 30));
    expect(sse1.emitToAll).not.toHaveBeenCalled();
    n1.stop();

    // No default connection configured → never emits even past threshold.
    Mocked.getDefaultExecutorConnectionId.mockReturnValue(undefined);
    const sse2 = fakeSse();
    const n2 = new WorkflowProgressNarrator('e2', { name: 'w', iterative: true }, {}, sse2);
    n2.start();
    for (let i = 0; i < 12; i++) n2.onEvent(toolCall(`t${i}`));
    await new Promise((r) => setTimeout(r, 30));
    expect(sse2.emitToAll).not.toHaveBeenCalled();
    n2.stop();
  });

  it('stops a summary request that runs past its timeout and clears the timer', async () => {
    vi.useFakeTimers();
    try {
      const interrupt = vi.fn();
      Mocked.createDefaultExecutor.mockResolvedValue({
        setSystemPrompt: vi.fn(),
        execute: vi.fn(() => new Promise(() => {})),
        interrupt,
      });
      const warn = vi.spyOn(console, 'warn').mockImplementation(() => {});
      const sse = fakeSse();
      const narrator = new WorkflowProgressNarrator('e3', { name: 'w', iterative: true }, {}, sse);
      narrator.start();
      for (let i = 0; i < 10; i++) narrator.onEvent(toolCall(`t${i}`));
      await vi.advanceTimersByTimeAsync(30_000);
      expect(interrupt).toHaveBeenCalledOnce();
      expect(sse.emitToAll).not.toHaveBeenCalled();
      expect(warn).toHaveBeenCalledWith(expect.stringContaining('summary failed'), 'narration timed out');
      narrator.stop();
      expect(narrator.isStopped).toBe(true);
      expect(vi.getTimerCount()).toBe(0);
      warn.mockRestore();
    } finally {
      vi.useRealTimers();
    }
  });
});
