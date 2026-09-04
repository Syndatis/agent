import fs from 'fs';
import path from 'path';
import { fileURLToPath } from 'url';

import { describe, it, expect } from 'vitest';

import { StateBasedAgentFactory } from '../../src/agents/StateBasedAgentFactory';
import BaseLLMExecutor from '../../src/classes/BaseLLMExecutor';
import { Response } from '../../src/classes/LLMExecutor';
import type { StateGraphConfig } from '../../src/types/state-machine';

const __dirname = path.dirname(fileURLToPath(import.meta.url));

class NoopExecutor extends BaseLLMExecutor {
  async execute(): Promise<Response> {
    return { content: '' };
  }
}

function load(name: string): StateGraphConfig {
  const raw = fs.readFileSync(path.join(__dirname, `../../workflows/${name}.json`), 'utf8');
  return JSON.parse(raw) as StateGraphConfig;
}

/**
 * Structural smoke test for the shipped coding-council workflow: it must be
 * loadable, schema-shaped, and pass the factory's reachability / transition
 * validation. This does NOT run the LLMs.
 */
describe('coding-council.json', () => {
  it('builds into a valid StateMachineAgent', () => {
    const config = load('coding-council');

    expect(config.iterative).toBe(true);
    expect(config.persistentMemory?.scope).toBe('workflow+project');
    expect(config.initialState).toBe('awaitQuery');

    const factory = new StateBasedAgentFactory();
    const agent = factory.createAgent(config, { executor: new NoopExecutor() as any });

    // createAgent runs validateStateConfiguration (reachability + target
    // existence); reaching here means the graph is well-formed.
    expect(agent.getCurrentState()).toBe('awaitQuery');
  });

  it('delegates its research phase to the research-council subagent', () => {
    const config = load('coding-council');

    // The read-only explore/synthesize phase was extracted into a standalone
    // `research-council` workflow; the council now reaches it via a Subagent
    // state instead of inlining the explorers.
    expect(config.states.find((s) => s.name === 'explore')).toBeUndefined();
    expect(config.states.find((s) => s.name === 'synthesize')).toBeUndefined();

    // The first request goes straight into the research subagent.
    const awaitQuery = config.states.find((s) => s.name === 'awaitQuery');
    const ask = (awaitQuery as any)?.options?.find((o: any) => o.name === 'ask');
    expect(ask?.transition).toBe('research');

    const research = config.states.find((s) => s.name === 'research');
    expect(research?.type).toBe('Subagent');
    if (research && research.type === 'Subagent') {
      expect(research.workflowId).toBe('research-council');
      // The council passes its OWN connections down to the child.
      expect(research.inputMappings?.mainConnection).toContain('mainConnection');
      expect(research.inputMappings?.secondaryConnection).toContain('secondaryConnection');
      expect(research.inputMappings?.tertiaryConnection).toContain('tertiaryConnection');
      // The reconciled plan flows back into the parent and drives `edit`.
      expect(research.returnParams).toContain('plan');
      expect(research.targetState).toBe('edit');
    }
  });
});

/**
 * The research phase, now its own workflow: parallel read-only exploration on
 * the three council connections, reconciled into a single plan. Runnable
 * standalone (pure code analysis, no writes) and as the council's subagent.
 */
describe('research-council.json', () => {
  it('builds into a valid StateMachineAgent', () => {
    const config = load('research-council');
    expect(config.initialState).toBe('explore');

    const factory = new StateBasedAgentFactory();
    const agent = factory.createAgent(config, { executor: new NoopExecutor() as any });
    expect(agent.getCurrentState()).toBe('explore');

    // The plan is the workflow's declared output (returned to the caller /
    // pulled back by the council's subagent).
    expect(config.outputParameters?.map((p) => p.name)).toEqual(['plan']);
  });

  it('explores read-only on the three connections, then synthesizes a plan', () => {
    const config = load('research-council');

    // The parallel explore state has three agents on the three connections.
    const explore = config.states.find((s) => s.name === 'explore');
    expect(explore?.type).toBe('ParallelSubagents');
    if (explore && explore.type === 'ParallelSubagents') {
      expect(explore.agents.map((a) => a.connectionId)).toEqual([
        '${mainConnection}',
        '${secondaryConnection}',
        '${tertiaryConnection}',
      ]);
      // Explorers are read-only: no write/exec abilities.
      for (const a of explore.agents) {
        expect(a.abilities).not.toContain('file:write');
        expect(a.abilities).not.toContain('file:edit');
        expect(a.abilities).not.toContain('shell:exec');
      }
      expect(explore.targetState).toBe('synthesize');
    }

    // Synthesis is also read-only (no editing) and emits the plan.
    const synthesize = config.states.find((s) => s.name === 'synthesize');
    expect(synthesize?.type).toBe('Operation');
    if (synthesize && synthesize.type === 'Operation') {
      expect(synthesize.abilities).not.toContain('file:write');
      expect(synthesize.abilities).not.toContain('file:edit');
      expect(synthesize.abilities).not.toContain('shell:exec');
      expect(synthesize.requiredTransition).toBe('submit_plan');
      expect(synthesize.targetState).toBe('end');
    }
  });
});
