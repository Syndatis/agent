/**
 * Process-wide access to the knowledge base. One Grizabella server per
 * process, spawned on first use, shared by every chat, subagent and workflow.
 *
 * Configuration comes from the plugin config file
 * (`~/.synagent/plugins/knowledge-base.json`) with environment overrides:
 *
 *   SYNDATIS_KB_DISABLED=1        turn the base off entirely
 *   SYNDATIS_KB_COMMAND=<exe>     the MCP server executable
 *   SYNDATIS_KB_DB_PATH=<dir>     where the stores live
 */
import { existsSync } from 'node:fs';
import path from 'node:path';

import { FileService } from '../FileService.js';

import { configString as str, positiveNumber as num } from './config-values.js';
import { GrizabellaClient } from './GrizabellaClient.js';
import { DEFAULT_EMBEDDING_MODEL, DEFAULT_MIN_RELEVANCE, DEFAULT_SIMILARITY_SCALE, KnowledgeBase } from './KnowledgeBase.js';
import type { KnowledgeStore } from './types.js';

export * from './KnowledgeBase.js';
export * from './taxonomy.js';
export * from './types.js';
export { GrizabellaClient, type GrizabellaClientOptions } from './GrizabellaClient.js';

export interface KnowledgeBaseConfig {
  enabled: boolean;
  skillsEnabled: boolean;
  command: string;
  args: string[];
  dbPath: string;
  useGpu: boolean;
  embeddingModel: string;
  startupTimeoutMs?: number;
  requestTimeoutMs?: number;
  /** An agent's question gets entries at least this relevant (0–1); see KnowledgeQuery.minRelevance. */
  minRelevance: number;
  /** The embedding's distance scale: relevance = 1 − distance / scale. */
  similarityScale: number;
}

const DEFAULT_KB_COMMAND = 'grizabella-mcp';
const KB_INSTALL_HINT = "Install the engine with `uv tool install --python 3.13 'grizabella>=0.8.2'` (puts `grizabella-mcp` on PATH), or set `command` in ~/.synagent/plugins/knowledge-base.json. Older releases never compact the vector store and pin a LadybugDB that cannot read this one's graph storage format.";

/** How long a failed start keeps the base marked unavailable before another attempt. */
const RETRY_AFTER_FAILURE_MS = 60_000;
/** How often asking after the base's health starts an engine that would not start before. */
const HEALTH_RETRY_MS = 5 * 60_000;

export function resolveKnowledgeConfig(
  pluginConfig: Record<string, unknown> = {},
  env: Readonly<Record<string, string | undefined>> = process.env,
): KnowledgeBaseConfig {
  const disabled = env.SYNDATIS_KB_DISABLED === '1' || pluginConfig.enabled === false;
  return {
    enabled: !disabled,
    skillsEnabled: !disabled && (env.SYNDATIS_KB_SKILLS_ENABLED === '1' ||
      (env.SYNDATIS_KB_SKILLS_ENABLED !== '0' && pluginConfig.skillsEnabled !== false)),
    command: str(env.SYNDATIS_KB_COMMAND) ?? str(pluginConfig.command) ?? DEFAULT_KB_COMMAND,
    args: Array.isArray(pluginConfig.args) ? pluginConfig.args.filter((a): a is string => typeof a === 'string') : [],
    dbPath: str(env.SYNDATIS_KB_DB_PATH) ?? str(pluginConfig.dbPath) ?? path.join(FileService.getSynagentDir(), 'knowledge', 'db'),
    useGpu: pluginConfig.useGpu === true,
    embeddingModel: str(pluginConfig.embeddingModel) ?? DEFAULT_EMBEDDING_MODEL,
    startupTimeoutMs: num(pluginConfig.startupTimeoutMs),
    requestTimeoutMs: num(pluginConfig.requestTimeoutMs),
    minRelevance: num(Number(env.SYNDATIS_KB_MIN_RELEVANCE)) ?? num(pluginConfig.minRelevance) ?? DEFAULT_MIN_RELEVANCE,
    similarityScale: num(pluginConfig.similarityScale) ?? DEFAULT_SIMILARITY_SCALE,
  };
}

let config: KnowledgeBaseConfig | null = null;
let instance: KnowledgeBase | null = null;
let readyInstance: KnowledgeBase | null = null;
let store: KnowledgeStore | null = null;
/** `since`: the first failure after the last start that worked. */
let lastFailure: { at: number; since: number; message: string } | null = null;

/** Install the configuration (the plugin does this from its `initialize`). */
export function configureKnowledgeBase(next: KnowledgeBaseConfig): void {
  config = next;
  readyInstance = null;
  if (instance) {
    void store?.close();
    instance = null;
    store = null;
  }
}

export function getKnowledgeConfig(): KnowledgeBaseConfig {
  if (!config) config = resolveKnowledgeConfig();
  return config;
}

