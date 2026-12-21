import * as fs from 'fs';
import * as os from 'os';
import * as path from 'path';

import { describe, expect, test, vi } from 'vitest';

import { spawnWorkflowOnExecutor } from '../../src/agents/workflow-spawn.js';
import { createWorkflowTools, resolvePinnedConnectionParams } from '../../src/agents/workflow-tools.js';
import type { StateGraphConfig } from '../../src/types/state-machine.js';

// Mock the spawn helper (hoisted above imports) so the executor's
// input-merge logic can be asserted without running a real workflow.
vi.mock('../../src/agents/workflow-spawn.js', () => ({
  spawnWorkflowOnExecutor: vi
    .fn()
    .mockResolvedValue({ ok: true, output: { __result: 'done' } }),
}));

const spawnMock = spawnWorkflowOnExecutor as unknown as ReturnType<typeof vi.fn>;

/** Minimal workflow config with the given input parameters. */
function wf(inputParameters: StateGraphConfig['inputParameters']): StateGraphConfig {
  return {
    name: 'demo',
    version: '1.0.0',
    description: 'A demo workflow',
    initialState: 's',
    states: [],
    inputParameters,
  };
}

describe('createWorkflowTools', () => {
  test('names the tool run_<id> and exposes only non-pinned, non-directory params', () => {
    const config = wf([
      { name: 'projectFolder', type: 'projectDirectory', required: true },
      { name: 'mainConnection', type: 'connection', required: true },
      { name: 'query', type: 'string', required: true },
      { name: 'maxTurns', type: 'number', required: false },
      { name: 'length', type: 'string', required: true, enum: ['overview', 'detailed', 'thorough'] },
    ]);
    const [tool] = createWorkflowTools(
      [{ workflowId: 'coding-council', config, pinnedParams: { mainConnection: 'c1' } }],
      { executor: {} as any, workingDirectory: '/proj' },
    );

    expect(tool.name).toBe('run_coding_council');
    // projectFolder (directory, auto-filled) and mainConnection (pinned) are
    // hidden; save_report_to is the universal report-persistence param.
    expect(tool.parameters.map((p) => p.name).sort()).toEqual([
      'length',
      'maxTurns',
      'query',
      'save_report_to',
    ]);
    // number type is preserved; connection/dir would have been mapped to string.
    expect(tool.parameters.find((p) => p.name === 'maxTurns')?.type).toBe('number');
    // enum values are forwarded to the tool schema so the model picks a valid option.
    expect(tool.parameters.find((p) => p.name === 'length')?.enum).toEqual([
      'overview',
      'detailed',
      'thorough',
    ]);
  });

  test('executor merges pinned defaults, auto-filled directory, and LLM args', async () => {
    spawnMock.mockClear();
    const config = wf([
      { name: 'projectFolder', type: 'projectDirectory', required: true },
      { name: 'mainConnection', type: 'connection', required: true },
      { name: 'query', type: 'string', required: true },
    ]);
    const [tool] = createWorkflowTools(
      [{ workflowId: 'demo', config, pinnedParams: { mainConnection: 'c1' } }],
      { executor: {} as any, workingDirectory: '/proj' },
    );

    const raw = await tool.executor({ query: 'refactor the parser' });
    expect(JSON.parse(raw as string)).toEqual({ ok: true, output: { __result: 'done' } });

    const passedInputs = spawnMock.mock.calls[0][2];
    expect(passedInputs).toEqual({
      mainConnection: 'c1', // pinned
      projectFolder: '/proj', // auto-filled from working directory
      query: 'refactor the parser', // from the LLM
    });
  });

  test('resolvePinnedConnectionParams uses secondaryConnection default for blank secondaryConnection and keeps explicit pins', () => {
    const config = wf([
      { name: 'mainConnection', type: 'connection', required: true },
      { name: 'secondaryConnection', type: 'connection', required: true },
      { name: 'tertiaryConnection', type: 'connection', required: false },
    ]);

    expect(
      resolvePinnedConnectionParams(
        config,
        { mainConnection: '', secondaryConnection: '', tertiaryConnection: '' },
        'primary',
        'skeptic',
      ),
    ).toEqual({
      mainConnection: 'primary',
      secondaryConnection: 'skeptic',
      tertiaryConnection: 'primary',
    });

    expect(
      resolvePinnedConnectionParams(
        config,
        { mainConnection: '', secondaryConnection: 'pinned-skeptic' },
        'primary',
        'default-skeptic',
      ),
    ).toEqual({
      mainConnection: 'primary',
      secondaryConnection: 'pinned-skeptic',
    });

    expect(
      resolvePinnedConnectionParams(
        config,
        { mainConnection: '', secondaryConnection: '' },
        'primary',
        undefined,
      ),
    ).toEqual({
      mainConnection: 'primary',
      secondaryConnection: 'primary',
    });
  });
});

