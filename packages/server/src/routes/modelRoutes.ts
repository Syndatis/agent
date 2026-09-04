import type { Request } from 'express';
import { Router } from 'express';

import { ModelService } from '../services/ModelService.js';

import { requireAuth } from './auth.js';

function extractProviderApiKey(req: Request): string | undefined {
  const header = req.header('x-provider-api-key');
  if (typeof header === 'string' && header.trim() !== '') return header.trim();
  return undefined;
}

function fail(res: import('express').Response, label: string, err: unknown): void {
  // Provider errors frequently contain endpoint URLs, response bodies, or
  // credentials. Keep detail in the server log and return a stable boundary.
  console.warn(`[modelRoutes] Failed to fetch ${label} models:`, err instanceof Error ? err.message : String(err));
  res.status(502).json({ error: `Failed to fetch ${label} models.` });
}

function baseUrlFrom(req: Request): { value?: string; error?: string } {
  const raw = typeof req.query.baseUrl === 'string' ? req.query.baseUrl.trim() : '';
  if (!raw) return {};
  try {
    const parsed = new URL(raw);
    if (parsed.protocol !== 'http:' && parsed.protocol !== 'https:') {
      return { error: 'baseUrl must use http:// or https://.' };
    }
    if (parsed.username || parsed.password) {
      return { error: 'baseUrl must not contain credentials.' };
    }
    return { value: raw };
  } catch {
    return { error: 'baseUrl must be a valid absolute URL.' };
  }
}

/**
 * Model discovery endpoints (Phase 1a).
 *
 * Mounted under /api/models. Provider API keys are passed via the
 * `x-provider-api-key` request header so they never touch query strings
 * or session storage.
 */
export function createModelRouter(): Router {
  const router = Router();

  router.get('/lmstudio', requireAuth, async (req, res) => {
    const parsed = baseUrlFrom(req);
    if (parsed.error) { res.status(400).json({ error: parsed.error }); return; }
    try {
      const models = await ModelService.listLMStudioModels(parsed.value);
      res.status(200).json({ models });
    } catch (err) {
      fail(res, 'LMStudio', err);
    }
  });

  router.get('/ollama', requireAuth, async (req, res) => {
    const parsed = baseUrlFrom(req);
    if (parsed.error) { res.status(400).json({ error: parsed.error }); return; }
    try {
      const models = await ModelService.listOllamaModels(parsed.value);
      res.status(200).json({ models });
    } catch (err) {
      fail(res, 'Ollama', err);
    }
  });

  router.get('/openai', requireAuth, async (req, res) => {
    const apiKey = extractProviderApiKey(req);
    if (!apiKey) {
      res.status(400).json({ error: 'Missing x-provider-api-key header.' });
      return;
    }
    try {
      const models = await ModelService.listOpenAIModels(apiKey);
      res.status(200).json({ models });
    } catch (err) {
      fail(res, 'OpenAI', err);
    }
  });

  router.get('/anthropic', requireAuth, async (req, res) => {
    const apiKey = extractProviderApiKey(req);
    if (!apiKey) {
      res.status(400).json({ error: 'Missing x-provider-api-key header.' });
      return;
    }
    // Optional custom endpoint (Anthropic-compatible proxy / self-host).
    const parsed = baseUrlFrom(req);
    if (parsed.error) { res.status(400).json({ error: parsed.error }); return; }
    try {
      const models = await ModelService.listAnthropicModels(apiKey, parsed.value);
      res.status(200).json({ models });
    } catch (err) {
      fail(res, 'Anthropic', err);
    }
  });

  router.get('/mistral', requireAuth, async (req, res) => {
    const apiKey = extractProviderApiKey(req);
    if (!apiKey) {
      res.status(400).json({ error: 'Missing x-provider-api-key header.' });
      return;
    }
    try {
      const models = await ModelService.listMistralModels(apiKey);
      res.status(200).json({ models });
    } catch (err) {
      fail(res, 'Mistral', err);
    }
  });

  router.get('/gemini', requireAuth, async (req, res) => {
    const apiKey = extractProviderApiKey(req);
    if (!apiKey) {
      res.status(400).json({ error: 'Missing x-provider-api-key header.' });
      return;
    }
    try {
      const models = await ModelService.listGeminiModels(apiKey);
      res.status(200).json({ models });
    } catch (err) {
      fail(res, 'Gemini', err);
    }
  });

  router.get('/openai-compatible', requireAuth, async (req, res) => {
    const parsed = baseUrlFrom(req);
    if (parsed.error) { res.status(400).json({ error: parsed.error }); return; }
    if (!parsed.value) {
      res.status(400).json({ error: 'Missing baseUrl query parameter.' });
      return;
    }
    const apiKey = extractProviderApiKey(req);
    try {
      const models = await ModelService.listOpenAICompatibleModels(parsed.value, apiKey);
      res.status(200).json({ models });
    } catch (err) {
      fail(res, 'OpenAI-compatible', err);
    }
  });

  return router;
}
