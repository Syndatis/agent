import fs from 'fs';
import path from 'path';
import { fileURLToPath } from 'url';

import { describe, it, expect } from 'vitest';

import { StateBasedAgentFactory } from '../../src/agents/StateBasedAgentFactory';
import { workflowCanWrite } from '../../src/agents/write-capability';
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
 * Structural smoke tests for the postmortem-remediation workflows: loadable,
 * schema-shaped, and passing the factory's reachability / transition
 * validation. Does NOT run any LLMs.
 */
describe('code-researcher.json', () => {
  it('builds into a valid StateMachineAgent', () => {
    const config = load('code-researcher');
    expect(config.initialState).toBe('prepare_source');

    const factory = new StateBasedAgentFactory();
    const agent = factory.createAgent(config, { executor: new NoopExecutor() as any });
    expect(agent.getCurrentState()).toBe('prepare_source');

    // The study loop is a parallel Foreach over the outlined modules.
    const loop = config.states.find((s) => s.name === 'study_modules');
    expect(loop?.type).toBe('Foreach');
    if (loop && loop.type === 'Foreach') {
      expect(loop.parallel).toBe(true);
      expect(loop.repeatTransition).toBe('study_module');
      expect(loop.finishTransition).toBe('compose');
    }
    // The worker is read-only + memory; only compose can write files.
    const worker = config.states.find((s) => s.name === 'study_module');
    expect((worker as any).abilities).not.toContain('file:write');
    expect((worker as any).abilities).not.toContain('shell:exec');
    const compose = config.states.find((s) => s.name === 'compose');
    expect((compose as any).abilities).toContain('file:write');
    // Declared outputs match the End state's emissions.
    expect(config.outputParameters?.map((p) => p.name).sort()).toEqual(['report', 'reportPath']);
  });
});

describe('implementation-planner.json', () => {
  it('builds into a valid StateMachineAgent', () => {
    const config = load('implementation-planner');
    expect(config.initialState).toBe('explore');

    const factory = new StateBasedAgentFactory();
    const agent = factory.createAgent(config, { executor: new NoopExecutor() as any });
    expect(agent.getCurrentState()).toBe('explore');

    // Exploration is strictly read-only; only finalize writes the plan.
    const explore = config.states.find((s) => s.name === 'explore');
    expect((explore as any).abilities).not.toContain('file:write');
    expect((explore as any).abilities).not.toContain('shell:exec');
    const finalize = config.states.find((s) => s.name === 'finalize');
    expect((finalize as any).abilities).toContain('file:write');

    // The plan flows draft → critique → finalize: the critique pass is
    // load-bearing (gates must be attacked before the plan is written).
    const draft = config.states.find((s) => s.name === 'draft_plan');
    expect((draft as any).transitions[0].target).toBe('critique');
    expect(config.outputParameters?.map((p) => p.name).sort()).toEqual(['plan', 'planPath']);
  });
});

describe('adversarial-review.json', () => {
  it('builds into a valid StateMachineAgent', async () => {
    const config = load('adversarial-review');
    expect(config.initialState).toBe('planAngles');

    const factory = new StateBasedAgentFactory();
    const agent = factory.createAgent(config, { executor: new NoopExecutor() as any });
    expect(agent.getCurrentState()).toBe('planAngles');

    // The whole review is read-only — no state may write files, edit code, or
    // run a shell (read-only git inspection uses `git:read`), so read-only
    // subagents can invoke it.
    expect(await workflowCanWrite(config as unknown as { states: Array<Record<string, unknown>> })).toBe(false);
    for (const s of config.states) {
      const abilities = ((s as any).abilities ?? []) as string[];
      expect(abilities).not.toContain('file:write');
      expect(abilities).not.toContain('file:edit');
      expect(abilities).not.toContain('file:structured_write');
      expect(abilities).not.toContain('shell:exec');
    }

    // Angles are chosen dynamically, looped over, and followed by a cross-angle check before merge.
    const loop = config.states.find((s) => s.name === 'reviewAngles');
    expect(loop?.type).toBe('Foreach');
    if (loop && loop.type === 'Foreach') {
      expect(loop.repeatTransition).toBe('angleReview');
      expect(loop.finishTransition).toBe('crossCheck');
      expect(loop.iteratorParam).toBe('angle');
    }
    const crossCheck = config.states.find((s) => s.name === 'crossCheck');
    expect(crossCheck?.type).toBe('Operation');
    expect((crossCheck as any).connectionId).toBe('${secondaryConnection}');
    expect((crossCheck as any).targetState).toBe('merge');

    // The prover/skeptic debate is a real loop: the decision can send control
    // back to `prove` for another round, and prover vs skeptic run on
    // different connections so the debate is genuinely adversarial.
    const decision = config.states.find((s) => s.name === 'debateDecision');
    expect(decision?.type).toBe('Decision');
    const another = (decision as any).transitions.find(
      (t: any) => t.name === 'another_round',
    );
    expect(another.target).toBe('prove');
    const prover = config.states.find((s) => s.name === 'prove');
    const skeptic = config.states.find((s) => s.name === 'skeptic');
    expect((prover as any).connectionId).toBe('${mainConnection}');
    expect((skeptic as any).connectionId).toBe('${secondaryConnection}');
    expect((skeptic as any).requiredParams.map((p: any) => p.name)).toContain('newCandidates');

    // Inner review/debate/cross-check states have internet, KB read, and read-only git access.
    for (const stateName of ['planAngles', 'angleReview', 'prove', 'skeptic', 'crossCheck']) {
      const st = config.states.find((s) => s.name === stateName) as any;
      expect(st.abilities, stateName).toEqual(expect.arrayContaining(['internet:fetch', 'knowledge:read', 'git:read']));
    }

    expect(config.outputParameters?.map((p) => p.name)).toEqual(['review']);
  });
});
