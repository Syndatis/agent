import {
  ConnectionService,
  StateMachineGeneratorService,
} from '@syndatis-agent/core/services';
import express, { type RequestHandler } from 'express';
import request from 'supertest';


import { createStateMachinesRouter } from '../../../src/routes/stateMachinesRoutes.js';

vi.mock('@syndatis-agent/core/services', () => ({
  ConnectionService: {
    getConnection: vi.fn(),
  },
  StateMachineGeneratorService: {
    generateStateMachine: vi.fn(),
  },
}));

const MockedConn = ConnectionService as unknown as Record<string, ReturnType<typeof vi.fn>>;
const MockedGen = StateMachineGeneratorService as unknown as Record<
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
  app.use('/api/state-machines', createStateMachinesRouter());
  return app;
}

describe('stateMachinesRoutes', () => {
  beforeEach(() => vi.clearAllMocks());

  test('requires auth', async () => {
    const res = await request(buildApp(false)).post('/api/state-machines/generate');
    expect(res.status).toBe(401);
  });

  test('400 when query missing', async () => {
    const res = await request(buildApp())
      .post('/api/state-machines/generate')
      .send({ connectionId: 'c' });
    expect(res.status).toBe(400);
  });

  test('400 when connectionId missing', async () => {
    const res = await request(buildApp())
      .post('/api/state-machines/generate')
      .send({ query: 'q' });
    expect(res.status).toBe(400);
  });

  test('400 when mcpServers is not array', async () => {
    const res = await request(buildApp())
      .post('/api/state-machines/generate')
      .send({ query: 'q', connectionId: 'c', mcpServers: {} });
    expect(res.status).toBe(400);
  });

  test('404 when connection missing', async () => {
    MockedConn.getConnection.mockResolvedValue(null);
    const res = await request(buildApp())
      .post('/api/state-machines/generate')
      .send({ query: 'q', connectionId: 'c' });
    expect(res.status).toBe(404);
  });

  test('200 with generated config on success', async () => {
    MockedConn.getConnection.mockResolvedValue({ id: 'c', provider: 'openai' });
    const fakeConfig = { states: [{ name: 'S', type: 'End', description: 'd' }], initialState: 'S' };
    MockedGen.generateStateMachine.mockResolvedValue(fakeConfig);
    const res = await request(buildApp())
      .post('/api/state-machines/generate')
      .send({ query: 'make a workflow', connectionId: 'c', mcpServers: ['fetch'] });
    expect(res.status).toBe(200);
    expect(res.body.config).toEqual(fakeConfig);
    expect(MockedGen.generateStateMachine).toHaveBeenCalledWith(
      'make a workflow',
      { id: 'c', provider: 'openai' },
      ['fetch'],
    );
  });

  test('500 when generator throws', async () => {
    MockedConn.getConnection.mockResolvedValue({ id: 'c', provider: 'openai' });
    MockedGen.generateStateMachine.mockRejectedValue(new Error('upstream'));
    const res = await request(buildApp())
      .post('/api/state-machines/generate')
      .send({ query: 'q', connectionId: 'c' });
    expect(res.status).toBe(500);
  });
});
