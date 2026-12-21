/** Every coding agent has a name, a form entry and a kind label on the desktop; none is mislabelled as another. */
import { CODING_PROVIDERS } from '@syndatis-agent/session-view';
import { describe, expect, it } from 'vitest';

import { AGENT_FORMS, PROVIDERS } from '../../src/components/connection-providers';
import { agentDefaultLabel, agentName, agentRuns } from '../../src/lib/agent-labels';
import { KIND_LABELS } from '../../src/lib/dashboard-format';

describe('coding agent labels', () => {
  it('lists each agent once in the connection form, with its own form notes', () => {
    for (const provider of CODING_PROVIDERS) {
      expect(PROVIDERS.filter((p) => p.value === provider), provider).toHaveLength(1);
      expect(AGENT_FORMS[provider].intro, provider).toBeTruthy();
      expect(AGENT_FORMS[provider].readOnly, provider).toBeTruthy();
    }
    expect(Object.keys(AGENT_FORMS).sort()).toEqual([...CODING_PROVIDERS].sort());
  });

  it('asks for no API key on any agent, and carries the vendor\'s terms on the two newer agents only', () => {
    expect(PROVIDERS.filter((p) => (CODING_PROVIDERS as readonly string[]).includes(p.value) && p.apiKey)).toEqual([]);
    expect(CODING_PROVIDERS.filter((p) => AGENT_FORMS[p].terms)).toEqual(['antigravity', 'mistral-agents']);
    for (const provider of ['antigravity', 'mistral-agents'] as const) {
      expect(`${AGENT_FORMS[provider].intro} ${AGENT_FORMS[provider].terms}`).not.toMatch(/subscription allowance|your plan/i);
    }
    expect(AGENT_FORMS['mistral-agents'].intro).toMatch(/vibe-acp.*browser/i);
  });

  it('words kinds, defaults and what each runs by the agent, never as Claude Code', () => {
    for (const provider of CODING_PROVIDERS) {
      expect(KIND_LABELS[provider]).toBe(agentName(provider));
      expect(agentRuns(provider)).toMatch(/^the .+ (CLI|SDK)$/);
    }
    expect(KIND_LABELS.antigravity).toBe('Antigravity');
    expect(KIND_LABELS['mistral-agents']).toBe('Mistral Agents');
    expect(KIND_LABELS.chat).toBe('Chat');
    expect(agentRuns('mistral-agents')).toBe('the Mistral Vibe ACP CLI');
    expect(agentRuns('openai')).toBe('a coding agent');
    expect(agentDefaultLabel('mistral-agents')).toBe('CLI default');
    expect(agentDefaultLabel('antigravity')).toBe('CLI default');
  });
});
