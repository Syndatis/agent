/**
 * A launcher's handling of a workflow's declared parameters
 * (`inputParameters`): what is missing, and how typed text becomes the value
 * the workflow expects.
 */
import type { StateGraphConfig } from '@syndatis-agent/core/types/state-machine';
import { describe, expect, it } from 'vitest';

import { coerceWorkflowParams, declaredWorkflowParams, missingWorkflowParams, savedWorkflowParams } from '../../src/lib/workflow-params';
import { withDirectory } from '../../src/mobile/MobileLauncher';

const config: Pick<StateGraphConfig, 'inputParameters'> = {
  inputParameters: [
    { name: 'query', type: 'string', label: 'Query', required: true },
    { name: 'projectFolder', type: 'projectDirectory', required: true },
    { name: 'maxTurns', type: 'number', label: 'Max turns', required: true, defaultValue: 10 },
    { name: 'dryRun', type: 'boolean' },
    { name: 'angles', type: 'array' },
  ],
};
const params = declaredWorkflowParams(config);

describe('workflow parameters', () => {
  it('reads the declared list, and nothing from a workflow without one', () => {
    expect(params.map((p) => p.name)).toEqual(['query', 'projectFolder', 'maxTurns', 'dryRun', 'angles']);
    expect(declaredWorkflowParams({})).toEqual([]);
    expect(declaredWorkflowParams(undefined)).toEqual([]);
  });

  it('reports only the required parameters that are blank and have no default', () => {
    expect(missingWorkflowParams(params, {}).map((p) => p.name)).toEqual(['query', 'projectFolder']);
    expect(missingWorkflowParams(params, { query: '  ', projectFolder: '/x' }).map((p) => p.name)).toEqual(['query']);
    expect(missingWorkflowParams(params, { query: 'q', projectFolder: '/x' })).toEqual([]);
  });

  it('fills a blank working-directory parameter with the launcher\'s directory', () => {
    expect(withDirectory(params, { query: 'q' }, '/work/repo')).toEqual({ query: 'q', projectFolder: '/work/repo' });
    expect(withDirectory(params, { projectFolder: '/elsewhere' }, '/work/repo').projectFolder).toBe('/elsewhere');
  });

  it('coerces typed text by declared type and gives blanks their defaults', () => {
    expect(coerceWorkflowParams(params, { query: 'q', projectFolder: '/x', maxTurns: '3', dryRun: 'true', angles: '["a"]' })).toEqual({
      query: 'q',
      projectFolder: '/x',
      maxTurns: 3,
      dryRun: true,
      angles: ['a'],
    });
    expect(coerceWorkflowParams(params, { query: 'q', maxTurns: '' })).toEqual({ query: 'q', maxTurns: 10 });
    expect(() => coerceWorkflowParams(params, { maxTurns: 'many' })).toThrow("Workflow parameter 'Max turns' must be a number");
    expect(() => coerceWorkflowParams(params, { angles: '[' })).toThrow(/must be valid JSON/);
  });
});

describe('saved workflow values', () => {
  it('types in what was saved as the workflow\'s own values, as text', () => {
    expect(savedWorkflowParams({ defaultParams: { query: 'q', maxTurns: 4, dryRun: false, angles: ['a'], gone: null } }))
      .toEqual({ query: 'q', maxTurns: '4', dryRun: 'false', angles: '[\n  "a"\n]' });
    expect(savedWorkflowParams({})).toEqual({});
    expect(savedWorkflowParams(undefined)).toEqual({});
  });
});
