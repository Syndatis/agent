/**
 * The knowledge base's connection to Grizabella: the `grizabella-mcp` server
 * spawned over stdio and driven through its MCP tools. Only the handful of
 * tools the base needs are wrapped, typed the way the base thinks about them
 * (see {@link KnowledgeStore}).
 *
 * The server is a Python process that imports torch and friends on startup,
 * so the first request can take well over the SDK's 60 s default — the
 * initialize handshake gets its own long timeout. Connection is lazy: nothing
 * is spawned until the first call.
 */
import { randomUUID } from 'node:crypto';
import path from 'node:path';

import { Client } from '@modelcontextprotocol/sdk/client/index.js';
import { StdioClientTransport } from '@modelcontextprotocol/sdk/client/stdio.js';

import { childProcessOf, reapChild, withParentDeathSignal } from '../../lib/child-reaper.js';
import { MCP_STDIO_MAX_MESSAGE_BYTES } from '../../lib/mcp-transport.js';

import { processIsAlive, releaseLockFile, takeLockFile, type LockHolder } from './lock-file.js';
import type {
  KnowledgeStore,
  RelationQuery,
  StoreEmbeddingDef,
  StoreObject,
  StoreObjectTypeDef,
  StoreRelation,
  StoreRelationTypeDef,
} from './types.js';

export interface GrizabellaClientOptions {
  /** The MCP server executable, e.g. `grizabella-mcp` (from `uv tool install grizabella`). */
  command: string;
  /** Extra arguments placed before `--db-path`. */
  args?: string[];
  /** Directory Grizabella keeps its three stores in. */
  dbPath: string;
  useGpu?: boolean;
  env?: Record<string, string>;
  /** Budget for the initialize handshake — the Python cold start. */
  startupTimeoutMs?: number;
  /** Budget for one tool call; embedding a query can take a while on CPU. */
  requestTimeoutMs?: number;
  /** Diagnostic output from the server; defaults to a SYNDATIS_DEBUG_KB-gated console log. */
  onStderr?: (line: string) => void;
  /** The largest answer the engine may send (bytes). */
  maxMessageBytes?: number;
}

const DEFAULT_STARTUP_TIMEOUT_MS = 10 * 60_000;
const DEFAULT_REQUEST_TIMEOUT_MS = 5 * 60_000;
/**
 * Twice the bound for other MCP servers: an engine that cannot project
 * columns answers a listing with every entry whole, tens of megabytes on a
 * large base, and the SDK's own 10 MiB default would kill the connection.
 */
const DEFAULT_MAX_MESSAGE_BYTES = 2 * MCP_STDIO_MAX_MESSAGE_BYTES;

type ToolResult = {
  isError?: boolean;
  structuredContent?: unknown;
  content?: Array<{ type: string; text?: string }>;
};

export class GrizabellaClient implements KnowledgeStore {
  private client: Client | null = null;
  private transport: StdioClientTransport | null = null;
  private connecting: Promise<Client> | null = null;
  private connections = 0;
  /** Bumped by `close()`, so a spawn still starting when it ran stops its engine instead of installing it. */
  private generation = 0;
  /** This client's claim on the database's engine lock while it has an engine running. */
  private lockToken: string | null = null;

  constructor(private readonly options: GrizabellaClientOptions) {}

  /** Spawn the server and complete the MCP handshake (once). */
  async connect(): Promise<Client> {
    if (this.client) return this.client;
    if (this.connecting) return this.connecting;
    this.connecting = this.spawn(this.generation).finally(() => {
      this.connecting = null;
    });
    return this.connecting;
  }

