import { WorkflowService } from '@syndatis-agent/core/services';
import { Router } from 'express';

import { requireAuth } from './auth.js';

/**
 * Workflow registry CRUD. Mounted at /api/workflows.
 *
 * Backed by WorkflowService (~/.synagent/workflows/<id>.json). Mirrors
 * the personasRoutes shape so the desktop client can rely on the same
 * patterns it already knows.
 */
export function createWorkflowsRouter(): Router {
  const router = Router();
  router.use(requireAuth);

  router.get('/', async (_req, res, next) => {
    try {
      const workflows = await WorkflowService.listWorkflows();
      res.status(200).json({ workflows });
    } catch (err) {
      next(err);
    }
  });

  router.post('/', async (req, res, next) => {
    try {
      const { id, config } = req.body ?? {};
      if (!config || typeof config !== 'object') {
        res.status(400).json({ error: 'config is required and must be an object.' });
        return;
      }
      const validation = WorkflowService.validate(config);
      if (!validation.isValid) {
        res.status(400).json({ error: 'Invalid workflow configuration', issues: validation.issues });
        return;
      }
      const finalId = await WorkflowService.saveWorkflow(typeof id === 'string' ? id : '', config);
      res.status(201).json({ id: finalId, config });
    } catch (err) {
      next(err);
    }
  });

  router.post('/import', async (req, res, next) => {
    try {
      const { json } = req.body ?? {};
      if (!json || typeof json !== 'string') {
        res.status(400).json({ error: 'Request body must be { json: string }.' });
        return;
      }
      const result = await WorkflowService.importWorkflow(json);
      res.status(201).json(result);
    } catch (err) {
      next(err);
    }
  });

  router.post('/validate', async (req, res, next) => {
    try {
      const { config } = req.body ?? {};
      if (!config || typeof config !== 'object') {
        res.status(400).json({ error: 'config is required and must be an object.' });
        return;
      }
      const result = WorkflowService.validate(config);
      res.status(200).json(result);
    } catch (err) {
      next(err);
    }
  });

  router.get('/:id', async (req, res, next) => {
    try {
      const config = await WorkflowService.getWorkflow(req.params.id);
      if (!config) {
        res.status(404).json({ error: `Workflow '${req.params.id}' not found.` });
        return;
      }
      res.status(200).json({ id: req.params.id, config });
    } catch (err) {
      next(err);
    }
  });

  router.put('/:id', async (req, res, next) => {
    try {
      const { config } = req.body ?? {};
      if (!config || typeof config !== 'object') {
        res.status(400).json({ error: 'config is required and must be an object.' });
        return;
      }
      const validation = WorkflowService.validate(config);
      if (!validation.isValid) {
        res.status(400).json({ error: 'Invalid workflow configuration', issues: validation.issues });
        return;
      }
      await WorkflowService.saveWorkflow(req.params.id, config);
      res.status(200).json({ id: req.params.id, config });
    } catch (err) {
      next(err);
    }
  });

  router.delete('/:id', async (req, res, next) => {
    try {
      const ok = await WorkflowService.deleteWorkflow(req.params.id);
      if (!ok) {
        res.status(404).json({ error: `Workflow '${req.params.id}' not found.` });
        return;
      }
      res.status(204).end();
    } catch (err) {
      next(err);
    }
  });

  router.post('/:id/duplicate', async (req, res, next) => {
    try {
      const { newName } = req.body ?? {};
      const result = await WorkflowService.duplicateWorkflow(req.params.id, newName);
      if (!result) {
        res.status(404).json({ error: `Workflow '${req.params.id}' not found.` });
        return;
      }
      res.status(201).json(result);
    } catch (err) {
      next(err);
    }
  });

  router.get('/:id/export', async (req, res, next) => {
    try {
      const json = await WorkflowService.exportWorkflow(req.params.id);
      res.status(200).json({ json });
    } catch (err) {
      next(err);
    }
  });

  return router;
}
