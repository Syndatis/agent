/**
 * The shipped adversarial-review workflow, run end to end on real executors
 * against a fake model endpoint, with its angles in parallel.
 *
 * Audit of two weeks of sessions: the review took 45% of all active time,
 * and 81% of each review was its angles run one after another. Angles are
 * independent, so they now run concurrently. What must still hold: every
 * angle gets its own review and debate, the skeptic still runs on the
 * secondary connection, each angle's findings reach memory, and the merge
 * sees them all.
 */
import fs from 'node:fs';
import path from 'node:path';

import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';

import OpenAILLMExecutor from '../../src/classes/OpenAILLMExecutor.js';
import type { ConnectionConfig } from '../../src/types/connection.js';
import type { StateGraphConfig } from '../../src/types/state-machine.js';

const CONNECTIONS: Record<string, ConnectionConfig> = {
  main: { id: 'main', name: 'main', provider: 'openai-compatible', baseUrl: 'http://main.local/v1', maxParallel: 3 },
  secondary: { id: 'secondary', name: 'secondary', provider: 'openai-compatible', baseUrl: 'http://secondary.local/v1', maxParallel: 3 },
};

vi.mock('../../src/services/ConnectionService.js', () => ({
  ConnectionService: {
    getConnection: async (id: string) => CONNECTIONS[id] ?? null,
    getDefaultExecutorConnectionId: () => 'main',
    createExecutor: async (conn: ConnectionConfig) => {
      const executor = new OpenAILLMExecutor(conn.baseUrl!, 'k');
      executor.setAutoPerformTool(true);
      return executor;
    },
  },
}));

const ANGLES = [
  { name: 'bounds', focus: 'off-by-one' },
  { name: 'lifetimes', focus: 'use after free' },
  { name: 'concurrency', focus: 'races' },
  { name: 'errors', focus: 'unchecked returns' },
  { name: 'api', focus: 'contract drift' },
];

interface Seen {
  host: string;
  tool: string;
  angle?: string;
}

/**
 * The fake model: answers each request with the call its state asks for,
 * read off the tools it is offered. Each answer takes a little while, so
 * requests from concurrent angles overlap.
 */
function installFakeModel(
  seen: Seen[],
  inFlight: { now: number; max: number; angles: Set<string>; maxAngles: number },
  options?: { skepticRaisesOnAngle?: string; proverPrompts?: string[] },
) {
  const raisedOnce = new Set<string>();
  globalThis.fetch = (async (input: unknown, init?: RequestInit) => {
    const url = String(input);
    const body = JSON.parse(String(init?.body)) as {
      messages: Array<{ role: string; content?: string }>;
      tools?: Array<{ function: { name: string } }>;
    };
    const offered = new Set((body.tools ?? []).map((t) => t.function.name));
    const text = body.messages.map((m) => m.content ?? '').join('\n');
    const angle = ANGLES.find((a) => text.includes(`"name":"${a.name}"`) || text.includes(`Angle: ${a.name}`) || text.includes(a.focus))?.name;
    const indexMatch = /Angle \(index (\d+)\)/.exec(text);

    const calls: Array<{ name: string; args: Record<string, unknown> }> = [];
    const d = { wfDescription: 'test step' };
    if (offered.has('angles_ready')) {
      calls.push({ name: 'memory_set', args: { ...d, key: 'angles', value: JSON.stringify(ANGLES) } });
      calls.push({ name: 'memory_set', args: { ...d, key: 'changeSummary', value: 'a change' } });
      calls.push({ name: 'angles_ready', args: d });
    } else if (offered.has('submit_candidates')) {
      calls.push({ name: 'submit_candidates', args: { ...d, candidates: `candidate for ${angle}` } });
    } else if (offered.has('submit_proof')) {
      if (angle === options?.skepticRaisesOnAngle) options?.proverPrompts?.push(text);
      calls.push({ name: 'submit_proof', args: { ...d, proverCase: `proof for ${angle}` } });
    } else if (offered.has('submit_rebuttal')) {
      if (angle && angle === options?.skepticRaisesOnAngle && !raisedOnce.has(angle)) {
        raisedOnce.add(angle);
        // Even if the skeptic passes agreed: true alongside newCandidates, the decision must loop.
        calls.push({
          name: 'submit_rebuttal',
          args: { ...d, skepticCase: `rebuttal for ${angle}`, agreed: true, newCandidates: `skeptic-found bug in ${angle}` },
        });
      } else {
        calls.push({ name: 'submit_rebuttal', args: { ...d, skepticCase: `rebuttal for ${angle}`, agreed: true } });
      }
    } else if (offered.has('next') && indexMatch) {
      calls.push({ name: 'memory_set', args: { ...d, key: `finding_${indexMatch[1]}`, value: `settled ${angle}` } });
      calls.push({ name: 'next', args: d });
    } else if (offered.has('submit_crosscheck')) {
      calls.push({ name: 'submit_crosscheck', args: { ...d, crossCheckFindings: `crosschecked: ${text.match(/settled \w+/g)?.join(', ')}` } });
    } else if (offered.has('submit_review')) {
      calls.push({ name: 'submit_review', args: { ...d, review: `merged: ${text.match(/settled \w+/g)?.join(', ')} | ${text.includes('crosschecked:') ? 'has-crosscheck' : 'no-crosscheck'}` } });
    }
    const tool = calls[calls.length - 1]?.name ?? '(text)';
    seen.push({ host: new URL(url).host, tool, angle });

    inFlight.now += 1;
    inFlight.max = Math.max(inFlight.max, inFlight.now);
    if (angle) inFlight.angles.add(angle);
    inFlight.maxAngles = Math.max(inFlight.maxAngles, inFlight.angles.size);
    await new Promise((r) => setTimeout(r, 25));
    inFlight.now -= 1;
    if (angle) inFlight.angles.delete(angle);

    const message = calls.length
      ? {
          role: 'assistant',
          content: '',
          tool_calls: calls.map((c, i) => ({
            id: `call_${seen.length}_${i}`,
            type: 'function',
            function: { name: c.name, arguments: JSON.stringify(c.args) },
          })),
        }
      : { role: 'assistant', content: 'done' };
    const payload = {
      id: 'x',
      object: 'chat.completion',
      model: 'fake',
      choices: [{ index: 0, message, finish_reason: calls.length ? 'tool_calls' : 'stop' }],
      usage: { prompt_tokens: 1, completion_tokens: 1, total_tokens: 2 },
    };
    return new Response(JSON.stringify(payload), { status: 200, headers: { 'content-type': 'application/json' } });
  }) as typeof globalThis.fetch;
}

