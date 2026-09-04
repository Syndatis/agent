import { mkdtempSync, readFileSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';

import { FileInstrumentation } from '../../src/lib/FileInstrumentation';
import { InstrumentationEventType, type InstrumentationEvent } from '../../src/lib/instrumentation';

/**
 * The opt-in workflow transcript sink: one JSON object per line
 * ({ts, emitter, type, data}), caller-chosen file name (the
 * WorkflowManager passes <executionId>.jsonl so a resume appends to the
 * same file), Error values expanded instead of vanishing into {}.
 */
describe('FileInstrumentation', () => {
  let dir: string;

  beforeEach(() => {
    dir = mkdtempSync(join(tmpdir(), 'file-instr-'));
  });

  afterEach(() => {
    rmSync(dir, { recursive: true, force: true });
  });

  test('appends one parseable JSON line per event to the caller-named file', () => {
    const sink = new FileInstrumentation(dir, 'exec_test.jsonl');
    expect(sink.getLogFilePath()).toBe(join(dir, 'exec_test.jsonl'));

    sink.emit({
      type: InstrumentationEventType.PromptExecutionStarted,
      data: { prompt: 'multi\nline\nprompt' },
      emitter: 'TestExecutor',
    });
    sink.emit({
      type: 'memory_snapshot' as InstrumentationEventType, // non-enum types must pass through
      data: { memory: { key: 'value' } },
      emitter: 'agent',
    });

    const lines = readFileSync(sink.getLogFilePath(), 'utf8').trim().split('\n');
    expect(lines).toHaveLength(2); // newlines in payloads stay escaped — one line per event

    const first = JSON.parse(lines[0]);
    expect(first).toMatchObject({
      emitter: 'TestExecutor',
      type: 'prompt_execution_started',
      data: { prompt: 'multi\nline\nprompt' },
    });
    expect(typeof first.ts).toBe('string');
    expect(Number.isNaN(Date.parse(first.ts))).toBe(false);

    expect(JSON.parse(lines[1])).toMatchObject({ type: 'memory_snapshot', data: { memory: { key: 'value' } } });
  });

  test('a second sink on the same file appends (resume keeps one transcript)', () => {
    const a = new FileInstrumentation(dir, 'exec_resume.jsonl');
    a.emit({ type: InstrumentationEventType.AgentStart, data: { run: 1 } });
    const b = new FileInstrumentation(dir, 'exec_resume.jsonl');
    b.emit({ type: InstrumentationEventType.AgentStart, data: { run: 2 } });

    const lines = readFileSync(a.getLogFilePath(), 'utf8').trim().split('\n');
    expect(lines.map((l) => JSON.parse(l).data.run)).toEqual([1, 2]);
  });

  test('Error values are expanded, not serialized to {}', () => {
    const sink = new FileInstrumentation(dir, 'exec_err.jsonl');
    const event: InstrumentationEvent = {
      type: InstrumentationEventType.PromptExecutionError,
      data: { toolCall: { name: 'build' }, error: new Error('boom') },
    };
    sink.emit(event);

    const parsed = JSON.parse(readFileSync(sink.getLogFilePath(), 'utf8').trim());
    expect(parsed.data.error).toMatchObject({ name: 'Error', message: 'boom' });
    expect(typeof parsed.data.error.stack).toBe('string');
  });

  test('without a fileName a unique timestamped .jsonl name is generated', () => {
    const sink = new FileInstrumentation(dir);
    expect(sink.getLogFilePath()).toMatch(/instrumentation-.*\.jsonl$/);
  });
});
