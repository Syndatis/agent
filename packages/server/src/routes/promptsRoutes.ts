import { ConnectionService, SystemPromptGeneratorService } from '@syndatis-agent/core/services';
import { Router } from 'express';

import { requireAuth } from './auth.js';

/**
 * System-prompt generation endpoints. Mounted at /api/prompts.
 *
 * Parity with electron-app `prompts:*` IPC handlers. The generate
 * endpoint is LLM-backed and can be slow (bounded by the service's
 * internal 5-minute timeout) — kept as a plain POST/JSON call rather
 * than SSE because the payload is a single string, not a token stream.
 */
export function createPromptsRouter(): Router {
  const router = Router();
  router.use(requireAuth);

  router.post('/generate', async (req, res, next) => {
    try {
      const { query, connectionId, mcpServers } = req.body ?? {};
      if (!query || typeof query !== 'string') {
        res.status(400).json({ error: 'query is required and must be a string.' });
        return;
      }
      if (!connectionId || typeof connectionId !== 'string') {
        res.status(400).json({ error: 'connectionId is required and must be a string.' });
        return;
      }
      if (mcpServers !== undefined && !Array.isArray(mcpServers)) {
        res.status(400).json({ error: 'mcpServers must be an array of strings if provided.' });
        return;
      }

      const connection = await ConnectionService.getConnection(connectionId);
      if (!connection) {
        res.status(404).json({ error: `Connection '${connectionId}' not found.` });
        return;
      }

      const prompt = await SystemPromptGeneratorService.generateSystemPrompt(
        query,
        connection,
        mcpServers,
      );
      res.status(200).json({ prompt });
    } catch (err) {
      next(err);
    }
  });

  router.post('/validate', async (req, res, next) => {
    try {
      const { prompt } = req.body ?? {};
      if (!prompt || typeof prompt !== 'string') {
        res.status(400).json({ error: 'prompt is required and must be a string.' });
        return;
      }
      const result = SystemPromptGeneratorService.validateGeneratedPrompt(prompt);
      res.status(200).json(result);
    } catch (err) {
      next(err);
    }
  });

  router.post('/optimize', async (req, res, next) => {
    try {
      const { prompt } = req.body ?? {};
      if (!prompt || typeof prompt !== 'string') {
        res.status(400).json({ error: 'prompt is required and must be a string.' });
        return;
      }
      const optimized = SystemPromptGeneratorService.optimizePromptForGeneration(prompt);
      res.status(200).json({ prompt: optimized });
    } catch (err) {
      next(err);
    }
  });

  router.post('/suggest-improvements', async (req, res, next) => {
    try {
      const { prompt } = req.body ?? {};
      if (!prompt || typeof prompt !== 'string') {
        res.status(400).json({ error: 'prompt is required and must be a string.' });
        return;
      }
      const suggestions = await SystemPromptGeneratorService.suggestPromptImprovements(prompt);
      res.status(200).json({ suggestions });
    } catch (err) {
      next(err);
    }
  });

  return router;
}