  private async spawn(generation: number): Promise<Client> {
    // Two engines on one database corrupt it, and a second process (a
    // desktop sidecar beside the shared server, a CLI run) would start one.
    const lockFile = engineLockPath(this.options.dbPath);
    const token = randomUUID();
    acquireEngineLock(lockFile, token);
    let started = false;
    try {
      const { client, transport } = await this.start();
      if (generation !== this.generation) {
        // close() ran while the engine was starting: nobody would own it.
        await this.stopEngine(client, transport);
        throw new Error('The knowledge base was closed while its engine was starting.');
      }
      this.client = client;
      this.transport = transport;
      this.lockToken = token;
      this.connections += 1;
      started = true;
      return client;
    } finally {
      if (!started) releaseEngineLock(lockFile, token);
    }
  }

  /** Launch the engine and complete the MCP handshake. */
  private async start(): Promise<{ client: Client; transport: StdioClientTransport }> {
    const args = [
      ...(this.options.args ?? []),
      '--db-path',
      this.options.dbPath,
      ...(this.options.useGpu ? ['--use-gpu'] : []),
    ];
    // Ask the kernel to SIGTERM the engine if we die without getting to
    // close it. It is a long-lived Python process that does NOT exit when its
    // stdin closes, so an abandoned one keeps the graph database open and goes
    // on writing into a WAL nobody owns — which is how a torn WAL happens.
    const launch = withParentDeathSignal(this.options.command, args);
    const transport = new StdioClientTransport({
      command: launch.command,
      args: launch.args,
      env: { ...filterEnv(process.env), ...(this.options.env ?? {}) },
      stderr: 'pipe',
      maxBufferSize: this.options.maxMessageBytes ?? DEFAULT_MAX_MESSAGE_BYTES,
    });
    const onStderr = this.options.onStderr ?? defaultStderrLogger;
    const stderr = (transport as unknown as { stderr?: NodeJS.ReadableStream }).stderr;
    if (stderr) {
      let leftover = '';
      stderr.on('data', (chunk: Buffer | string) => {
        const text = leftover + (typeof chunk === 'string' ? chunk : chunk.toString('utf8'));
        const lines = text.split('\n');
        leftover = lines.pop() ?? '';
        for (const line of lines) if (line.trim()) onStderr(line);
      });
    }
    const client = new Client({ name: 'syndatis-knowledge-base', version: '1.0.0' });
    try {
      await client.connect(transport, {
        timeout: this.options.startupTimeoutMs ?? DEFAULT_STARTUP_TIMEOUT_MS,
      });
    } catch (err) {
      // A handshake that timed out leaves an engine that may still finish
      // starting and open the database: reap it, not just its pipes.
      await this.stopEngine(client, transport);
      throw new Error(
        `Could not start the Grizabella MCP server (\`${this.options.command}\`): ` +
        `${err instanceof Error ? err.message : String(err)}`,
      );
    }
    return { client, transport };
  }

  /** Close a client and make sure its engine process is gone. */
  private async stopEngine(client: Client, transport: StdioClientTransport | null): Promise<void> {
    // Grab the child BEFORE closing: the SDK clears its own handle on exit.
    const child = childProcessOf(transport);
    try { await client.close(); } catch { /* best effort */ }
    try { await transport?.close(); } catch { /* already gone */ }
    // Closing the pipes is not enough — grizabella-mcp keeps running on EOF.
    await reapChild(child);
  }

  /** Stop this client's engine if `client` is still the current one, and give up the lock. */
  private async drop(client: Client): Promise<void> {
    if (this.client !== client) return;
    const transport = this.transport;
    const token = this.lockToken;
    this.client = null;
    this.transport = null;
    this.lockToken = null;
    try {
      await this.stopEngine(client, transport);
    } finally {
      if (token) releaseEngineLock(engineLockPath(this.options.dbPath), token);
    }
  }

  /** Whether `find_objects` takes `properties`; false once an older engine refused it. */
  private projects = true;

  connectionEpoch(): number {
    return this.connections;
  }

  /** Stop the engine, including one still starting (it is stopped once its handshake ends). */
  async close(): Promise<void> {
    this.generation += 1;
    const connecting = this.connecting;
    if (this.client) await this.drop(this.client);
    if (connecting) await connecting.catch(() => undefined);
  }

