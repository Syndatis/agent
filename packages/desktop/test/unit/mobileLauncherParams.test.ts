/**
 * The launcher's handling of a workflow's declared parameters: what is
 * missing, and how typed text becomes the value the workflow expects.
 */
import { describe, expect, it } from 'vitest';

import { coerceParams, missingParams, workflowParams } from '../../src/mobile/MobileLauncher';

const params = workflowParams({
  id: 'wf',
  config: {
    requiredParams: [
      { name: 'projectFolder', type: 'string', label: 'Project folder' },
      { name: 'maxTurns', type: 'number', label: 'Max turns', default: 10 },
      { name: 'dryRun', type: 'boolean', required: false },
    ],
  } as any,
});

describe('workflow parameters', () => {
  it('reads the declared list, and nothing from a workflow without one', () => {
    expect(params.map((p) => p.name)).toEqual(['projectFolder', 'maxTurns', 'dryRun']);
    expect(workflowParams({ id: 'x', config: {} as any })).toEqual([]);
    expect(workflowParams(undefined)).toEqual([]);
  });

  it('reports only the required parameters that are blank and have no default', () => {
    expect(missingParams(params, {}).map((p) => p.name)).toEqual(['projectFolder']);
    expect(missingParams(params, { projectFolder: '  ' }).map((p) => p.name)).toEqual(['projectFolder']);
    expect(missingParams(params, { projectFolder: '/x' })).toEqual([]);
  });

  it('coerces typed text by declared type and leaves blanks to the defaults', () => {
    expect(coerceParams(params, { projectFolder: '/x', maxTurns: '3', dryRun: 'true' })).toEqual({
      projectFolder: '/x',
      maxTurns: 3,
      dryRun: true,
    });
    expect(coerceParams(params, { projectFolder: '/x', maxTurns: '' })).toEqual({ projectFolder: '/x' });
  });
});
