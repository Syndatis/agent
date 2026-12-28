/** The coding agents' names, and which of them have a goal. */
import { describe, expect, it } from 'vitest';

import {
  agentDefaultLabel,
  agentName,
  agentReportsUsage,
  agentSignsInHere,
  chatHasGoal,
  CODING_PROVIDERS,
  codingAgentHasGoal,
  goalAgentOf,
  goalDescription,
  goalMoves,
  isCodingProvider,
} from '../../src/index.js';

describe('coding providers', () => {
  it('lists the four agents and names each for the user', () => {
    expect([...CODING_PROVIDERS]).toEqual(['claude-code', 'codex', 'antigravity', 'mistral-agents']);
    for (const provider of CODING_PROVIDERS) expect(isCodingProvider(provider)).toBe(true);
    expect(isCodingProvider('openai')).toBe(false);
    expect(isCodingProvider(undefined)).toBe(false);
    expect(CODING_PROVIDERS.map(agentName)).toEqual(['Claude Code', 'Codex', 'Antigravity', 'Mistral Agents']);
    expect(agentName(undefined)).toBe('');
    expect(agentName('openai')).toBe('openai');
  });

  it('gives a goal to Claude Code, Codex and Mistral Agents, not to Antigravity', () => {
    expect(codingAgentHasGoal('claude-code')).toBe(true);
    expect(codingAgentHasGoal('codex')).toBe(true);
    expect(codingAgentHasGoal('antigravity')).toBe(false);
    expect(codingAgentHasGoal('mistral-agents')).toBe(true);
    expect(codingAgentHasGoal(undefined)).toBe(false);
  });

  it('offers no goal move on an agent without a goal, whatever state the goal is in', () => {
    expect(goalMoves(null, 'antigravity')).toEqual([]);
    for (const state of ['on', 'paused', 'aborted', 'realized'] as const) expect(goalMoves({ state }, 'antigravity')).toEqual([]);
    expect(goalDescription('antigravity')).toBe('Antigravity has no goal to set.');
  });

  it('keeps the moves of a native chat, Claude Code and Codex', () => {
    expect(goalMoves(null)).toEqual(['start']);
    expect(goalMoves({ state: 'on' })).toEqual(['edit', 'paused', 'realized', 'aborted', 'off']);
    expect(goalMoves({ state: 'on' }, 'claude-code')).toEqual(['edit', 'off']);
    expect(goalMoves({ state: 'on' }, 'codex')).toEqual(['edit', 'paused', 'realized', 'off']);
    expect(goalMoves(null, 'codex')).toEqual(['start']);
    expect(goalDescription('claude-code')).toContain('/goal');
    expect(goalDescription('codex')).toContain('thread goal');
    // Mistral Agents' goal is the server's, so it moves as a native chat's.
    for (const goal of [null, { state: 'on' }, { state: 'paused' }, { state: 'realized' }] as const) expect(goalMoves(goal, 'mistral-agents')).toEqual(goalMoves(goal));
    expect(goalDescription('mistral-agents')).toContain('goal_met');
  });

  it('reads the goal agent and the goal option from a chat\'s metadata', () => {
    expect(goalAgentOf({ externalProvider: 'codex' })).toBe('codex');
    expect(goalAgentOf({ externalProvider: 'claude-code' })).toBe('claude-code');
    expect(goalAgentOf({ externalProvider: 'antigravity' })).toBeUndefined();
    expect(goalAgentOf({ externalProvider: 'mistral-agents' })).toBe('mistral-agents');
    expect(goalAgentOf(undefined)).toBeUndefined();

    expect(chatHasGoal(undefined)).toBe(true);
    expect(chatHasGoal({})).toBe(true);
    expect(chatHasGoal({ externalProvider: 'codex' })).toBe(true);
    expect(chatHasGoal({ externalProvider: 'claude-code' })).toBe(true);
    expect(chatHasGoal({ externalProvider: 'antigravity' })).toBe(false);
    expect(chatHasGoal({ externalProvider: 'mistral-agents' })).toBe(true);
  });
});

describe('what a connection row offers per agent', () => {
  it('starts a sign-in for Claude Code, Codex and Mistral Agents, which have one the server can drive', () => {
    for (const provider of CODING_PROVIDERS) expect(agentSignsInHere(provider), provider).toBe(provider !== 'antigravity');
    expect(agentSignsInHere('mistral-agents')).toBe(true);
    expect(agentSignsInHere(undefined)).toBe(false);
  });

  it('reads plan usage for Claude Code, Codex and Antigravity (through agy’s own /usage), not for Mistral Agents', () => {
    for (const provider of CODING_PROVIDERS) expect(agentReportsUsage(provider), provider).toBe(provider !== 'mistral-agents');
    expect(agentReportsUsage('mistral-agents')).toBe(false);
    expect(agentReportsUsage(undefined)).toBe(false);
  });
});

describe('agentDefaultLabel', () => {
  it('calls the agent’s own model choice a CLI default for every agent', () => {
    expect(['claude-code', 'codex', 'antigravity', 'mistral-agents'].map(agentDefaultLabel)).toEqual(['CLI default', 'CLI default', 'CLI default', 'CLI default']);
  });
});
