import express, { type RequestHandler } from 'express';
import request from 'supertest';

import type { AgentHandler } from '../../../src/core/AgentHandler.js';
import type { AgentHandlerLoader } from '../../../src/core/AgentHandlerLoader.js';
import { DelegatingAgentHandler } from '../../../src/handlers/DelegatingAgentHandler.js';
import { StructurizingAgentHandler } from '../../../src/handlers/StructurizingAgentHandler.js';
import { createAgentsRouter } from '../../../src/routes/agentsRoutes.js';
import { errorHandler } from '../../../src/server/errorHandler.js';

/** An app whose cookie session made `active` its agent, with `handlers` configured. */
function buildApp(handlers: Record<string, AgentHandler>, active?: { agentId: string; instanceId: string }): express.Application {
  const loader = {
    getHandler: (id: string) => handlers[id],
    listAvailableAgents: () => Object.keys(handlers).map((agentId) => ({ agentId, name: agentId, description: '' })),
  } as unknown as AgentHandlerLoader;
  const app = express();
  app.use(express.json());
  app.use(((req, _res, next) => {
    (req as any).session = { apiKey: 'k', ...(active ? { activeAgent: active } : {}) };
    req.agentHandlerLoader = loader;
    next();
  }) as RequestHandler);
  app.use('/api/agents', createAgentsRouter(undefined));
  app.use(errorHandler);
  return app;
}

/** A handler holding one agent instance whose `execute` answers `content`. */
function withInstance<T extends AgentHandler>(handler: T, instanceId: string, content: string) {
  const execute = vi.fn(async () => ({ content }));
  (handler as unknown as { agentInstances: Map<string, unknown> }).agentInstances.set(instanceId, { execute });
  return execute;
}

describe('agentsRoutes', () => {
  beforeEach(() => {
    vi.spyOn(console, 'error').mockImplementation(() => {});
  });

  test('execute runs the session\'s active agent, found by the session rather than a route parameter', async () => {
    const structurizer = new StructurizingAgentHandler();
    const execute = withInstance(structurizer, 'inst-1', JSON.stringify({ title: 'T' }));
    const app = buildApp({ structurizer }, { agentId: 'structurizer', instanceId: 'inst-1' });
    const res = await request(app).post('/api/agents/execute').send({ url: 'https://example.com/page' });
    expect(res.status).toBe(200);
    expect(res.body).toEqual({ title: 'T' });
    expect(execute).toHaveBeenCalledWith({ url: 'https://example.com/page' });

    const delegating = new DelegatingAgentHandler();
    withInstance(delegating, 'inst-2', 'Done.');
    const answer = await request(buildApp({ delegating }, { agentId: 'delegating', instanceId: 'inst-2' }))
      .post('/api/agents/execute').send({ parameters: { instruction: 'Do it.' } });
    expect(answer.status).toBe(200);
    expect(answer.body).toMatchObject({ resultText: 'Done.' });
  });

  test('execute without an active agent is 403, with an unknown handler 404, with a lost instance 404', async () => {
    const structurizer = new StructurizingAgentHandler();
    expect((await request(buildApp({ structurizer })).post('/api/agents/execute').send({})).status).toBe(403);
    expect((await request(buildApp({}, { agentId: 'gone', instanceId: 'x' })).post('/api/agents/execute').send({})).status).toBe(404);
    const lost = await request(buildApp({ structurizer }, { agentId: 'structurizer', instanceId: 'x' }))
      .post('/api/agents/execute').send({ url: 'https://example.com' });
    expect(lost.status).toBe(404);
  });

  test('lists the handlers and refuses a creation without a known agentId', async () => {
    const app = buildApp({ structurizer: new StructurizingAgentHandler() });
    expect((await request(app).get('/api/agents')).body).toEqual([{ agentId: 'structurizer', name: 'structurizer', description: '' }]);
    expect((await request(app).post('/api/agents').send({})).status).toBe(400);
    expect((await request(app).post('/api/agents').send({ agentId: 'nope' })).body.error).toBe('Invalid agentId: nope.');
  });
});
