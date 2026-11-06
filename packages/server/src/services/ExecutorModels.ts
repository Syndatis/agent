import { spawn } from 'node:child_process';
import { createInterface } from 'node:readline';

import { query } from '@anthropic-ai/claude-agent-sdk';
import { reapChild, withParentDeathSignal } from '@syndatis-agent/core/lib/child-reaper';
import { reasoningEfforts } from '@syndatis-agent/core/lib/reasoning-effort';
import { ConnectionService } from '@syndatis-agent/core/services';
import type { ExecutorModel, ExecutorModelCatalog, TaskExecutor } from '@syndatis-agent/session-view';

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

async function discoverModels(executor: TaskExecutor, connectionId?: string): Promise<ExecutorModelCatalog> {
  if (executor === 'codex') return { models: await codexModels(), efforts: ['low', 'medium', 'high', 'xhigh', 'max', 'ultra'] };
  if (executor === 'claude-code') return { models: await claudeModels(), efforts: reasoningEfforts('anthropic') };
  const id = connectionId || ConnectionService.getDefaultConnectionId();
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
        case 'ollama': return ModelService.listOllamaModels(connection.baseUrl);
        case 'lmstudio': return ModelService.listLMStudioModels(connection.baseUrl);
        case 'openrouter': return ModelService.listOpenAICompatibleModels(connection.baseUrl ?? 'https://openrouter.ai/api/v1', connection.apiKey);
        case 'chutes': return ModelService.listOpenAICompatibleModels(connection.baseUrl ?? 'https://llm.chutes.ai/v1', connection.apiKey);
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
  const command = withParentDeathSignal(process.env.SYNDATIS_CODEX_BIN || 'codex', ['app-server']);
  const child = spawn(command.command, command.args, { stdio: ['pipe', 'pipe', 'pipe'], windowsHide: true });
  const lines = createInterface({ input: child.stdout });
  let timer: NodeJS.Timeout | undefined;
  try {
    return await new Promise<ExecutorModel[]>((resolve, reject) => {
      const models: ExecutorModel[] = [];
      const cursors = new Set<string>();
      const send = (message: unknown) => child.stdin.write(JSON.stringify(message) + '\n');
      timer = setTimeout(() => reject(new Error('Codex model discovery timed out')), 15_000);
      child.once('error', reject);
      child.once('exit', () => reject(new Error('Codex model discovery exited')));
      child.stdin.on('error', reject);
      child.stderr.resume();
      lines.on('line', (line) => {
        try {
          const message = JSON.parse(line);
          if (message.error) { reject(new Error('Codex model discovery failed')); return; }
          if (message.id === 1) {
            send({ method: 'initialized', params: {} });
            send({ id: 2, method: 'model/list', params: { limit: 100, includeHidden: false } });
          } else if (message.id === 2) {
            for (const row of message.result.data) {
              if (row.hidden) continue;
              models.push({ id: row.model, name: row.displayName || row.model, efforts: row.supportedReasoningEfforts.map((e: { reasoningEffort: string }) => e.reasoningEffort), defaultEffort: row.defaultReasoningEffort });
            }
            const cursor = message.result.nextCursor;
            if (cursor && !cursors.has(cursor) && cursors.size < 20) {
              cursors.add(cursor);
              send({ id: 2, method: 'model/list', params: { limit: 100, includeHidden: false, cursor } });
            } else resolve(models);
          }
        } catch { reject(new Error('Invalid Codex model catalog')); }
      });
      send({ id: 1, method: 'initialize', params: { clientInfo: { name: 'syndatis-model-picker', version: '1.0.0' }, capabilities: {} } });
    });
  } finally { clearTimeout(timer); lines.close(); child.stdin.end(); await reapChild(child); }
}