/** For tests: use an in-memory store instead of a spawned server. */
export function setKnowledgeStoreForTests(testStore: KnowledgeStore | null): void {
  readyInstance = null;
  store = testStore;
  instance = testStore ? new KnowledgeBase(testStore, { embeddingModel: getKnowledgeConfig().embeddingModel, similarityScale: getKnowledgeConfig().similarityScale }) : null;
  lastFailure = null;
}

/** The base, or null when it is switched off. Does not connect. */
export function getKnowledgeBase(): KnowledgeBase | null {
  const cfg = getKnowledgeConfig();
  if (!cfg.enabled) return null;
  if (!instance) {
    store = new GrizabellaClient({
      command: cfg.command,
      args: cfg.args,
      dbPath: cfg.dbPath,
      useGpu: cfg.useGpu,
      startupTimeoutMs: cfg.startupTimeoutMs,
      requestTimeoutMs: cfg.requestTimeoutMs,
    });
    instance = new KnowledgeBase(store, { embeddingModel: cfg.embeddingModel, similarityScale: cfg.similarityScale });
  }
  return instance;
}

/** An already opened base, without constructing an engine or waiting for startup. */
export function getReadyKnowledgeBase(): KnowledgeBase | null {
  if (!getKnowledgeConfig().enabled || lastFailure || instance !== readyInstance) return null;
  return readyInstance;
}

export type KnowledgeAccess = { kb: KnowledgeBase; error?: undefined } | { kb?: undefined; error: string };

/**
 * The base ready for use, or the reason it is not. A failed start is
 * remembered briefly so a burst of tool calls does not spawn a Python
 * process per call while the engine is missing.
 */
export async function openKnowledgeBase(): Promise<KnowledgeAccess> {
  const kb = getKnowledgeBase();
  if (!kb) return { error: 'The knowledge base is disabled (SYNDATIS_KB_DISABLED / plugin config).' };
  if (lastFailure && Date.now() - lastFailure.at < RETRY_AFTER_FAILURE_MS) {
    return { error: lastFailure.message };
  }
  try {
    await kb.ensureSchema();
    if (instance === kb) readyInstance = kb;
    lastFailure = null;
    return { kb };
  } catch (err) {
    const message = `Knowledge base unavailable: ${err instanceof Error ? err.message : String(err)}. ${KB_INSTALL_HINT}`;
    lastFailure = { at: Date.now(), since: lastFailure?.since ?? Date.now(), message };
    return { error: message };
  }
}

/**
 * `off`: disabled by configuration. `not-installed`: the engine's command is not on this machine,
 * which is a choice and not a fault. `search-down`: entries are read and written, but questions
 * are answered by matching words.
 */
export type KnowledgeHealthState = 'ok' | 'off' | 'not-installed' | 'engine-down' | 'search-down';

export interface KnowledgeHealth {
  state: KnowledgeHealthState;
  /** When it started failing (ISO time). */
  since?: string;
  error?: string;
}

/**
 * How the base is doing, from what its last calls met: nothing here waits for the engine or starts
 * one that no call has needed. A failure is tried again in the background now and then.
 */
export function knowledgeHealth(): KnowledgeHealth {
  const cfg = getKnowledgeConfig();
  if (!cfg.enabled) return { state: 'off' };
  if (lastFailure) {
    const { at, since, message } = lastFailure;
    if (Date.now() - at >= HEALTH_RETRY_MS) void openKnowledgeBase();
    return { state: isInstalled(cfg.command) ? 'engine-down' : 'not-installed', since: new Date(since).toISOString(), error: message };
  }
  const failure = instance?.searchHealth();
  return failure ? { state: 'search-down', since: new Date(failure.since).toISOString(), error: failure.message } : { state: 'ok' };
}

/** Start the engine if need be and try one search by meaning now. */
export async function checkKnowledgeHealth(): Promise<KnowledgeHealth> {
  if (!getKnowledgeConfig().enabled) return { state: 'off' };
  if (lastFailure) lastFailure = { ...lastFailure, at: 0 };
  const { kb } = await openKnowledgeBase();
  await kb?.probeSearch();
  return knowledgeHealth();
}

function isInstalled(command: string): boolean {
  if (command.includes('/') || command.includes('\\')) return existsSync(command);
  const names = process.platform === 'win32' ? [`${command}.exe`, `${command}.cmd`, command] : [command];
  return (process.env.PATH ?? '').split(path.delimiter).some((dir) => dir !== '' && names.some((name) => existsSync(path.join(dir, name))));
}

/** Shut the engine down (server exit, tests). */
export async function closeKnowledgeBase(): Promise<void> {
  readyInstance = null;
  const s = store;
  store = null;
  instance = null;
  if (s) await s.close();
}