  /** Call one server tool and return its payload as plain JSON. */
  private async call<T>(name: string, args: Record<string, unknown>): Promise<T> {
    const client = await this.connect();
    let result: ToolResult;
    try {
      result = (await client.callTool(
        { name, arguments: args },
        undefined,
        { timeout: this.options.requestTimeoutMs ?? DEFAULT_REQUEST_TIMEOUT_MS, resetTimeoutOnProgress: true },
      )) as ToolResult;
    } catch (err) {
      // A dead server (crashed, killed) must not poison every later call:
      // drop the client so the next call respawns. Only this one: another
      // call may already have replaced it.
      if (isTransportFailure(err)) await this.drop(client);
      throw err;
    }
    if (result.isError) {
      throw new Error(`Grizabella ${name} failed: ${textOf(result) || 'unknown error'}`);
    }
    return unwrap(result) as T;
  }

  async listObjectTypes(): Promise<string[]> {
    const defs = await this.call<Array<{ name: string }> | null>('list_object_types', {});
    return (defs ?? []).map((d) => d.name);
  }

  async createObjectType(def: StoreObjectTypeDef): Promise<void> {
    await this.call('create_object_type', { object_type_def: def });
  }

  async listRelationTypes(): Promise<string[]> {
    const defs = await this.call<Array<{ name: string }> | null>('list_relation_types', {});
    return (defs ?? []).map((d) => d.name);
  }

  async createRelationType(def: StoreRelationTypeDef): Promise<void> {
    await this.call('create_relation_type', { relation_type_def: def });
  }

  async createEmbeddingDefinition(def: StoreEmbeddingDef): Promise<void> {
    await this.call('create_embedding_definition', { embedding_def: def });
  }

  async upsertObject(obj: StoreObject): Promise<StoreObject> {
    const stored = await this.call<StoreObject | null>('upsert_object', { obj });
    return stored ?? obj;
  }

  async getObject(id: string, typeName: string): Promise<StoreObject | null> {
    return (await this.call<StoreObject | null>('get_object_by_id', { object_id: id, type_name: typeName })) ?? null;
  }

  async findObjects(typeName: string, filter: Record<string, unknown>, limit?: number): Promise<StoreObject[]> {
    const args: Record<string, unknown> = { type_name: typeName };
    if (Object.keys(filter).length > 0) args.filter_criteria = filter;
    if (limit !== undefined) args.limit = limit;
    return (await this.call<StoreObject[] | null>('find_objects', args)) ?? [];
  }

  /**
   * Every object of a type, cut down to `columns`. Grizabella 0.8.1 returns
   * only those, a small fraction of the whole rows; an older engine refuses
   * the argument, and its rows cross the pipe whole and are cut here.
   */
  async listMetadata(typeName: string, columns: string[]): Promise<StoreObject[]> {
    if (this.projects) {
      try {
        return (await this.call<StoreObject[] | null>('find_objects', { type_name: typeName, properties: columns })) ?? [];
      } catch (err) {
        if (!/unexpected keyword argument/i.test(err instanceof Error ? err.message : String(err))) throw err;
        this.projects = false;
      }
    }
    return (await this.findObjects(typeName, {})).map((o) => ({
      id: o.id,
      object_type_name: o.object_type_name,
      properties: Object.fromEntries(columns.map((c) => [c, o.properties?.[c]])),
    }));
  }

  async deleteObject(id: string, typeName: string): Promise<boolean> {
    return (await this.call<boolean | null>('delete_object', { object_id: id, type_name: typeName })) === true;
  }

  async addRelation(rel: StoreRelation): Promise<StoreRelation> {
    const stored = await this.call<StoreRelation | null>('add_relation', { relation: rel });
    return stored ?? rel;
  }

