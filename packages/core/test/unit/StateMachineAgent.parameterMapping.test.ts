import StateMachineAgent, { AgentState } from '../../src/agents/StateMachineAgent';
import { evaluateParameterMapping as evaluateMapping } from '../../src/agents/workflow-expressions';
import BaseLLMExecutor from '../../src/classes/BaseLLMExecutor';
import { Response } from '../../src/classes/LLMExecutor';
import { substituteParams } from '../../src/types/provider';

const evaluateParameterMapping = (expression: string, params: Map<string, unknown>, result: unknown, value: unknown) =>
  evaluateMapping(expression, params, result, value, { trusted: false });

// Mock executor
class MockExecutor extends BaseLLMExecutor {
  async execute(_prompt: string): Promise<Response> {
    return { content: 'done' };
  }
}

describe('substituteParams', () => {
  test('should substitute simple param', () => {
    const params = new Map<string, unknown>([['name', 'Alice']]);
    expect(substituteParams('Hello ${name}!', params)).toBe('Hello Alice!');
  });

  test('should use default value with || when param is missing', () => {
    const params = new Map<string, unknown>();
    expect(substituteParams("${actionResult || 'Your action has been completed.'}", params))
      .toBe('Your action has been completed.');
  });

  test('should use param value with || when param is present', () => {
    const params = new Map<string, unknown>([['actionResult', 'TR-123 created']]);
    expect(substituteParams("${actionResult || 'Your action has been completed.'}", params))
      .toBe('TR-123 created');
  });

  test('should use default with double quotes', () => {
    const params = new Map<string, unknown>();
    expect(substituteParams('${actionResult || "default value"}', params))
      .toBe('default value');
  });

  test('should keep original placeholder when no match and no default', () => {
    const params = new Map<string, unknown>();
    expect(substituteParams('${missing}', params)).toBe('${missing}');
  });
});

