import { PersonaService } from '@syndatis-agent/core/services';
import { Router } from 'express';

type NewPersona = Parameters<typeof PersonaService.createPersonaWithPromptFile>[0];
type PersonaUpdates = Parameters<typeof PersonaService.updatePersonaWithPromptFile>[1];

import { notFound } from '../server/http-error.js';

import { requireAuth } from './auth.js';
import { handle, mountRegistryRoutes } from './registry-router.js';

/**
 * Persona CRUD. Mounted at /api/personas, with the prompt-file flow
 * (createPersonaWithPromptFile / updatePersonaWithPromptFile).
 *
 * Filtering by referenced connection is exposed as
 * GET /api/personas?usingConnection=<id> rather than a separate path,
 * matching the rest of the REST style.
 */
export function createPersonasRouter(): Router {
  const router = Router();
  router.use(requireAuth);

  mountRegistryRoutes(router, {
    noun: 'Persona',
    list: async (req) => {
      const usingConnection = typeof req.query.usingConnection === 'string' ? req.query.usingConnection : undefined;
      if (usingConnection) return { personaIds: await PersonaService.getPersonasUsingConnection(usingConnection) };
      return { personas: await PersonaService.listPersonas() };
    },
    create: async (body) => ({ persona: await PersonaService.createPersonaWithPromptFile(body as unknown as NewPersona) }),
    get: async (id) => {
      const persona = await PersonaService.getPersona(id);
      return persona ? { persona } : null;
    },
    update: async (id, body) => {
      const persona = await PersonaService.updatePersonaWithPromptFile(id, body as PersonaUpdates);
      return persona ? { persona } : null;
    },
    remove: (id) => PersonaService.deletePersona(id),
    duplicate: async (id, newName) => {
      const persona = await PersonaService.duplicatePersona(id, newName as string | undefined);
      return persona ? { persona } : null;
    },
    importJson: async (json) => ({ persona: await PersonaService.importPersona(json) }),
    exportJson: (id) => PersonaService.exportPersona(id),
  });

  router.get('/:id/prompt', handle(async (req, res) => {
    const prompt = await PersonaService.getPersonaSystemPrompt(req.params.id as string);
    if (prompt === null) throw notFound(`Persona '${req.params.id}' not found or has no prompt.`);
    res.status(200).json({ prompt });
  }));

  return router;
}
