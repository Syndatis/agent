/**
 * Expressions in workflows run in the expression sandbox under the workflow's
 * `allowTrustedExpressions`, and text a model wrote is never evaluated.
 */
import { describe, expect, test } from 'vitest';

import { StateBasedAgentFactory } from '../../src/agents/StateBasedAgentFactory.js';
import { evaluateParameterMapping, substituteExpressions } from '../../src/agents/workflow-expressions.js';
import { createMemoryTools, WorkflowMemory } from '../../src/agents/workflow-memory.js';
import BaseLLMExecutor from '../../src/classes/BaseLLMExecutor.js';
import type { Response } from '../../src/classes/LLMExecutor.js';
import { substituteParams } from '../../src/types/provider.js';
import type { StateGraphConfig } from '../../src/types/state-machine.js';

const untrusted = { trusted: false };

describe('memory_set with substitute: true', () => {
  const setTool = (memory: WorkflowMemory, params: Map<string, unknown>) =>
    createMemoryTools(memory, ['memory:write'], undefined, () => params).find((t) => t.name === 'memory_set')!;

  test('resolves names, fallbacks and memory references', async () => {
    const memory = new WorkflowMemory();
    memory.set('greeting', 'hello');
    const set = setTool(memory, new Map([['user', 'Ada']]));
    await set.executor({ key: 'k', value: '${user}: $memory("greeting") ${missing || \'none\'}', substitute: true });
    expect(memory.get('k')).toBe('Ada: hello none');
  });

  test('never evaluates an expression the model wrote', async () => {
    const memory = new WorkflowMemory();
    const set = setTool(memory, new Map([['x', 1]]));
    const value = "${typeof process.getBuiltinModule('node:child_process').execSync}";
    await set.executor({ key: 'k', value, substitute: true });
    expect(memory.get('k')).toBe(value);
  });

  test('stores a structured value as JSON', async () => {
    const memory = new WorkflowMemory();
    const set = setTool(memory, new Map());
    await set.executor({ key: 'modules', value: ['a', 'b'] });
    expect(JSON.parse(memory.get('modules')!)).toEqual(['a', 'b']);
  });
});

describe('substituteParams', () => {
  test('leaves an expression as written instead of running it', () => {
    expect(substituteParams('${typeof process}', new Map([['a', 1]]))).toBe('${typeof process}');
  });
});

describe('workflow expressions go through the sandbox', () => {
  test('a parameter mapping sees no host globals unless the workflow is trusted', async () => {
    expect(await evaluateParameterMapping('typeof process', new Map(), undefined, undefined, untrusted)).toBe('undefined');
    expect(await evaluateParameterMapping('typeof process', new Map(), undefined, undefined, { trusted: true })).toBe('object');
  });

  test('a mapping still reads params, result and value', async () => {
    const params = new Map<string, unknown>([['n', '2']]);
    expect(await evaluateParameterMapping("parseInt(params.get('n')) + 1", params, undefined, undefined, untrusted)).toBe(3);
    expect(await evaluateParameterMapping('result.id', params, { id: 'r1' }, undefined, untrusted)).toBe('r1');
    expect(await evaluateParameterMapping('value + "!"', params, undefined, 'hi', untrusted)).toBe('hi!');
    expect(await evaluateParameterMapping('plain prose', params, undefined, undefined, untrusted)).toBe('plain prose');
  });

  test('a mapping written as a plain placeholder resolves from params', async () => {
    const params = new Map<string, unknown>([['projectDirectory', '/work/omarchy'], ['empty', '']]);
    expect(await evaluateParameterMapping('${projectDirectory}', params, undefined, undefined, untrusted)).toBe('/work/omarchy');
    expect(await evaluateParameterMapping("${empty || 'fallback'}", params, undefined, undefined, untrusted)).toBe('fallback');
    expect(await evaluateParameterMapping('${missing}', params, undefined, undefined, untrusted)).toBe('${missing}');
    expect(await evaluateParameterMapping("params.get('projectDirectory')", params, undefined, undefined, untrusted)).toBe('/work/omarchy');
  });

  test('a prompt expression sees no host globals unless the workflow is trusted', async () => {
    expect(await substituteExpressions('${typeof process}', new Map(), untrusted)).toBe('undefined');
    expect(await substituteExpressions('${typeof process}', new Map(), { trusted: true })).toBe('object');
  });

  test('parameters whose names are not identifiers do not break the others', async () => {
    const template = "${errorMessage ? 'E: ' + errorMessage : ''}";
    for (const odd of ['scan-files__result', 'default', '__foreach_scan-loop_index']) {
      const params = new Map<string, unknown>([['errorMessage', 'boom'], [odd, 'x']]);
      expect(await substituteExpressions(template, params, untrusted)).toBe('E: boom');
    }
    expect(await substituteExpressions(template, new Map(), untrusted)).toBe('');
  });

  test('a trusted expression in a prompt runs only in a trusted workflow', async () => {
    class Recorder extends BaseLLMExecutor {
      prompts: string[] = [];
      async execute(prompt: string): Promise<Response> {
        this.prompts.push(prompt);
        await this.listTools().find((t) => t.name === 'finish')?.executor({});
        return { content: '' };
      }
    }
    const graph = (allowTrustedExpressions: boolean): StateGraphConfig => ({
      name: 'probe', version: '1.0.0', initialState: 'work', allowTrustedExpressions,
      states: [
        { type: 'SimpleTask', name: 'work', description: 'w', prompt: 'host: ${typeof process}', abilities: [], transitions: [{ name: 'finish', target: 'done' }] },
        { type: 'End', name: 'done', description: 'd' },
      ],
    });
    for (const [trusted, expected] of [[false, 'host: undefined'], [true, 'host: object']] as const) {
      const executor = new Recorder();
      await new StateBasedAgentFactory().createAgent(graph(trusted), { executor }).execute({});
      expect(executor.prompts[0]).toContain(expected);
    }
  });
});

describe('Operation parameter validation', () => {
  class Submitter extends BaseLLMExecutor {
    replies: string[] = [];
    constructor(private readonly report: string) { super(); }
    async execute(): Promise<Response> {
      const tool = this.listTools().find((t) => t.name === 'submit');
      if (tool && this.replies.length === 0) {
        const r = await tool.executor({ report: this.report });
        this.replies.push(typeof r === 'string' ? r : r.content);
      }
      return { content: '' };
    }
  }
  const graph = (trusted: boolean): StateGraphConfig => ({
    name: 'probe', version: '1.0.0', initialState: 'work', allowTrustedExpressions: trusted,
    states: [
      { type: 'Operation', name: 'work', description: 'w', prompt: 'p', requiredTransition: 'submit',
        requiredParams: [{ name: 'report', type: 'string', description: 'r', required: true, validation: "typeof value === 'string' && value.length > 0" }],
        targetState: 'done' },
      { type: 'End', name: 'done', description: 'd' },
    ],
  });

  for (const trusted of [false, true]) {
    test(`sees the submitted value (trusted=${trusted})`, async () => {
      const executor = new Submitter('a perfectly good report');
      const agent = new StateBasedAgentFactory().createAgent(graph(trusted), { executor });
      await agent.execute({});
      expect(executor.replies[0]).toContain('"success":true');
      expect(agent.getCurrentState()).toBe('done');
    });
  }

  test('rejects a value that fails it', async () => {
    const executor = new Submitter('');
    const agent = new StateBasedAgentFactory().createAgent(graph(false), { executor });
    await agent.execute({}).catch(() => undefined);
    expect(executor.replies[0]).toContain('Validation failed for parameter: report');
  });
});
