import { describe, expect, it, vi } from 'vitest';

import AnthropicLLMExecutor from '../../src/classes/AnthropicLLMExecutor.js';
import GeminiLLMExecutor from '../../src/classes/GeminiLLMExecutor.js';
import OpenAILLMExecutor from '../../src/classes/OpenAILLMExecutor.js';
import { PersonaExecutorFactory } from '../../src/classes/PersonaExecutorFactory.js';
import { AgentConnectionError, ConnectionService } from '../../src/services/ConnectionService.js';
import type { AgentConfig } from '../../src/types/agent.js';

/**
 * PersonaExecutorFactory.createExecutor is the path the workflow runner
 * actually uses to build the executor. Its provider switch used to lack an
 * `anthropic` (and `gemini`) case, so those connections silently fell through
 * to `default` and were built as an OpenAILLMExecutor — which sends
 * OpenAI-shaped requests to `<baseUrl>/chat/completions` instead of
 * Anthropic's `<baseUrl>/v1/messages`, 404'ing against a custom Anthropic
 * endpoint. These pin that each provider gets the correct executor class.
 */
function agentConfig(over: Partial<AgentConfig>): AgentConfig {
  return {
    selectedServerNames: [],
    provider: 'openai',
    apiKey: 'test-key',
    model: 'm',
    systemPrompt: '',
    ...over,
  } as AgentConfig;
}

// No MCP servers selected → the mcpWrapper is never dereferenced.
const noMcp = undefined as never;

describe('PersonaExecutorFactory — provider → executor class', () => {
  it('builds a real Anthropic executor for an anthropic connection, with the custom endpoint', async () => {
    const exec = await PersonaExecutorFactory.createExecutor(
      agentConfig({ provider: 'anthropic', baseUrl: 'https://opencode.ai/zen/go' }),
      noMcp,
    );
    expect(exec).toBeInstanceOf(AnthropicLLMExecutor);
    expect(exec).not.toBeInstanceOf(OpenAILLMExecutor);
    // The SDK must target the custom endpoint's /v1/messages, not OpenAI's.
    const client = (exec as unknown as { anthropicClient: { buildURL: (p: string) => URL } }).anthropicClient;
    expect(client.buildURL('/v1/messages').toString()).toBe('https://opencode.ai/zen/go/v1/messages');
  });

  it('builds a Gemini executor for a gemini connection (not OpenAI)', async () => {
    const exec = await PersonaExecutorFactory.createExecutor(
      agentConfig({ provider: 'gemini' }),
      noMcp,
    );
    expect(exec).toBeInstanceOf(GeminiLLMExecutor);
    expect(exec).not.toBeInstanceOf(OpenAILLMExecutor);
  });

  it('keeps OpenAI-compatible providers on the OpenAI executor', async () => {
    for (const provider of ['openai', 'openai-compatible', 'openrouter', 'chutes']) {
      const exec = await PersonaExecutorFactory.createExecutor(
        agentConfig({ provider, baseUrl: 'https://example.com/v1' }),
        noMcp,
      );
      expect(exec, provider).toBeInstanceOf(OpenAILLMExecutor);
    }
  });

  // The workflow runner builds its executor through this factory, so the
  // connection's output/context limits must be applied here — not just on
  // the chat path (ConnectionService). Before, only `model` was set, so a
  // connection's maxCompletionTokens was silently ignored on workflows.
  it('applies the connection maxCompletionTokens and contextWindow', async () => {
    const exec = await PersonaExecutorFactory.createExecutor(
      agentConfig({ provider: 'anthropic', maxCompletionTokens: 32000, contextWindow: 200000 }),
      noMcp,
    );
    expect(exec.getParams()?.max_completion_tokens).toBe(32000);
    expect(exec.getMaxContextSize()).toBe(200000);
  });

  it('leaves max_completion_tokens unset when the connection omits it (provider default governs)', async () => {
    const exec = await PersonaExecutorFactory.createExecutor(
      agentConfig({ provider: 'anthropic' }),
      noMcp,
    );
    expect(exec.getParams()?.max_completion_tokens).toBeUndefined();
  });
});

describe('PersonaExecutorFactory — a CLI connection', () => {
  it.each(['claude-code', 'codex'])('refuses %s before any client is built, rather than an OpenAI executor for api.openai.com', async (provider) => {
    await expect(PersonaExecutorFactory.createExecutor(agentConfig({ provider, apiKey: undefined, model: 'opus' }), noMcp))
      .rejects.toBeInstanceOf(AgentConnectionError);
    await expect(PersonaExecutorFactory.createExecutor(agentConfig({ provider, apiKey: undefined }), noMcp))
      .rejects.toMatchObject({ status: 409 });
  });

  it('refuses a persona (the shape a workflow run wraps its connection in) whose connection is a CLI one, by name', async () => {
    const get = vi.spyOn(ConnectionService, 'getConnection').mockResolvedValue({ id: 'cli', name: 'My Claude', provider: 'claude-code', model: 'opus' });
    await expect(PersonaExecutorFactory.createExecutor({ connectionId: 'cli', systemPrompt: 'x', mcpServers: [] } as never, noMcp))
      .rejects.toThrow(/“My Claude” runs the Claude Code CLI/);
    get.mockRestore();
  });
});
