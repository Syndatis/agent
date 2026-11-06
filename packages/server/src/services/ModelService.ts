import { normalizeAnthropicBaseUrl } from '@syndatis-agent/core/classes/AnthropicLLMExecutor';
import OpenAI from 'openai';

/**
 * Model discovery per provider. Used by GET /api/models/:provider routes.
 *
 * LMStudio and Ollama both expose OpenAI-compatible /v1/models endpoints,
 * so we reuse the OpenAI client against their baseURLs rather than pulling
 * in @lmstudio/sdk / ollama as hard dependencies.
 */
export class ModelService {
  private static readonly LMSTUDIO_DEFAULT_BASE_URL = 'http://127.0.0.1:1234/v1';
  private static readonly OLLAMA_DEFAULT_BASE_URL = 'http://127.0.0.1:11434/v1';

  static async listOpenAICompatibleModels(
    baseURL: string,
    apiKey: string = 'dummy-key',
  ): Promise<Array<{ id: string }>> {
    const openai = new OpenAI({ baseURL, apiKey, timeout: 5000 });
    const modelsList = await openai.models.list();
    return modelsList.data.map((m) => ({ id: m.id }));
  }

  static async listLMStudioModels(baseURL?: string): Promise<Array<{ id: string }>> {
    return this.listOpenAICompatibleModels(baseURL ?? this.LMSTUDIO_DEFAULT_BASE_URL, 'lm-studio');
  }

  static async listOllamaModels(baseURL?: string): Promise<Array<{ id: string }>> {
    return this.listOpenAICompatibleModels(baseURL ?? this.OLLAMA_DEFAULT_BASE_URL, 'ollama');
  }

  static async listOpenAIModels(apiKey: string): Promise<Array<{ id: string }>> {
    const openai = new OpenAI({ apiKey, timeout: 5000 });
    const modelsList = await openai.models.list();
    return modelsList.data.map((m) => ({ id: m.id }));
  }

  /** `reasoning` says whether the model takes an effort (mistral-large-2512 does not). */
  static async listMistralModels(apiKey: string): Promise<Array<{ id: string; reasoning?: boolean }>> {
    const { Mistral } = await import('@mistralai/mistralai');
    const mistral = new Mistral({ apiKey });
    const result = await mistral.models.list();
    const data = (result?.data ?? []) as Array<{ id: string; capabilities?: { reasoning?: boolean } }>;
    return data.map((model) => ({
      id: model.id,
      ...(typeof model.capabilities?.reasoning === 'boolean' ? { reasoning: model.capabilities.reasoning } : {}),
    }));
  }

  static async listGeminiModels(apiKey: string): Promise<Array<{ id: string }>> {
    const response = await fetch(
      `https://generativelanguage.googleapis.com/v1beta/models?key=${encodeURIComponent(apiKey)}`,
      { method: 'GET', headers: { 'Content-Type': 'application/json' } },
    );
    if (!response.ok) {
      throw new Error(`Gemini API request failed: ${response.status} ${response.statusText}`);
    }
    const data = (await response.json()) as { models?: Array<{ name: string }> };
    if (!Array.isArray(data.models)) {
      throw new Error('Invalid response format from Gemini API');
    }
    return data.models.map((model) => ({ id: model.name.replace(/^models\//, '') }));
  }

  /**
   * Fetch the ACTUAL model list from the Anthropic endpoint (the SDK's
   * GET /v1/models), respecting a custom `baseURL` so a proxy / gateway /
   * self-hosted Anthropic-compatible server reports its own models. We
   * deliberately do NOT keep a hardcoded fallback list: a stale built-in
   * list is exactly the bug this replaces. If the endpoint can't list
   * models (no key, custom endpoint without /v1/models, network error)
   * the call throws and the caller route fails — the connection form then
   * shows a free-text model field instead of a dropdown of wrong models.
   */
  static async listAnthropicModels(apiKey: string, baseURL?: string): Promise<Array<{ id: string }>> {
    const Anthropic = (await import('@anthropic-ai/sdk')).default;
    // Normalise IDENTICALLY to the executor (normalizeAnthropicBaseUrl) so
    // model-listing and inference resolve to the same `/v1/...` endpoint —
    // a base entered with or without `/v1` must work for both.
    const normalized = normalizeAnthropicBaseUrl(baseURL);
    const client = new Anthropic({
      apiKey,
      timeout: 5000,
      ...(normalized ? { baseURL: normalized } : {}),
    });
    const page = await client.models.list({ limit: 1000 });
    return (page.data ?? []).map((m) => ({ id: m.id }));
  }
}
