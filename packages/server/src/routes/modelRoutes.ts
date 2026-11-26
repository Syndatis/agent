import { ConnectionService } from '@syndatis-agent/core/services';
import { OPENAI_COMPATIBLE_PRESETS } from '@syndatis-agent/core/types';
import type { Request, Response } from 'express';
import { Router } from 'express';

import { badRequest, notFound } from '../server/http-error.js';
import { isStoredKeyPlaceholder, storedKey } from '../services/connection-keys.js';
import { ModelService } from '../services/ModelService.js';

import { requireAuth } from './auth.js';

function parseBaseUrl(raw: string): string {
  try {
    const parsed = new URL(raw);
    if (parsed.protocol !== 'http:' && parsed.protocol !== 'https:') throw badRequest('baseUrl must use http:// or https://.');
    if (parsed.username || parsed.password) throw badRequest('baseUrl must not contain credentials.');
    return raw;
  } catch (err) {
    if (err instanceof Error && 'status' in err) throw err;
    throw badRequest('baseUrl must be a valid absolute URL.');
  }
}

const sameUrl = (a?: string, b?: string) => (a ?? '').replace(/\/+$/, '') === (b ?? '').replace(/\/+$/, '');

/**
 * The key and endpoint a discovery request names. The key comes in the
 * `x-provider-api-key` header, where the placeholder a connection read
 * gives out (`services/connection-keys.ts`) stands for that connection's
 * saved key. With no header, `?connectionId=` uses the saved key, but only
 * against that connection's own endpoint: a query string reaches the server
 * from any page the browser opens, and must not send the key elsewhere.
 */
async function discovery(req: Request): Promise<{ apiKey?: string; baseUrl?: string }> {
  const rawBaseUrl = typeof req.query.baseUrl === 'string' ? req.query.baseUrl.trim() : '';
  const baseUrl = rawBaseUrl ? parseBaseUrl(rawBaseUrl) : undefined;
  const header = req.header('x-provider-api-key')?.trim();
  if (header) return { apiKey: isStoredKeyPlaceholder(header) ? await storedKey(header) : header, baseUrl };
  const connectionId = typeof req.query.connectionId === 'string' ? req.query.connectionId.trim() : '';
  if (!connectionId) return { baseUrl };
  const connection = await ConnectionService.getConnection(connectionId).catch(() => null);
  if (!connection) throw notFound(`Connection '${connectionId}' not found.`);
  if (baseUrl && !sameUrl(baseUrl, connection.baseUrl)) {
    throw badRequest("A connection's saved key is used only with its own baseUrl; send the key in x-provider-api-key for another endpoint.");
  }
  return { apiKey: connection.apiKey || undefined, baseUrl: connection.baseUrl || undefined };
}

function requireKey(apiKey: string | undefined): string {
  if (!apiKey) throw badRequest('Missing x-provider-api-key header (or a connectionId whose key is saved).');
  return apiKey;
}

/**
 * Lists a provider's models. A provider's failure is a 502 with a fixed
 * message: provider errors carry endpoint URLs, response bodies or keys, so
 * the detail stays in the server log.
 */
async function answer(res: Response, label: string, list: () => Promise<Array<{ id: string }>>): Promise<void> {
  let models: Array<{ id: string }>;
  try {
    models = await list();
  } catch (err) {
    console.warn(`[modelRoutes] Failed to fetch ${label} models:`, err instanceof Error ? err.message : String(err));
    res.status(502).json({ error: `Failed to fetch ${label} models.` });
    return;
  }
  res.status(200).json({ models });
}

/**
 * Model discovery for the connection forms. Mounted under /api/models.
 * Provider API keys travel in the `x-provider-api-key` header, never in a
 * query string or the session.
 */
export function createModelRouter(): Router {
  const router = Router();
  router.use(requireAuth);

  router.get('/openai', async (req, res) => {
    const apiKey = requireKey((await discovery(req)).apiKey);
    await answer(res, 'OpenAI', () => ModelService.listOpenAIModels(apiKey));
  });

  // An optional custom endpoint: an Anthropic-compatible proxy or self-host.
  router.get('/anthropic', async (req, res) => {
    const found = await discovery(req);
    const apiKey = requireKey(found.apiKey);
    await answer(res, 'Anthropic', () => ModelService.listAnthropicModels(apiKey, found.baseUrl));
  });

  router.get('/mistral', async (req, res) => {
    const apiKey = requireKey((await discovery(req)).apiKey);
    await answer(res, 'Mistral', () => ModelService.listMistralModels(apiKey));
  });

  router.get('/gemini', async (req, res) => {
    const apiKey = requireKey((await discovery(req)).apiKey);
    await answer(res, 'Gemini', () => ModelService.listGeminiModels(apiKey));
  });

  // LM Studio, Ollama, OpenRouter, Chutes and any other OpenAI-compatible server, at its base URL.
  router.get('/openai-compatible', async (req, res) => {
    const { apiKey, baseUrl } = await discovery(req);
    if (!baseUrl) throw badRequest('Missing baseUrl query parameter.');
    await answer(res, 'OpenAI-compatible', () => ModelService.listOpenAICompatibleModels(baseUrl, apiKey));
  });

  // The retired LM Studio and Ollama provider names, for clients built before
  // they were folded into openai-compatible (the Android app up to 0.0.15).
  for (const preset of OPENAI_COMPATIBLE_PRESETS.filter((p) => p.id === 'lmstudio' || p.id === 'ollama')) {
    router.get(`/${preset.id}`, async (req, res) => {
      const { apiKey, baseUrl } = await discovery(req);
      await answer(res, preset.label, () => ModelService.listOpenAICompatibleModels(baseUrl || preset.baseUrl, apiKey));
    });
  }

  return router;
}
