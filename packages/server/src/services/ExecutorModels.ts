import { query } from '@anthropic-ai/claude-agent-sdk';
import { reasoningEfforts } from '@syndatis-agent/core/lib/reasoning-effort';
import { ConnectionService } from '@syndatis-agent/core/services';
import type { ExecutorModel, ExecutorModelCatalog, TaskExecutor } from '@syndatis-agent/session-view';

import { antigravityModels } from './agent/antigravity.js';
import { CodexAppServer } from './agent/codex-app-server.js';
import { vibeModels } from './agent/vibe.js';
import { DEFAULT_CODING_MODELS } from './coding/defaults.js';
import { ModelService } from './ModelService.js';

const cache = new Map<string, { expires: number; result: Promise<ExecutorModelCatalog> }>();
export function getExecutorModels(executor: TaskExecutor, connectionId?: string): Promise<ExecutorModelCatalog> {
  const key = `${executor}:${connectionId ?? ''}`;
  const cached = cache.get(key);
  if (cached && cached.expires > Date.now()) return cached.result;
  const result = discoverModels(executor, connectionId)
    .catch(() => ({ models: [], efforts: executor === 'claude-code' ? reasoningEfforts('anthropic') : [], warning: 'Model discovery is unavailable. Use the default or enter a model ID.' }))
    .then((catalog) => executor === 'syndatis' ? catalog : { ...catalog, defaultModel: DEFAULT_CODING_MODELS[executor] });
  cache.set(key, { expires: Date.now() + 60_000, result });
  return result;
}

/** Forget an executor's cached catalog: a sign-in changes what its CLI can list. */
export function invalidateExecutorModels(executor: TaskExecutor): void {
  for (const key of [...cache.keys()]) if (key.startsWith(`${executor}:`)) cache.delete(key);
}

async function discoverModels(executor: TaskExecutor, connectionId?: string): Promise<ExecutorModelCatalog> {
  if (executor === 'antigravity') return antigravityModels();
  if (executor === 'mistral-agents') return vibeModels();
  if (executor === 'codex') return { models: await codexModels(), efforts: ['low', 'medium', 'high', 'xhigh', 'max', 'ultra'] };
  if (executor === 'claude-code') return { models: await claudeModels(), efforts: reasoningEfforts('anthropic') };
  const id = connectionId || (await ConnectionService.getDefaultExecutorConnectionId());
  const connection = id ? await ConnectionService.getConnection(id) : null;
  if (!connection) return { models: [], efforts: [], warning: 'Select a configured model connection.' };
  const efforts = reasoningEfforts(connection.provider);
  const configured = connection.model ? [{ id: connection.model, name: connection.model, efforts }] : [];
  try {
    const listing = async () => {
      switch (connection.provider) {
        case 'anthropic': return ModelService.listAnthropicModels(connection.apiKey ?? '', connection.baseUrl);
        case 'openai': return connection.baseUrl ? ModelService.listOpenAICompatibleModels(connection.baseUrl, connection.apiKey) : ModelService.listOpenAIModels(connection.apiKey ?? '');
        case 'gemini': return ModelService.listGeminiModels(connection.apiKey ?? '');
        case 'mistral': return ModelService.listMistralModels(connection.apiKey ?? '');
        case 'openai-compatible': return ModelService.listOpenAICompatibleModels(connection.baseUrl ?? '', connection.apiKey);
        default: return [];
      }
    };
    let timer: NodeJS.Timeout | undefined;
    const rows: Array<{ id: string; reasoning?: boolean }> = await Promise.race([listing(), new Promise<never>((_, reject) => { timer = setTimeout(() => reject(new Error('Model discovery timed out')), 10_000); })]).finally(() => clearTimeout(timer));
    // A model the listing says does not reason takes no effort; one that does
    // runs at the connection's own effort when the session picks none.
    const effortsOf = (id: string) => {
      const own = rows.find((row) => row.id === id)?.reasoning === false ? [] : efforts;
      return { efforts: own, ...(connection.reasoningEffort && own.includes(connection.reasoningEffort) ? { defaultEffort: connection.reasoningEffort } : {}) };
    };
    return {
      models: [
        ...configured.map((row) => ({ ...row, ...effortsOf(row.id) })),
        ...rows.filter((row) => row.id !== connection.model).map((row) => ({ id: row.id, name: row.id, ...effortsOf(row.id) })),
      ],
      efforts,
    };
  } catch { return { models: configured, efforts, warning: 'Could not fetch this connection’s model list. Its configured model and custom IDs remain available.' }; }
}

export async function claudeModels(): Promise<ExecutorModel[]> {
  let release!: () => void;
  const hold = new Promise<void>((resolve) => { release = resolve; });
  const abortController = new AbortController();
  const timer = setTimeout(() => abortController.abort(), 15_000);
  let source: ReturnType<typeof query> | undefined;
  try {
    source = query({
      prompt: (async function* () { await hold; })(),
      options: { abortController, settingSources: [], tools: [], mcpServers: {}, strictMcpConfig: true, persistSession: false },
    });
    const rows = await source.supportedModels();
    return rows.map((row) => ({ id: row.value, name: row.displayName, efforts: row.supportedEffortLevels ?? [] }));
  } finally { clearTimeout(timer); release(); source?.close(); }
}

export async function codexModels(): Promise<ExecutorModel[]> {
  const client = new CodexAppServer();
  const models: ExecutorModel[] = [];
  const cursors = new Set<string>();
  let cursor: string | undefined;
  try {
    do {
      const result = await client.request('model/list', { limit: 100, includeHidden: false, ...(cursor ? { cursor } : {}) });
      for (const row of result.data) {
        if (!row.hidden) models.push({ id: row.model, name: row.displayName || row.model, efforts: row.supportedReasoningEfforts.map((e: { reasoningEffort: string }) => e.reasoningEffort), defaultEffort: row.defaultReasoningEffort });
      }
      cursor = result.nextCursor;
      if (!cursor || cursors.has(cursor)) break;
      cursors.add(cursor);
    } while (cursors.size < 20);
    return models;
  } finally { await client.close(); }
}
