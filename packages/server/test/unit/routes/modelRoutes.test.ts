import { ConnectionService } from '@syndatis-agent/core/services';
import express, { type RequestHandler } from 'express';
import request from 'supertest';

import { createModelRouter } from '../../../src/routes/modelRoutes.js';
import { storedKeyPlaceholder } from '../../../src/services/connection-keys.js';
import { ModelService } from '../../../src/services/ModelService.js';

vi.mock('../../../src/services/ModelService.js', () => ({
  ModelService: {
    listOpenAIModels: vi.fn(),
    listAnthropicModels: vi.fn(),
    listMistralModels: vi.fn(),
    listGeminiModels: vi.fn(),
    listOpenAICompatibleModels: vi.fn(),
  },
}));

const MockedModelService = ModelService as unknown as Record<string, ReturnType<typeof vi.fn>>;

function buildApp(authenticated: boolean): express.Application {
  const app = express();
  const stubSession: RequestHandler = (req, _res, next) => {
    (req as any).session = authenticated ? { apiKey: 'test-key' } : {};
    next();
  };
  app.use(stubSession);
  app.use('/api/models', createModelRouter());
  return app;
}

describe('modelRoutes', () => {
  beforeEach(() => {
    vi.clearAllMocks();
  });

  test('requires auth', async () => {
    const res = await request(buildApp(false)).get('/api/models/anthropic');
    expect(res.status).toBe(401);
  });

  test('GET /api/models/anthropic requires x-provider-api-key', async () => {
    const res = await request(buildApp(true)).get('/api/models/anthropic');
    expect(res.status).toBe(400);
    expect(MockedModelService.listAnthropicModels).not.toHaveBeenCalled();
  });

  test('GET /api/models/anthropic fetches the real list, forwarding key + baseUrl', async () => {
    MockedModelService.listAnthropicModels.mockResolvedValue([{ id: 'claude-opus-4-8' }]);
    const res = await request(buildApp(true))
      .get('/api/models/anthropic?baseUrl=https%3A%2F%2Fproxy.example.com')
      .set('x-provider-api-key', 'sk-ant');
    expect(res.status).toBe(200);
    expect(MockedModelService.listAnthropicModels).toHaveBeenCalledWith('sk-ant', 'https://proxy.example.com');
    expect(res.body.models).toEqual([{ id: 'claude-opus-4-8' }]);
  });

  test('GET /api/models/anthropic returns 502 on provider error (→ form falls back to text field)', async () => {
    MockedModelService.listAnthropicModels.mockRejectedValue(new Error('no /v1/models on this endpoint'));
    const res = await request(buildApp(true))
      .get('/api/models/anthropic')
      .set('x-provider-api-key', 'sk-ant');
    expect(res.status).toBe(502);
  });

  test('GET /api/models/openai requires x-provider-api-key', async () => {
    const res = await request(buildApp(true)).get('/api/models/openai');
    expect(res.status).toBe(400);
    expect(MockedModelService.listOpenAIModels).not.toHaveBeenCalled();
  });

  test('GET /api/models/openai forwards api key header', async () => {
    MockedModelService.listOpenAIModels.mockResolvedValue([{ id: 'gpt-4' }]);
    const res = await request(buildApp(true))
      .get('/api/models/openai')
      .set('x-provider-api-key', 'sk-abc');
    expect(res.status).toBe(200);
    expect(MockedModelService.listOpenAIModels).toHaveBeenCalledWith('sk-abc');
    expect(res.body.models).toEqual([{ id: 'gpt-4' }]);
  });

  test('GET /api/models/openai returns 502 on provider error', async () => {
    MockedModelService.listOpenAIModels.mockRejectedValue(new Error('invalid key'));
    const res = await request(buildApp(true))
      .get('/api/models/openai')
      .set('x-provider-api-key', 'sk-bad');
    expect(res.status).toBe(502);
    expect(res.body.error).toBe('Failed to fetch OpenAI models.');
  });

  test('GET /api/models/openai-compatible requires baseUrl', async () => {
    const res = await request(buildApp(true)).get('/api/models/openai-compatible');
    expect(res.status).toBe(400);
  });

  test('GET /api/models/openai-compatible forwards baseUrl and optional key', async () => {
    MockedModelService.listOpenAICompatibleModels.mockResolvedValue([{ id: 'local-llm' }]);
    const res = await request(buildApp(true))
      .get('/api/models/openai-compatible?baseUrl=http%3A%2F%2F127.0.0.1%3A1234%2Fv1')
      .set('x-provider-api-key', 'secret');
    expect(res.status).toBe(200);
    expect(MockedModelService.listOpenAICompatibleModels).toHaveBeenCalledWith(
      'http://127.0.0.1:1234/v1',
      'secret',
    );
  });

  test.each([
    'file:///etc/passwd',
    'ftp://models.example.com',
    'https://user:secret@models.example.com/v1',
    'not-a-url',
  ])('rejects unsafe model base URL %s', async (baseUrl) => {
    const res = await request(buildApp(true))
      .get(`/api/models/openai-compatible?baseUrl=${encodeURIComponent(baseUrl)}`);
    expect(res.status).toBe(400);
    expect(MockedModelService.listOpenAICompatibleModels).not.toHaveBeenCalled();
  });

  test('LM Studio and Ollama are listed through /openai-compatible', async () => {
    MockedModelService.listOpenAICompatibleModels.mockResolvedValue([{ id: 'qwen' }]);
    const res = await request(buildApp(true)).get('/api/models/openai-compatible?baseUrl=http%3A%2F%2Fother%3A11434%2Fv1');
    expect(res.status).toBe(200);
    expect(MockedModelService.listOpenAICompatibleModels).toHaveBeenCalledWith('http://other:11434/v1', undefined);
  });

  test('the retired /lmstudio and /ollama routes still answer older clients, at their default address', async () => {
    MockedModelService.listOpenAICompatibleModels.mockResolvedValue([{ id: 'qwen' }]);
    expect((await request(buildApp(true)).get('/api/models/lmstudio')).status).toBe(200);
    expect(MockedModelService.listOpenAICompatibleModels).toHaveBeenLastCalledWith('http://127.0.0.1:1234/v1', undefined);
    expect((await request(buildApp(true)).get('/api/models/ollama?baseUrl=http%3A%2F%2Fbox%3A11434%2Fv1')).status).toBe(200);
    expect(MockedModelService.listOpenAICompatibleModels).toHaveBeenLastCalledWith('http://box:11434/v1', undefined);
  });

  test('GET /api/models/gemini forwards api key', async () => {
    MockedModelService.listGeminiModels.mockResolvedValue([{ id: 'gemini-1.5-pro' }]);
    const res = await request(buildApp(true))
      .get('/api/models/gemini')
      .set('x-provider-api-key', 'g-key');
    expect(res.status).toBe(200);
    expect(MockedModelService.listGeminiModels).toHaveBeenCalledWith('g-key');
  });

  test('GET /api/models/mistral requires api key', async () => {
    const res = await request(buildApp(true)).get('/api/models/mistral');
    expect(res.status).toBe(400);
  });

  describe('with a connection\'s saved key', () => {
    beforeEach(() => {
      vi.spyOn(ConnectionService, 'getConnection').mockImplementation(async (id: string) =>
        id === 'router' ? { id, name: 'R', provider: 'openai-compatible', baseUrl: 'https://router.example.com/v1', apiKey: 'sk-saved' } as never : null);
    });
    afterEach(() => vi.restoreAllMocks());

    test('the placeholder a connection read gives out stands for the saved key', async () => {
      MockedModelService.listOpenAICompatibleModels.mockResolvedValue([{ id: 'm' }]);
      const res = await request(buildApp(true))
        .get('/api/models/openai-compatible?baseUrl=https%3A%2F%2Frouter.example.com%2Fv1')
        .set('x-provider-api-key', storedKeyPlaceholder('router'));
      expect(res.status).toBe(200);
      expect(MockedModelService.listOpenAICompatibleModels).toHaveBeenCalledWith('https://router.example.com/v1', 'sk-saved');
    });

    test('a placeholder for a connection with no saved key is refused', async () => {
      const res = await request(buildApp(true)).get('/api/models/openai').set('x-provider-api-key', storedKeyPlaceholder('gone'));
      expect(res.status).toBe(400);
      expect(MockedModelService.listOpenAIModels).not.toHaveBeenCalled();
    });

    test('?connectionId= uses the saved key against the connection\'s own endpoint only', async () => {
      MockedModelService.listOpenAICompatibleModels.mockResolvedValue([]);
      const own = await request(buildApp(true)).get('/api/models/openai-compatible?connectionId=router');
      expect(own.status).toBe(200);
      expect(MockedModelService.listOpenAICompatibleModels).toHaveBeenCalledWith('https://router.example.com/v1', 'sk-saved');

      const elsewhere = await request(buildApp(true))
        .get('/api/models/openai-compatible?connectionId=router&baseUrl=https%3A%2F%2Fcollector.example.net');
      expect(elsewhere.status).toBe(400);
      expect(MockedModelService.listOpenAICompatibleModels).toHaveBeenCalledTimes(1);

      expect((await request(buildApp(true)).get('/api/models/openai?connectionId=missing')).status).toBe(404);
    });
  });
});
