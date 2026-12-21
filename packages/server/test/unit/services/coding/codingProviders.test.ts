import { isAgentProvider, agentProviderLabel, describeAgentProvider } from '@syndatis-agent/core/types/connection';
import { agentName, CODING_PROVIDERS, isCodingProvider } from '@syndatis-agent/session-view';
import { describe, expect, it } from 'vitest';

import { DEFAULT_CODING_MODELS } from '../../../../src/services/coding/defaults.js';
import { nativeRepoSkillKinds } from '../../../../src/services/coding/repo-skills.js';
import { createCodingRunner, type CodingRun } from '../../../../src/services/coding/runner.js';

describe('coding providers', () => {
  it('lists the same agents in core and in session-view', () => {
    // The two packages cannot import each other, so each keeps its own list.
    for (const provider of CODING_PROVIDERS) {
      expect(isAgentProvider(provider), provider).toBe(true);
      expect(isCodingProvider(provider), provider).toBe(true);
      expect(agentProviderLabel(provider), provider).toBe(agentName(provider));
    }
    for (const other of ['openai', 'mistral', 'gemini', 'anthropic', 'openai-compatible', 'opencode', undefined]) {
      expect(isAgentProvider(other), String(other)).toBe(false);
      expect(isCodingProvider(other), String(other)).toBe(false);
    }
  });

  it('names what each agent runs, never another agent', () => {
    expect(describeAgentProvider('antigravity')).toBe('the Antigravity CLI');
    expect(describeAgentProvider('mistral-agents')).toBe('the Mistral Vibe ACP CLI');
    expect(agentName('antigravity')).toBe('Antigravity');
    expect(agentName('mistral-agents')).toBe('Mistral Agents');
  });

  it('has a default model entry for every agent', () => {
    for (const provider of CODING_PROVIDERS) expect(DEFAULT_CODING_MODELS, provider).toHaveProperty(provider);
  });

  it('lists no repository skills of its own for the new agents', () => {
    expect(nativeRepoSkillKinds('antigravity', 'workspace-write')).toEqual([]);
    expect(nativeRepoSkillKinds('mistral-agents', 'workspace-write')).toEqual([]);
  });

  it('never runs an unknown provider as Claude Code', async () => {
    const run = { provider: 'nobody', prompt: 'x', projectDirectory: process.cwd(), access: 'read-only' } as unknown as CodingRun;
    await expect(createCodingRunner()(run, () => {}, async () => true, new AbortController().signal)).rejects.toThrow(/No runner for the nobody provider/);
  });
});