  /**
   * Relations of one object, by direction. Uses the per-object tools rather
   * than `find_relations` because those exist in every Grizabella release the
   * base has met (0.6.1 lacks `find_relations`).
   */
  async findRelations(query: RelationQuery): Promise<StoreRelation[]> {
    const objectId = query.sourceId ?? query.targetId;
    if (!objectId) throw new Error('findRelations needs a sourceId or a targetId.');
    const args: Record<string, unknown> = { object_id: objectId, type_name: query.objectType };
    if (query.relationType) args.relation_type_name = query.relationType;
    const tool = query.sourceId ? 'get_outgoing_relations' : 'get_incoming_relations';
    const relations = (await this.call<StoreRelation[] | null>(tool, args)) ?? [];
    return query.limit !== undefined ? relations.slice(0, query.limit) : relations;
  }

  async findSimilar(embeddingName: string, queryText: string, limit: number): Promise<StoreObject[]> {
    const args: Record<string, unknown> = {
      embedding_definition_name: embeddingName,
      query_text: queryText,
      limit,
    };
    return (await this.call<StoreObject[] | null>('find_similar_by_embedding', { args })) ?? [];
  }
}

/**
 * FastMCP puts a typed return in `structuredContent` — an object as-is, a
 * scalar or list wrapped as `{ result }` — and mirrors it as JSON text in
 * `content`. Take whichever is there.
 */
function unwrap(result: ToolResult): unknown {
  const sc = result.structuredContent;
  if (sc !== undefined && sc !== null) {
    if (typeof sc === 'object' && !Array.isArray(sc)) {
      const keys = Object.keys(sc as Record<string, unknown>);
      if (keys.length === 1 && keys[0] === 'result') return (sc as { result: unknown }).result;
    }
    return sc;
  }
  const text = textOf(result);
  if (!text) return null;
  try {
    return JSON.parse(text);
  } catch {
    return text;
  }
}

function textOf(result: ToolResult): string {
  return (result.content ?? [])
    .filter((c) => c.type === 'text' && typeof c.text === 'string')
    .map((c) => c.text as string)
    .join('\n')
    .trim();
}

function isTransportFailure(err: unknown): boolean {
  const message = err instanceof Error ? err.message : String(err);
  return /not connected|closed|EPIPE|ECONNRESET|transport/i.test(message);
}

/** `<db>.engine.lock`, beside the database folder: who runs the engine on it. */
export function engineLockPath(dbPath: string): string {
  const resolved = path.resolve(dbPath);
  return path.join(path.dirname(resolved), `${path.basename(resolved)}.engine.lock`);
}

interface EngineLockHolder extends LockHolder {
  token: string;
  at: string;
}

/**
 * Take the database's engine lock, or throw naming the process that holds
 * it. A lock whose process is gone, or one an earlier client of this process
 * left, is taken over.
 */
function acquireEngineLock(file: string, token: string): void {
  const result = takeLockFile<EngineLockHolder>(
    file,
    { pid: process.pid, token, at: new Date().toISOString() },
    (held) => !processIsAlive(held.pid),
  );
  if (result.taken) return;
  throw new Error(
    `Another process (pid ${result.holder?.pid ?? 'unknown'}) runs the knowledge engine on this database, and two ` +
    `engines on one database corrupt it. If that process is not a Syndatis server, delete ${file}.`,
  );
}

/** Give the lock up, if it is still the one `token` took. */
function releaseEngineLock(file: string, token: string): void {
  releaseLockFile<EngineLockHolder>(file, (held) => held.token === token);
}

function filterEnv(env: NodeJS.ProcessEnv): Record<string, string> {
  const out: Record<string, string> = {};
  for (const [k, v] of Object.entries(env)) if (typeof v === 'string') out[k] = v;
  return out;
}

function defaultStderrLogger(line: string): void {
  if (process.env.SYNDATIS_DEBUG_KB === '1' || process.env.SYNDATIS_DEBUG_MCP === '1') {
    console.error(`[grizabella] ${line}`);
  }
}
