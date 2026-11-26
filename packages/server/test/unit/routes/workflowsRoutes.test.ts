import { WorkflowService } from '@syndatis-agent/core/services';
import express, { type RequestHandler } from 'express';
import request from 'supertest';

import { createWorkflowsRouter } from '../../../src/routes/workflowsRoutes.js';
import { errorHandler } from '../../../src/server/errorHandler.js';

vi.mock('@syndatis-agent/core/services', () => ({
  WorkflowService: {
    listWorkflows: vi.fn(),
    getWorkflow: vi.fn(),
    saveWorkflow: vi.fn(),
    deleteWorkflow: vi.fn(),
    duplicateWorkflow: vi.fn(),
    exportWorkflow: vi.fn(),
    importWorkflow: vi.fn(),
    validate: vi.fn(),
  },
}));

const Mocked = WorkflowService as unknown as Record<string, ReturnType<typeof vi.fn>>;
/** A refusal as core throws one: its status on the error. */
const refusal = (status: number, message: string) => Object.assign(new Error(message), { status });

function buildApp(): express.Application {
  const app = express();
  app.use(express.json());
  app.use(((req, _res, next) => { (req as any).session = { apiKey: 'k' }; next(); }) as RequestHandler);
  app.use('/api/workflows', createWorkflowsRouter());
  app.use(errorHandler);
  return app;
}

describe('workflowsRoutes', () => {
  beforeEach(() => {
    vi.clearAllMocks();
    vi.spyOn(console, 'error').mockImplementation(() => {});
  });

  test('an invalid definition is refused with its issues', async () => {
    Mocked.validate.mockReturnValue({ isValid: false, issues: ['Workflow must have a "states" array'] });
    const res = await request(buildApp()).post('/api/workflows').send({ config: { name: 'x' } });
    expect(res.status).toBe(400);
    expect(res.body).toEqual({ error: 'Invalid workflow configuration', issues: ['Workflow must have a "states" array'] });
    expect(Mocked.saveWorkflow).not.toHaveBeenCalled();
  });

  test('a definition the stricter save check refuses is a 400, not a 500', async () => {
    Mocked.validate.mockReturnValue({ isValid: true, issues: [] });
    Mocked.saveWorkflow.mockRejectedValue(refusal(400, 'Configuration does not match StateGraphConfig schema'));
    const res = await request(buildApp()).put('/api/workflows/w1').send({ config: { name: 'x' } });
    expect(res.status).toBe(400);
    expect(res.body.error).toMatch(/StateGraphConfig/);
  });

  test('reads, saves and removes by id', async () => {
    Mocked.getWorkflow.mockResolvedValue({ name: 'W' });
    expect((await request(buildApp()).get('/api/workflows/w1')).body).toEqual({ id: 'w1', config: { name: 'W' } });
    Mocked.getWorkflow.mockResolvedValue(null);
    expect((await request(buildApp()).get('/api/workflows/w2')).status).toBe(404);

    Mocked.validate.mockReturnValue({ isValid: true, issues: [] });
    Mocked.saveWorkflow.mockResolvedValue('generated-id');
    const created = await request(buildApp()).post('/api/workflows').send({ config: { name: 'W' } });
    expect(created.status).toBe(201);
    expect(created.body).toEqual({ id: 'generated-id', config: { name: 'W' } });

    Mocked.deleteWorkflow.mockResolvedValue(false);
    expect((await request(buildApp()).delete('/api/workflows/w2')).status).toBe(404);
    Mocked.exportWorkflow.mockRejectedValue(refusal(404, "Workflow 'w2' not found"));
    expect((await request(buildApp()).get('/api/workflows/w2/export')).status).toBe(404);
  });

  test('a server fault stays a private 500', async () => {
    Mocked.listWorkflows.mockRejectedValue(new Error('EACCES: permission denied, scandir /home/user/.synagent/workflows'));
    const res = await request(buildApp()).get('/api/workflows');
    expect(res.status).toBe(500);
    expect(res.body).toEqual({ error: 'An internal server error occurred.' });
  });
});
