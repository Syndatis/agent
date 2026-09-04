import { PersonaService } from '@syndatis-agent/core/services';
import express, { type RequestHandler } from 'express';
import request from 'supertest';


import { createPersonasRouter } from '../../../src/routes/personasRoutes.js';

vi.mock('@syndatis-agent/core/services', () => ({
  PersonaService: {
    listPersonas: vi.fn(),
    getPersona: vi.fn(),
    getPersonaSystemPrompt: vi.fn(),
    createPersonaWithPromptFile: vi.fn(),
    updatePersonaWithPromptFile: vi.fn(),
    deletePersona: vi.fn(),
    duplicatePersona: vi.fn(),
    exportPersona: vi.fn(),
    importPersona: vi.fn(),
    getPersonasUsingConnection: vi.fn(),
  },
}));

const Mocked = PersonaService as unknown as Record<string, ReturnType<typeof vi.fn>>;

function buildApp(authenticated = true): express.Application {
  const app = express();
  app.use(express.json());
  const stubSession: RequestHandler = (req, _res, next) => {
    (req as any).session = authenticated ? { apiKey: 'k' } : {};
    next();
  };
  app.use(stubSession);
  app.use('/api/personas', createPersonasRouter());
  return app;
}

describe('personasRoutes', () => {
  beforeEach(() => vi.clearAllMocks());

  test('unauthenticated requests get 401', async () => {
    const res = await request(buildApp(false)).get('/api/personas');
    expect(res.status).toBe(401);
  });

  describe('GET /', () => {
    test('lists all personas by default', async () => {
      Mocked.listPersonas.mockResolvedValue([{ id: 'p' }]);
      const res = await request(buildApp()).get('/api/personas');
      expect(res.status).toBe(200);
      expect(res.body.personas).toEqual([{ id: 'p' }]);
    });
    test('filters by connection via ?usingConnection=', async () => {
      Mocked.getPersonasUsingConnection.mockResolvedValue(['p1', 'p2']);
      const res = await request(buildApp()).get('/api/personas?usingConnection=conn-1');
      expect(res.status).toBe(200);
      expect(res.body).toEqual({ personaIds: ['p1', 'p2'] });
      expect(Mocked.getPersonasUsingConnection).toHaveBeenCalledWith('conn-1');
      expect(Mocked.listPersonas).not.toHaveBeenCalled();
    });
  });

  describe('GET /:id', () => {
    test('404 when missing', async () => {
      Mocked.getPersona.mockResolvedValue(null);
      const res = await request(buildApp()).get('/api/personas/x');
      expect(res.status).toBe(404);
    });
    test('returns persona', async () => {
      Mocked.getPersona.mockResolvedValue({ id: 'x' });
      const res = await request(buildApp()).get('/api/personas/x');
      expect(res.status).toBe(200);
      expect(res.body.persona).toEqual({ id: 'x' });
    });
  });

  describe('GET /:id/prompt', () => {
    test('returns prompt when available', async () => {
      Mocked.getPersonaSystemPrompt.mockResolvedValue('hello');
      const res = await request(buildApp()).get('/api/personas/x/prompt');
      expect(res.status).toBe(200);
      expect(res.body.prompt).toBe('hello');
    });
    test('404 when null', async () => {
      Mocked.getPersonaSystemPrompt.mockResolvedValue(null);
      const res = await request(buildApp()).get('/api/personas/x/prompt');
      expect(res.status).toBe(404);
    });
  });

  describe('POST /', () => {
    test('uses createPersonaWithPromptFile', async () => {
      Mocked.createPersonaWithPromptFile.mockResolvedValue({ id: 'new' });
      const res = await request(buildApp())
        .post('/api/personas')
        .send({ id: 'new', name: 'N', provider: 'openai', model: 'x' });
      expect(res.status).toBe(201);
      expect(Mocked.createPersonaWithPromptFile).toHaveBeenCalledOnce();
      expect(res.body.persona.id).toBe('new');
    });
  });

  describe('PUT /:id', () => {
    test('uses updatePersonaWithPromptFile', async () => {
      Mocked.updatePersonaWithPromptFile.mockResolvedValue({ id: 'x' });
      const res = await request(buildApp()).put('/api/personas/x').send({ name: 'newname' });
      expect(res.status).toBe(200);
      expect(Mocked.updatePersonaWithPromptFile).toHaveBeenCalledWith('x', { name: 'newname' });
    });
    test('404 when missing', async () => {
      Mocked.updatePersonaWithPromptFile.mockResolvedValue(null);
      const res = await request(buildApp()).put('/api/personas/x').send({ name: 'y' });
      expect(res.status).toBe(404);
    });
  });

  describe('DELETE /:id', () => {
    test('204 on success', async () => {
      Mocked.deletePersona.mockResolvedValue(true);
      const res = await request(buildApp()).delete('/api/personas/x');
      expect(res.status).toBe(204);
    });
    test('404 when missing', async () => {
      Mocked.deletePersona.mockResolvedValue(false);
      const res = await request(buildApp()).delete('/api/personas/x');
      expect(res.status).toBe(404);
    });
  });

  describe('POST /:id/duplicate', () => {
    test('201 with duplicate', async () => {
      Mocked.duplicatePersona.mockResolvedValue({ id: 'x-copy' });
      const res = await request(buildApp())
        .post('/api/personas/x/duplicate')
        .send({ newName: 'Copy' });
      expect(res.status).toBe(201);
      expect(Mocked.duplicatePersona).toHaveBeenCalledWith('x', 'Copy');
    });
  });

  describe('GET /:id/export', () => {
    test('returns JSON string', async () => {
      Mocked.exportPersona.mockResolvedValue('{"id":"x"}');
      const res = await request(buildApp()).get('/api/personas/x/export');
      expect(res.status).toBe(200);
      expect(res.body.json).toBe('{"id":"x"}');
    });
  });

  describe('POST /import', () => {
    test('imports from JSON body', async () => {
      Mocked.importPersona.mockResolvedValue({ id: 'imp' });
      const res = await request(buildApp())
        .post('/api/personas/import')
        .send({ json: '{"id":"imp","name":"I"}' });
      expect(res.status).toBe(201);
      expect(Mocked.importPersona).toHaveBeenCalledWith('{"id":"imp","name":"I"}');
    });
    test('rejects missing json field', async () => {
      const res = await request(buildApp()).post('/api/personas/import').send({});
      expect(res.status).toBe(400);
    });
  });
});
