import { describe, expect, test, vi } from 'vitest';

import { MCPClientWrapper } from '../../src/classes/MCPClientWrapper.js';
import OpenAIResponsesLLMExecutor from '../../src/classes/OpenAIResponsesLLMExecutor.js';
import { PersonaExecutorFactory } from '../../src/classes/PersonaExecutorFactory.js';
import { ConnectionService } from '../../src/services/ConnectionService.js';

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
      PersonaExecutorFactory.createExecutor({ mcpServers: ['search'] }, new MCPClientWrapper([])),
    ).rejects.toThrow(/Must have either connectionId or legacy config/);
  });

  test('builds a persona\'s executor the way a chat\'s is built, and refuses a deactivated connection', async () => {
    const connection = { id: 'conn-r', name: 'Responses', provider: 'openai' as const, apiKey: 'k', model: 'm', wireApi: 'responses' as const };
    const get = vi.spyOn(ConnectionService, 'getConnection').mockResolvedValue(connection);
    try {
      const executor = await PersonaExecutorFactory.createExecutor({ connectionId: 'conn-r', systemPrompt: 'Persona.', mcpServers: [] }, new MCPClientWrapper([]));
      expect(executor).toBeInstanceOf(OpenAIResponsesLLMExecutor);
      expect(executor.getSystemPrompt()).toContain('Persona.');
      get.mockResolvedValue({ ...connection, active: false });
      await expect(PersonaExecutorFactory.createExecutor({ connectionId: 'conn-r', mcpServers: [] }, new MCPClientWrapper([])))
        .rejects.toThrow();
    } finally {
      get.mockRestore();
    }
  });

  test('reads a prompt file from the prompts directory only', async () => {
    const config = await PersonaExecutorFactory.convertPersonaToAgentConfigFromConnection(
      { promptFile: '../../../etc/hostname', systemPrompt: 'inline' },
      { id: 'c', name: 'c', provider: 'openai' },
    );
    expect(config.systemPrompt).toBe('inline');
  });
});