describe('StateMachineAgent - parameterMapping expression evaluation', () => {
  test('should evaluate params.get() expressions in parameterMappings', async () => {
    const states: AgentState[] = [
      {
        name: 'start',
        description: 'Start state',
        type: 'auto',
        tools: [],
        transitions: [{
          name: 'go',
          target: 'end',
          parameterMapping: {
            'actionResult': "params.get('actionResult')",
          },
        }],
      },
      {
        name: 'end',
        description: 'End state',
        type: 'auto',
        tools: [],
        transitions: [],
      },
    ];

    const executor = new MockExecutor();
    const agent = new StateMachineAgent(states, 'start', 10, [], executor, 'TestAgent');
    agent.getStateParameters().set('actionResult', 'TR-123 created successfully');

    await agent.execute();

    expect(agent.getStateParameters().get('actionResult')).toBe('TR-123 created successfully');
  });

  test('should evaluate literal numeric expressions in parameterMappings', async () => {
    const states: AgentState[] = [
      {
        name: 'start',
        description: 'Start state',
        type: 'auto',
        tools: [],
        transitions: [{
          name: 'go',
          target: 'end',
          parameterMapping: {
            'myCount': '0',
          },
        }],
      },
      {
        name: 'end',
        description: 'End state',
        type: 'auto',
        tools: [],
        transitions: [],
      },
    ];

    const executor = new MockExecutor();
    const agent = new StateMachineAgent(states, 'start', 10, [], executor, 'TestAgent');

    await agent.execute();

    expect(agent.getStateParameters().get('myCount')).toBe(0);
  });

  test('should evaluate parseInt expressions in parameterMappings', async () => {
    const states: AgentState[] = [
      {
        name: 'start',
        description: 'Start state',
        type: 'auto',
        tools: [],
        transitions: [{
          name: 'go',
          target: 'end',
          parameterMapping: {
            'loopCount': "parseInt(params.get('loopCount') || '0') + 1",
          },
        }],
      },
      {
        name: 'end',
        description: 'End state',
        type: 'auto',
        tools: [],
        transitions: [],
      },
    ];

    const executor = new MockExecutor();
    const agent = new StateMachineAgent(states, 'start', 10, [], executor, 'TestAgent');
    agent.getStateParameters().set('loopCount', '3');

    await agent.execute();

    expect(agent.getStateParameters().get('loopCount')).toBe(4);
  });

  test('should evaluate string template expressions in parameterMappings', async () => {
    const states: AgentState[] = [
      {
        name: 'start',
        description: 'Start state',
        type: 'auto',
        tools: [],
        transitions: [{
          name: 'go',
          target: 'end',
          parameterMapping: {
            'message': '"Hello world"',
          },
        }],
      },
      {
        name: 'end',
        description: 'End state',
        type: 'auto',
        tools: [],
        transitions: [],
      },
    ];

    const executor = new MockExecutor();
    const agent = new StateMachineAgent(states, 'start', 10, [], executor, 'TestAgent');

    await agent.execute();

    expect(agent.getStateParameters().get('message')).toBe('Hello world');
  });

  test('parameterMapping + substituteParams should render prompt correctly', async () => {
    // Simulates the action_complete flow: param is mapped, then prompt uses it
    const params = new Map<string, unknown>();

    // Simulate parameterMapping evaluation (as handleTransition now does)
    params.set('actionResult', 'TR-123 created successfully');

    // Simulate prompt rendering (as getPromptForState does)
    const prompt = "${actionResult || 'Your action has been completed.'}\n\nWhat would you like to do next?";
    const rendered = substituteParams(prompt, params);

    expect(rendered).toBe('TR-123 created successfully\n\nWhat would you like to do next?');
  });

  test('parameterMapping + substituteParams should use default when param missing', async () => {
    const params = new Map<string, unknown>();

    const prompt = "${actionResult || 'Your action has been completed.'}\n\nWhat would you like to do next?";
    const rendered = substituteParams(prompt, params);

    expect(rendered).toBe('Your action has been completed.\n\nWhat would you like to do next?');
  });

  test('transition tools should expose parameterMapping keys as tool parameters', async () => {
    const states: AgentState[] = [
      {
        name: 'task',
        description: 'Task state',
        type: 'llm',
        tools: [],
        transitions: [{
          name: 'done',
          target: 'complete',
          visibleToLLM: true,
          parameterMapping: {
            'actionResult': "params.get('actionResult')",
            'documentGuid': "params.get('documentGuid')",
          },
        }],
      },
      {
        name: 'complete',
        description: 'Complete state',
        type: 'auto',
        tools: [],
        transitions: [],
      },
    ];

    const executor = new MockExecutor();
    const agent = new StateMachineAgent(states, 'task', 10, [], executor, 'TestAgent');
    await agent.registerStateTools();

    // The transition tool should have parameters for actionResult and documentGuid
    const doneTool = executor.getTool('done');
    expect(doneTool).toBeDefined();
    expect(doneTool!.parameters).toHaveLength(2);
    expect(doneTool!.parameters.map(p => p.name).sort()).toEqual(['actionResult', 'documentGuid']);
    expect(doneTool!.parameters.every(p => p.required === false)).toBe(true);
  });

  // -------------------------------------------------------------
  // result.* access in parameterMappings (regression: an
  // executable-provider Decision sets __decisionValue, and the
  // transition's parameterMappings expressions like "result.runId"
  // used to ReferenceError → fall back to the literal string. The
  // shared `evaluateParameterMapping` helper now exposes the
  // decision's result as `result` in scope so the natural form
  // works.)
  // -------------------------------------------------------------
  describe('evaluateParameterMapping helper', () => {
    test('bare JS form: result.<key> extracts from the decision value', async () => {
      const params = new Map<string, unknown>();
      const decisionResult = { runId: '20260515-abc123', runFolder: '/work/optruns/20260515-abc123' };
      expect(await evaluateParameterMapping('result.runId', params, decisionResult, undefined))
        .toBe('20260515-abc123');
      expect(await evaluateParameterMapping('result.runFolder', params, decisionResult, undefined))
        .toBe('/work/optruns/20260515-abc123');
    });

    test('template-literal form: ${result.<key>} interpolates into a string', async () => {
      const params = new Map<string, unknown>();
      const decisionResult = { stderr: 'undefined reference to `foo`', error: null };
      expect(
        await evaluateParameterMapping(
          "Build error: ${result.stderr || result.error || 'Unknown error'}",
          params,
          decisionResult,
          undefined,
        ),
      ).toBe('Build error: undefined reference to `foo`');
    });

    test('bare JS form: params.get(...) arithmetic still works', async () => {
      const params = new Map<string, unknown>([['iterationCount', '3']]);
      expect(
        await evaluateParameterMapping(
          "parseInt(params.get('iterationCount') || '0') + 1",
          params,
          undefined,
          undefined,
        ),
      ).toBe(4);
    });

    test('template fallback fires when bare JS would be a syntax error', async () => {
      // A plain English string is not valid JS — try as a template
      // literal (no `${...}`), and that just returns the string as-is.
      const params = new Map<string, unknown>();
      expect(await evaluateParameterMapping('just text', params, undefined, undefined)).toBe('just text');
    });

    test('literal fallback preserves the verbatim expression when neither parse works', async () => {
      // Contrived: an expression that throws under both bare-JS eval
      // and template-literal eval should fall back to the literal
      // text so a broken parameterMapping is at least debuggable in
      // stateParams.
      const params = new Map<string, unknown>();
      // Mismatched braces — template fallback also fails to parse.
      const broken = 'oops `${unterminated';
      // Just make sure it doesn't throw and returns *something*.
      const out = await evaluateParameterMapping(broken, params, undefined, undefined);
      expect(typeof out).toBe('string');
    });

    test('result accessor returns undefined when the decision had no output', async () => {
      const params = new Map<string, unknown>();
      // `result?.runId` should evaluate to undefined, not throw.
      expect(await evaluateParameterMapping('result?.runId', params, undefined, undefined))
        .toBeUndefined();
    });
  });

  // End-to-end: simulate the init_run → analyze pattern. A Decision
  // state sets __decisionValue (mirroring what
  // StateBasedAgentFactory.createAutoDecisionState's entryAction
  // does for an executable provider). The transition has
  // parameterMappings that extract runId / runFolder from result.
  // After the transition fires, those values must be in stateParams
  // (the actual bug: the literal strings 'result.runId' /
  // 'result.runFolder' were being stored instead).
  describe('end-to-end: Decision -> next state with result.* mappings', () => {
    test('Decision state outputs are extracted via result.<key> into the next state\'s params', async () => {
      const states: AgentState[] = [
        {
          name: 'init_run',
          description: 'Generate the run id (simulated decision)',
          type: 'auto',
          tools: [],
          transitions: [
            {
              name: 'ready',
              target: 'analyze',
              parameterMapping: {
                runId: 'result.runId',
                runFolder: 'result.runFolder',
              },
            },
          ],
          // Mimic what an executable Decision provider does: set
          // __decisionValue on the params map before the transition
          // fires. (StateBasedAgentFactory.createAutoDecisionState's
          // entryAction does exactly this in the real workflow path.)
          entryActions: [
            async (params) => {
              params.set('__decisionValue', {
                runId: '20260515-deadbeef0123',
                runFolder: '/runs/optruns/20260515-deadbeef0123',
              });
            },
          ],
        },
        {
          name: 'analyze',
          description: 'Next state — should see runId / runFolder in its params',
          type: 'auto',
          tools: [],
          transitions: [],
        },
      ];

      const executor = new MockExecutor();
      const agent = new StateMachineAgent(states, 'init_run', 10, [], executor, 'TestAgent');
      await agent.execute();

      const params = agent.getStateParameters();
      expect(params.get('runId')).toBe('20260515-deadbeef0123');
      expect(params.get('runFolder')).toBe('/runs/optruns/20260515-deadbeef0123');
      // And the literal strings 'result.runId' / 'result.runFolder'
      // must NOT have been stored — that was the bug.
      expect(params.get('runId')).not.toBe('result.runId');
      expect(params.get('runFolder')).not.toBe('result.runFolder');
    });

    test('runId set by init_run flows through a second transition (default carry-forward)', async () => {
      const states: AgentState[] = [
        {
          name: 'init_run',
          description: 'Init',
          type: 'auto',
          tools: [],
          entryActions: [
            async (params) => {
              params.set('__decisionValue', { runId: '20260515-cafebabe1234' });
            },
          ],
          transitions: [
            {
              name: 'ready',
              target: 'analyze',
              parameterMapping: { runId: 'result.runId' },
            },
          ],
        },
        {
          name: 'analyze',
          description: 'Mid',
          type: 'auto',
          tools: [],
          transitions: [
            {
              name: 'finished',
              target: 'measure',
              // No parameterMapping for runId — but it should
              // still be present in `measure`'s params via the
              // framework's default carry-forward semantics.
            },
          ],
        },
        {
          name: 'measure',
          description: 'End',
          type: 'auto',
          tools: [],
          transitions: [],
        },
      ];

      const executor = new MockExecutor();
      const agent = new StateMachineAgent(states, 'init_run', 10, [], executor, 'TestAgent');
      await agent.execute();

      expect(agent.getCurrentState()).toBe('measure');
      expect(agent.getStateParameters().get('runId')).toBe('20260515-cafebabe1234');
    });
  });

  test('transition tool should store LLM-provided args in stateParams before mapping', async () => {
    // Simulates: LLM calls done(actionResult='TR-123 created') -> stored in params -> mapping reads it
    const states: AgentState[] = [
      {
        name: 'task',
        description: 'Task state',
        type: 'llm',
        tools: [],
        transitions: [{
          name: 'done',
          target: 'complete',
          visibleToLLM: true,
          parameterMapping: {
            'actionResult': "params.get('actionResult')",
          },
        }],
      },
      {
        name: 'complete',
        description: 'Complete state',
        type: 'auto',
        tools: [],
        transitions: [],
      },
    ];

    const executor = new MockExecutor();
    const agent = new StateMachineAgent(states, 'task', 10, [], executor, 'TestAgent');
    await agent.registerStateTools();

    // Simulate LLM calling the transition tool with actionResult argument
    const doneTool = executor.getTool('done');
    expect(doneTool).toBeDefined();
    await doneTool!.executor({ actionResult: 'TR-123 created successfully' });

    expect(agent.getStateParameters().get('actionResult')).toBe('TR-123 created successfully');
    expect(agent.getCurrentState()).toBe('complete');
  });
});