const originalFetch = globalThis.fetch;
beforeEach(() => {
  vi.clearAllMocks();
});
afterEach(() => {
  globalThis.fetch = originalFetch;
});

function loadWorkflow(): StateGraphConfig {
  return JSON.parse(
    fs.readFileSync(path.join(__dirname, '../../workflows/adversarial-review.json'), 'utf8'),
  ) as StateGraphConfig;
}

describe('adversarial-review with parallel angles', () => {
  it('reviews every angle, several at once, keeps the skeptic on its own connection, and merges all findings', async () => {
    const seen: Seen[] = [];
    const inFlight = { now: 0, max: 0, angles: new Set<string>(), maxAngles: 0 };
    installFakeModel(seen, inFlight);

    const { StateBasedAgentFactory } = await import('../../src/agents/StateBasedAgentFactory.js');
    const config = loadWorkflow();
    const inputs = {
      projectFolder: process.cwd(),
      query: 'Review the change.',
      mainConnection: 'main',
      secondaryConnection: 'secondary',
      maxDebateRounds: 3,
    };
    const base = new OpenAILLMExecutor(CONNECTIONS.main.baseUrl!, 'k');
    base.setAutoPerformTool(true);
    const agent = new StateBasedAgentFactory().createAgent(config, {
      executor: base,
      tools: [],
      initialParams: inputs,
      defaultConnection: CONNECTIONS.main,
      descriptiveMode: true,
    });

    await agent.execute(inputs);

    // Every angle ran its full debate once, and recorded its finding.
    for (const a of ANGLES) {
      for (const step of ['submit_candidates', 'submit_proof', 'submit_rebuttal']) {
        expect(seen.filter((s) => s.angle === a.name && s.tool === step), `${a.name} ${step}`).toHaveLength(1);
      }
    }
    const memory = agent.getWorkflowMemory();
    for (let i = 0; i < ANGLES.length; i++) expect(memory.get(`finding_${i}`)).toBe(`settled ${ANGLES[i].name}`);

    // Several angles were in flight at once, never more than the connection allows.
    expect(inFlight.maxAngles).toBeGreaterThanOrEqual(2);
    expect(inFlight.max).toBeLessThanOrEqual(3);

    // The skeptic and cross-check ran on the secondary connection; everything else on main.
    expect(seen.filter((s) => s.tool === 'submit_rebuttal').every((s) => s.host === 'secondary.local')).toBe(true);
    expect(seen.filter((s) => s.tool === 'submit_crosscheck')).toHaveLength(1);
    expect(seen.filter((s) => s.tool === 'submit_crosscheck').every((s) => s.host === 'secondary.local')).toBe(true);
    expect(seen.filter((s) => s.tool === 'submit_proof').every((s) => s.host === 'main.local')).toBe(true);

    // The merge saw every angle's finding and the cross-check result.
    const review = String(agent.getStateParameters().get('review') ?? '');
    for (const a of ANGLES) expect(review).toContain(`settled ${a.name}`);
    expect(review).toContain('has-crosscheck');
  }, 60_000);

  it('loops back to prove with appended candidates when the skeptic raises newCandidates', async () => {
    const seen: Seen[] = [];
    const inFlight = { now: 0, max: 0, angles: new Set<string>(), maxAngles: 0 };
    const proverPrompts: string[] = [];
    installFakeModel(seen, inFlight, { skepticRaisesOnAngle: 'api', proverPrompts });

    const { StateBasedAgentFactory } = await import('../../src/agents/StateBasedAgentFactory.js');
    const config = loadWorkflow();
    const inputs = {
      projectFolder: process.cwd(),
      query: 'Review the change.',
      mainConnection: 'main',
      secondaryConnection: 'secondary',
      maxDebateRounds: 3,
    };
    const base = new OpenAILLMExecutor(CONNECTIONS.main.baseUrl!, 'k');
    base.setAutoPerformTool(true);
    const agent = new StateBasedAgentFactory().createAgent(config, {
      executor: base,
      tools: [],
      initialParams: inputs,
      defaultConnection: CONNECTIONS.main,
      descriptiveMode: true,
    });

    await agent.execute(inputs);

    // `api` ran two prove/skeptic rounds; the second prove prompt saw the skeptic's new candidate.
    expect(seen.filter((s) => s.angle === 'api' && s.tool === 'submit_proof')).toHaveLength(2);
    expect(seen.filter((s) => s.angle === 'api' && s.tool === 'submit_rebuttal')).toHaveLength(2);
    expect(proverPrompts).toHaveLength(2);
    expect(proverPrompts[1]).toContain('skeptic-found bug in api');
    // Other angles still settled in one round.
    expect(seen.filter((s) => s.angle === 'bounds' && s.tool === 'submit_proof')).toHaveLength(1);
  }, 60_000);
});
