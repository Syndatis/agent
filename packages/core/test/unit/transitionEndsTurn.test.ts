import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { fileURLToPath } from 'node:url';

import { afterAll, afterEach, beforeAll, describe, expect, it } from 'vitest';

import { StateBasedAgentFactory } from '../../src/agents/StateBasedAgentFactory.js';
import OpenAILLMExecutor from '../../src/classes/OpenAILLMExecutor.js';
import type { InstrumentationEvent } from '../../src/lib/instrumentation.js';

/**
 * Regression for the run in which an entire implementation-planner workflow
 * executed inside its FIRST state's turn. A transition tool switched the
 * state and swapped the tool set, but nothing ended the executor's tool-call
 * loop, so an eager model that kept calling tools after "Transitioned to X"
 * never received the prompt of any later state — it invented its own memory
 * keys, got `*not available*` where the draft should have been, and looped.
 *
 * Drives the real executor (stubbed API) through the real shipped workflow
 * with exactly that eager model.
 */

type Call = { name: string; args?: Record<string, unknown> };
type Step = string | Call[];
type SeenRequest = { messages: number; lastRole: string; userPrompt: string; toolMessages: string[] };

const workflowPath = fileURLToPath(new URL('../../workflows/implementation-planner.json', import.meta.url));
const config = JSON.parse(fs.readFileSync(workflowPath, 'utf8')) as Parameters<StateBasedAgentFactory['createAgent']>[0];

const ms = (key: string): Call => ({ name: 'memory_set', args: { key, value: 'v', wfDescription: 'w' } });
const next = (): Call => ({ name: 'next', args: { wfDescription: 'go' } });
const done = (): Call => ({ name: 'done', args: { plan: 'p', plan_path: 'docs/x.md', wfDescription: 'go' } });

function stubApi(script: Step[]): SeenRequest[] {
  const requests: SeenRequest[] = [];
  let n = 0;
  globalThis.fetch = (async (_input: unknown, init?: RequestInit) => {
    const body = JSON.parse(String(init?.body)) as { messages: Array<{ role: string; content?: string }> };
    const lastUser = [...body.messages].reverse().find((m) => m.role === 'user');
    requests.push({
      messages: body.messages.length,
      lastRole: body.messages[body.messages.length - 1].role,
      userPrompt: (lastUser?.content ?? '').replace(/\s+/g, ' ').slice(0, 60),
      toolMessages: body.messages.filter((m) => m.role === 'tool').map((m) => m.content ?? ''),
    });
    const step = script[n++] ?? 'nothing more to do.';
    const message = typeof step === 'string'
      ? { role: 'assistant', content: step }
      : {
          role: 'assistant',
          content: '',
          tool_calls: step.map((c, i) => ({
            id: `call_${n}_${i}`,
            type: 'function',
            function: { name: c.name, arguments: JSON.stringify(c.args ?? {}) },
          })),
        };
    const payload = {
      id: 'x', object: 'chat.completion', model: 'fake',
      choices: [{ index: 0, message, finish_reason: typeof step === 'string' ? 'stop' : 'tool_calls' }],
      usage: { prompt_tokens: 1, completion_tokens: 1, total_tokens: 2 },
    };
    return new Response(JSON.stringify(payload), { status: 200, headers: { 'content-type': 'application/json' } });
  }) as typeof globalThis.fetch;
  return requests;
}

async function run(script: Step[], project: string) {
  const requests = stubApi(script);
  const events: InstrumentationEvent[] = [];
  const executor = new OpenAILLMExecutor('http://fake.local/v1', 'k');
  const inputs = { task: 'demo', projectFolder: project, referenceDocs: '' };
  const agent = new StateBasedAgentFactory().createAgent(config, {
    executor,
    tools: [],
    instrumentation: { emit: (e) => events.push(e) },
    initialParams: inputs,
    workingDirectory: project,
  });
  await agent.execute(inputs);
  const transitions = events
    .filter((e) => e.type === 'agent_progress' && (e.data as { toState?: string })?.toState)
    .map((e) => `${(e.data as { fromState: string }).fromState}->${(e.data as { toState: string }).toState}`);
  return { agent, requests, transitions };
}

const originalFetch = globalThis.fetch;
let project: string;
beforeAll(() => { project = fs.mkdtempSync(path.join(os.tmpdir(), 'turn-end-')); });
afterAll(() => { fs.rmSync(project, { recursive: true, force: true }); });
afterEach(() => { globalThis.fetch = originalFetch; });

describe('a transition ends the turn, so every state gets its own prompt', () => {
  it('prompts each state afresh even when the model never stops calling tools', async () => {
    const { agent, requests, transitions } = await run([
      [ms('project_context'), ms('verification_inventory'), next()],
      [ms('draft_plan'), next()],
      [ms('critique'), next()],
      [done()],
    ], project);

    expect(agent.getCurrentState()).toBe('end');
    expect(transitions).toEqual([
      'explore->draft_plan', 'draft_plan->critique', 'critique->finalize', 'finalize->end',
    ]);
    // Four states, four fresh requests: each a new user prompt (not a
    // follow-up to a tool result), each on a cleared history (system +
    // prompt), each carrying that state's own instructions.
    expect(requests.map((r) => r.lastRole)).toEqual(['user', 'user', 'user', 'user']);
    expect(requests.map((r) => r.messages)).toEqual([2, 2, 2, 2]);
    expect(requests.map((r) => r.userPrompt.split(' ').slice(0, 3).join(' '))).toEqual([
      'You are preparing',
      'Draft the implementation',
      'You are the',
      'Finalize the implementation',
    ]);
  });

  it('refuses a transition into a state whose memory input is missing, then lets it through once written', async () => {
    const { agent, requests, transitions } = await run([
      [ms('project_context'), ms('verification_inventory'), next()],
      [ms('plan_doc_body_part1'), next()],   // the observed mistake: the draft under an invented key
      [ms('draft_plan'), next()],            // what the refusal must lead to
      [ms('critique'), next()],
      [done()],
    ], project);

    expect(agent.getCurrentState()).toBe('end');
    expect(transitions).toEqual([
      'explore->draft_plan', 'draft_plan->critique', 'critique->finalize', 'finalize->end',
    ]);

    // The refused `next` answered in place, and the turn went on (request 3
    // is a follow-up carrying the refusal), still in draft_plan.
    const followUp = requests[2];
    expect(followUp.lastRole).toBe('tool');
    expect(followUp.userPrompt).toMatch(/^Draft the implementation/);
    const refusal = followUp.toolMessages.find((m) => m.includes('[TRANSITION_REFUSED]'));
    expect(refusal).toBeDefined();
    expect(refusal).toContain("you are still in state 'draft_plan'");
    expect(refusal).toContain('$memory("draft_plan")');
    expect(refusal).toContain('plan_doc_body_part1');
    expect(refusal).toContain('memory_set');
    expect(refusal).toContain("call 'next' again");
  });
});
