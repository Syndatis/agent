import { ConnectionService, SystemPromptGeneratorService } from '@syndatis-agent/core/services';
import type { ConnectionConfig } from '@syndatis-agent/core/types/connection';
import { Router } from 'express';

import { badRequest, notFound } from '../server/http-error.js';

import { requireAuth } from './auth.js';

/**
 * System-prompt generation endpoints. Mounted at /api/prompts.
 *
 * The generate endpoint is LLM-backed and can be slow (bounded by the
 * service's internal 5-minute timeout). It is a plain POST/JSON call rather
 * than SSE because the payload is a single string, not a token stream.
 */
export function createPromptsRouter(): Router {
  const router = Router();
  router.use(requireAuth);

  router.post('/generate', async (req, res) => {
    const { query, connection, mcpServers } = await generationRequest(req.body);
    const prompt = await SystemPromptGeneratorService.generateSystemPrompt(query, connection, mcpServers);
    res.status(200).json({ prompt });
  });

  router.post('/validate', (req, res) => {
    res.status(200).json(SystemPromptGeneratorService.validateGeneratedPrompt(promptOf(req.body)));
  });

  router.post('/optimize', (req, res) => {
    res.status(200).json({ prompt: SystemPromptGeneratorService.optimizePromptForGeneration(promptOf(req.body)) });
  });

  router.post('/suggest-improvements', async (req, res) => {
    const suggestions = await SystemPromptGeneratorService.suggestPromptImprovements(promptOf(req.body));
    res.status(200).json({ suggestions });
  });

  return router;
}

function promptOf(body: unknown): string {
  const { prompt } = (body ?? {}) as { prompt?: unknown };
  if (!prompt || typeof prompt !== 'string') throw badRequest('prompt is required and must be a string.');
  return prompt;
}

/**
 * The generate body: what to generate (`query`), the saved connection to
 * generate it with, and optionally the MCP servers whose tools the prompt
 * may name. A malformed body is a 400, an unknown connection a 404.
 */
async function generationRequest(body: unknown): Promise<{ query: string; connection: ConnectionConfig; mcpServers?: string[] }> {
  const { query, connectionId, mcpServers } = (body ?? {}) as Record<string, unknown>;
  if (!query || typeof query !== 'string') throw badRequest('query is required and must be a string.');
  if (!connectionId || typeof connectionId !== 'string') throw badRequest('connectionId is required and must be a string.');
  if (mcpServers !== undefined && (!Array.isArray(mcpServers) || !mcpServers.every((name) => typeof name === 'string'))) {
    throw badRequest('mcpServers must be an array of strings if provided.');
  }
  const connection = await ConnectionService.getConnection(connectionId);
  if (!connection) throw notFound(`Connection '${connectionId}' not found.`);
  return { query, connection, mcpServers: mcpServers as string[] | undefined };
}
