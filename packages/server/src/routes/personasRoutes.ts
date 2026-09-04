import { PersonaService } from '@syndatis-agent/core/services';
import { Router } from 'express';

import { requireAuth } from './auth.js';

/**
 * Persona CRUD. Mounted at /api/personas.
 *
 * Parity with electron-app ipcHandlers.ts `personas:*` handlers,
 * including the prompt-file management flow
 * (createPersonaWithPromptFile / updatePersonaWithPromptFile).
 *
 * Filtering by referenced connection is exposed as
 * GET /api/personas?usingConnection=<id> rather than a separate path,
 * matching the rest of the REST style.
 */
export function createPersonasRouter(): Router {
  const router = Router();
  router.use(requireAuth);

  router.post('/import', async (req, res, next) => {
    try {
      const { json } = req.body ?? {};
      if (!json || typeof json !== 'string') {
        res.status(400).json({ error: 'Request body must be { json: string }.' });
        return;
      }
      const persona = await PersonaService.importPersona(json);
      res.status(201).json({ persona });
    } catch (err) {
      next(err);
    }
  });

  router.get('/', async (req, res, next) => {
    try {
      const usingConnection =
        typeof req.query.usingConnection === 'string' ? req.query.usingConnection : undefined;
      if (usingConnection) {
        const ids = await PersonaService.getPersonasUsingConnection(usingConnection);
        res.status(200).json({ personaIds: ids });
        return;
      }
      const personas = await PersonaService.listPersonas();
      res.status(200).json({ personas });
    } catch (err) {
      next(err);
    }
  });

  router.post('/', async (req, res, next) => {
    try {
      const config = req.body;
      if (!config || typeof config !== 'object') {
        res.status(400).json({ error: 'Persona data is required and must be an object.' });
        return;
      }
      const persona = await PersonaService.createPersonaWithPromptFile(config);
      res.status(201).json({ persona });
    } catch (err) {
      next(err);
    }
  });

  router.get('/:id/prompt', async (req, res, next) => {
    try {
      const prompt = await PersonaService.getPersonaSystemPrompt(req.params.id);
      if (prompt === null) {
        res.status(404).json({ error: `Persona '${req.params.id}' not found or has no prompt.` });
        return;
      }
      res.status(200).json({ prompt });
    } catch (err) {
      next(err);
    }
  });

  router.get('/:id/export', async (req, res, next) => {
    try {
      const json = await PersonaService.exportPersona(req.params.id);
      res.status(200).json({ json });
    } catch (err) {
      next(err);
    }
  });

  router.post('/:id/duplicate', async (req, res, next) => {
    try {
      const { newName } = req.body ?? {};
      const persona = await PersonaService.duplicatePersona(req.params.id, newName);
      if (!persona) {
        res.status(404).json({ error: `Persona '${req.params.id}' not found.` });
        return;
      }
      res.status(201).json({ persona });
    } catch (err) {
      next(err);
    }
  });

  router.get('/:id', async (req, res, next) => {
    try {
      const persona = await PersonaService.getPersona(req.params.id);
      if (!persona) {
        res.status(404).json({ error: `Persona '${req.params.id}' not found.` });
        return;
      }
      res.status(200).json({ persona });
    } catch (err) {
      next(err);
    }
  });

  router.put('/:id', async (req, res, next) => {
    try {
      const updates = req.body;
      if (!updates || typeof updates !== 'object') {
        res.status(400).json({ error: 'Updates body is required and must be an object.' });
        return;
      }
      const persona = await PersonaService.updatePersonaWithPromptFile(req.params.id, updates);
      if (!persona) {
        res.status(404).json({ error: `Persona '${req.params.id}' not found.` });
        return;
      }
      res.status(200).json({ persona });
    } catch (err) {
      next(err);
    }
  });

  router.delete('/:id', async (req, res, next) => {
    try {
      const deleted = await PersonaService.deletePersona(req.params.id);
      if (!deleted) {
        res.status(404).json({ error: `Persona '${req.params.id}' not found.` });
        return;
      }
      res.status(204).end();
    } catch (err) {
      next(err);
    }
  });

  return router;
}
