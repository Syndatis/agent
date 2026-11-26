import {
  ConnectionService,
  SystemPromptGeneratorService,
} from '@syndatis-agent/core/services';
import express, { type RequestHandler } from 'express';
import request from 'supertest';


import { createPromptsRouter } from '../../../src/routes/promptsRoutes.js';
import { errorHandler } from '../../../src/server/errorHandler.js';

vi.mock('@syndatis-agent/core/services', () => ({
  ConnectionService: {
    getConnection: vi.fn(),
  },
  SystemPromptGeneratorService: {
    generateSystemPrompt: vi.fn(),
    validateGeneratedPrompt: vi.fn(),
    optimizePromptForGeneration: vi.fn(),
    suggestPromptImprovements: vi.fn(),
  },
}));

const MockedConn = ConnectionService as unknown as Record<string, ReturnType<typeof vi.fn>>;
const MockedGen = SystemPromptGeneratorService as unknown as Record<
  string,
  ReturnType<typeof vi.fn>
>;

function buildApp(authenticated = true): express.Application {
  const app = express();
  app.use(express.json());
  const stubSession: RequestHandler = (req, _res, next) => {
    (req as any).session = authenticated ? { apiKey: 'k' } : {};
    next();
  };
  app.use(stubSession);
  app.use('/api/prompts', createPromptsRouter());
  app.use(errorHandler);
  return app;
}

describe('promptsRoutes', () => {
  beforeEach(() => vi.clearAllMocks());

  test('requires auth', async () => {
    const res = await request(buildApp(false)).post('/api/prompts/generate');
    expect(res.status).toBe(401);
  });

  describe('POST /generate', () => {
    test('400 when query missing', async () => {
      const res = await request(buildApp())
        .post('/api/prompts/generate')
        .send({ connectionId: 'c' });
      expect(res.status).toBe(400);
    });

    test('400 when connectionId missing', async () => {
      const res = await request(buildApp())
        .post('/api/prompts/generate')
        .send({ query: 'q' });
      expect(res.status).toBe(400);
    });

    test('400 when mcpServers is not an array', async () => {
      const res = await request(buildApp())
        .post('/api/prompts/generate')
        .send({ query: 'q', connectionId: 'c', mcpServers: 'bad' });
      expect(res.status).toBe(400);
    });

    test('400 when an mcpServers item is not a string, with the reason', async () => {
      const res = await request(buildApp())
        .post('/api/prompts/generate')
        .send({ query: 'q', connectionId: 'c', mcpServers: ['fetch', 3] });
      expect(res.status).toBe(400);
      expect(res.body).toEqual({ error: 'mcpServers must be an array of strings if provided.' });
      expect(MockedConn.getConnection).not.toHaveBeenCalled();
    });

    test('404 when connection does not exist', async () => {
      MockedConn.getConnection.mockResolvedValue(null);
      const res = await request(buildApp())
        .post('/api/prompts/generate')
        .send({ query: 'q', connectionId: 'c' });
      expect(res.status).toBe(404);
    });

    test('200 with generated prompt on success', async () => {
      MockedConn.getConnection.mockResolvedValue({ id: 'c', provider: 'openai' });
      MockedGen.generateSystemPrompt.mockResolvedValue('You are a helpful assistant.');
      const res = await request(buildApp())
        .post('/api/prompts/generate')
        .send({ query: 'helpful', connectionId: 'c', mcpServers: ['fetch'] });
      expect(res.status).toBe(200);
      expect(res.body.prompt).toBe('You are a helpful assistant.');
      expect(MockedGen.generateSystemPrompt).toHaveBeenCalledWith(
        'helpful',
        { id: 'c', provider: 'openai' },
        ['fetch'],
      );
    });

    test('500 when generator throws', async () => {
      MockedConn.getConnection.mockResolvedValue({ id: 'c', provider: 'openai' });
      MockedGen.generateSystemPrompt.mockRejectedValue(new Error('LLM down'));
      const res = await request(buildApp())
        .post('/api/prompts/generate')
        .send({ query: 'q', connectionId: 'c' });
      expect(res.status).toBe(500);
    });
  });

  describe('POST /validate', () => {
    test('returns validation result', async () => {
      MockedGen.validateGeneratedPrompt.mockReturnValue({ isValid: true, issues: [] });
      const res = await request(buildApp())
        .post('/api/prompts/validate')
        .send({ prompt: 'You are a helpful assistant.' });
      expect(res.status).toBe(200);
      expect(res.body).toEqual({ isValid: true, issues: [] });
    });
    test('400 when prompt missing', async () => {
      const res = await request(buildApp()).post('/api/prompts/validate').send({});
      expect(res.status).toBe(400);
    });
  });

  describe('POST /optimize', () => {
    test('returns optimized prompt', async () => {
      MockedGen.optimizePromptForGeneration.mockReturnValue('Optimized.');
      const res = await request(buildApp())
        .post('/api/prompts/optimize')
        .send({ prompt: 'raw' });
      expect(res.status).toBe(200);
      expect(res.body.prompt).toBe('Optimized.');
    });
  });

  describe('POST /suggest-improvements', () => {
    test('returns suggestions array', async () => {
      MockedGen.suggestPromptImprovements.mockResolvedValue(['add role', 'add examples']);
      const res = await request(buildApp())
        .post('/api/prompts/suggest-improvements')
        .send({ prompt: 'short' });
      expect(res.status).toBe(200);
      expect(res.body).toEqual({ suggestions: ['add role', 'add examples'] });
    });
  });
});
