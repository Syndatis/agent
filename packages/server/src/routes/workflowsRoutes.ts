import { WorkflowService } from '@syndatis-agent/core/services';
import { Router } from 'express';

import { badRequest } from '../server/http-error.js';

import { requireAuth } from './auth.js';
import { handle, mountRegistryRoutes, RegistryRefusal } from './registry-router.js';

type WorkflowConfig = Parameters<typeof WorkflowService.saveWorkflow>[1];

/** The `config` of a create or update body, validated; a refusal carries the issues. */
function validConfig(body: Record<string, unknown>): WorkflowConfig {
  const config = body.config;
  if (!config || typeof config !== 'object') throw badRequest('config is required and must be an object.');
  const validation = WorkflowService.validate(config as WorkflowConfig);
  if (!validation.isValid) throw new RegistryRefusal(400, 'Invalid workflow configuration', { issues: validation.issues });
  return config as WorkflowConfig;
}

/**
 * Workflow registry CRUD. Mounted at /api/workflows. Backed by
 * WorkflowService (~/.synagent/workflows/<id>.json); an entry goes out as
 * `{ id, config }`.
 */
export function createWorkflowsRouter(): Router {
  const router = Router();
  router.use(requireAuth);

  router.post('/validate', handle(async (req, res) => {
    const { config } = req.body ?? {};
    if (!config || typeof config !== 'object') throw badRequest('config is required and must be an object.');
    res.status(200).json(WorkflowService.validate(config));
  }));

  mountRegistryRoutes(router, {
    noun: 'Workflow',
    list: async () => ({ workflows: await WorkflowService.listWorkflows() }),
    create: async (body) => {
      const config = validConfig(body);
      const id = await WorkflowService.saveWorkflow(typeof body.id === 'string' ? body.id : '', config);
      return { id, config };
    },
    get: async (id) => {
      const config = await WorkflowService.getWorkflow(id);
      return config ? { id, config } : null;
    },
    update: async (id, body) => {
      const config = validConfig(body);
      await WorkflowService.saveWorkflow(id, config);
      return { id, config };
    },
    remove: (id) => WorkflowService.deleteWorkflow(id),
    duplicate: (id, newName) => WorkflowService.duplicateWorkflow(id, newName as string | undefined),
    importJson: (json) => WorkflowService.importWorkflow(json),
    exportJson: (id) => WorkflowService.exportWorkflow(id),
  });

  return router;
}