describe('workflow report persistence (runWorkflow path)', () => {
  const mkProject = () => fs.mkdtempSync(path.join(os.tmpdir(), 'wf-report-'));
  const ctxWith = (dir: string, report: string) => ({
    executor: {} as any,
    workingDirectory: dir,
    runWorkflow: vi.fn().mockResolvedValue({ ok: true, report }),
  });
  const config = () => wf([{ name: 'query', type: 'string', required: true }]);

  test('every report is auto-saved under .synagent/reports/ and the path returned', async () => {
    const dir = mkProject();
    const [tool] = createWorkflowTools([{ workflowId: 'researcher', config: config() }], ctxWith(dir, '# Findings\nAll good.'));

    const out = JSON.parse((await tool.executor({ query: 'q' })) as string);
    expect(out.ok).toBe(true);
    expect(out.output.__result).toBe('# Findings\nAll good.');
    expect(out.output.report_file).toMatch(/^\.synagent\/reports\/.*researcher\.md$/);
    const onDisk = fs.readFileSync(path.join(dir, out.output.report_file), 'utf8');
    expect(onDisk).toBe('# Findings\nAll good.');
  });

  test('save_report_to writes a copy to the requested project-relative path', async () => {
    const dir = mkProject();
    const [tool] = createWorkflowTools([{ workflowId: 'researcher', config: config() }], ctxWith(dir, 'ref doc'));

    const out = JSON.parse(
      (await tool.executor({ query: 'q', save_report_to: 'docs/dasheng-REFERENCE.md' })) as string,
    );
    expect(out.output.saved_to).toBe('docs/dasheng-REFERENCE.md');
    expect(fs.readFileSync(path.join(dir, 'docs/dasheng-REFERENCE.md'), 'utf8')).toBe('ref doc');
  });

  test('save_report_to outside the project is rejected — but auto-save still happens', async () => {
    const dir = mkProject();
    const [tool] = createWorkflowTools([{ workflowId: 'researcher', config: config() }], ctxWith(dir, 'r'));

    const out = JSON.parse(
      (await tool.executor({ query: 'q', save_report_to: '../../etc/evil.md' })) as string,
    );
    expect(out.output.save_report_to_error).toMatch(/inside the project directory/);
    expect(out.output.saved_to).toBeUndefined();
    expect(out.output.report_file).toBeDefined();
  });

  test('oversized reports are truncated inline with a pointer to the saved file', async () => {
    const dir = mkProject();
    const big = 'x'.repeat(20_000);
    const [tool] = createWorkflowTools([{ workflowId: 'researcher', config: config() }], ctxWith(dir, big));

    const out = JSON.parse((await tool.executor({ query: 'q' })) as string);
    expect(out.output.__result.length).toBeLessThan(17_000);
    expect(out.output.__result).toContain('full report saved to');
    // The FILE holds the whole thing.
    expect(fs.readFileSync(path.join(dir, out.output.report_file), 'utf8')).toHaveLength(20_000);
  });

  test('no working directory → report returned inline, nothing saved, no crash', async () => {
    const [tool] = createWorkflowTools([{ workflowId: 'researcher', config: config() }], {
      executor: {} as any,
      runWorkflow: vi.fn().mockResolvedValue({ ok: true, report: 'inline only' }),
    });
    const out = JSON.parse((await tool.executor({ query: 'q' })) as string);
    expect(out.output.__result).toBe('inline only');
    expect(out.output.report_file).toBeUndefined();
  });
});
