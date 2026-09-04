import { describe, expect, test } from 'vitest';

import { PersonaExecutorFactory } from '../../src/classes/PersonaExecutorFactory.js';

describe('PersonaExecutorFactory conversion', () => {
  test('maps a resolved connection and persona capabilities into AgentConfig', async () => {
    const config = await PersonaExecutorFactory.convertPersonaToAgentConfigFromConnection(
      {
        systemPrompt: 'You are a researcher.',
        mcpServers: ['search', 'fetch'],
        toolHandler: 'custom-handler',
      },
      {
        id: 'conn-1',
        name: 'Test connection',
        provider: 'openai',
        baseUrl: 'https://models.example/v1',
        apiKey: 'test-key',
        model: 'test-model',
        contextWindow: 64_000,
        maxCompletionTokens: 4_000,
      },
    );

    expect(config).toMatchObject({
      selectedServerNames: ['search', 'fetch'],
      provider: 'openai',
      baseUrl: 'https://models.example/v1',
      apiKey: 'test-key',
      model: 'test-model',
      contextWindow: 64_000,
      maxCompletionTokens: 4_000,
      systemPrompt: 'You are a researcher.',
      toolHandler: 'custom-handler',
    });
  });

  test('expands environment placeholders without mutating process.env', async () => {
    const before = process.env.PERSONA_FACTORY_TEST_KEY;
    process.env.PERSONA_FACTORY_TEST_KEY = 'from-environment';
    try {
      const config = await PersonaExecutorFactory.convertPersonaToAgentConfigFromConnection(
        { mcpServers: [] },
        {
          id: 'conn-env',
          name: 'Environment connection',
          provider: 'openai',
          apiKey: '{{PERSONA_FACTORY_TEST_KEY}}',
        },
      );
      expect(config.apiKey).toBe('from-environment');
      expect(process.env.PERSONA_FACTORY_TEST_KEY).toBe('from-environment');
    } finally {
      if (before === undefined) delete process.env.PERSONA_FACTORY_TEST_KEY;
      else process.env.PERSONA_FACTORY_TEST_KEY = before;
    }
  });

  test('rejects a persona with neither a connection reference nor legacy config', async () => {
    await expect(
      PersonaExecutorFactory.convertPersonaToAgentConfig({ mcpServers: ['search'] }),
    ).rejects.toThrow(/No valid connectionId or legacy config/);
  });
});
