import * as fs from 'fs'; // Added for synchronous file operations
import * as fsPromises from 'fs/promises';
import * as os from 'os';
import * as _path from 'path';

import { Client as MCPClient } from "@modelcontextprotocol/sdk/client/index.js";
import { StdioClientTransport } from "@modelcontextprotocol/sdk/client/stdio.js";
import { LoggingMessageNotificationSchema } from "@modelcontextprotocol/sdk/types.js";

import { getAbilityRegistry } from '../abilities/AbilityRegistry.js';
import { childProcessOf, reapChild, withParentDeathSignal } from "../lib/child-reaper.js";
import {
  connectRemote,
  isSessionGone,
  MCP_STDIO_MAX_MESSAGE_BYTES,
  redactUrl,
  terminateRemoteSession,
  transportKindOf,
  type McpTransportKind,
} from '../lib/mcp-transport.js';
import { startPythonSandboxIPCProxy } from '../lib/mcp_extra_ipc.js';
import { getToolAbortSignal, toolAbortReason } from '../lib/tool-abort.js';
import { FileService } from '../services/FileService.js';
import type { AbilityMapping } from '../types/ability.js';

import { Tool, ToolExecutionResult, MessageImage } from './LLMExecutor.js';

/**
 * Convert a raw MCP `CallToolResult` into the value a tool executor
 * hands back. The result's `content` is a heterogeneous block array —
 * `{type:'text',text}` and `{type:'image',data,mimeType}` (base64). When
 * it carries image blocks (e.g. a Playwright screenshot), return the
 * structured {@link ToolExecutionResult} so the executor can forward the
 * images to the model as real vision content instead of a useless
 * base64 string. Text-only / non-content results keep the prior
 * behaviour exactly (the whole result is JSON-stringified) so nothing
 * changes for the hundreds of text-returning MCP tools.
 */
export function mcpResultToToolOutput(result: unknown): string | ToolExecutionResult {
  const content = (result as { content?: unknown })?.content;
  if (Array.isArray(content)) {
    const images: MessageImage[] = [];
    for (const block of content) {
      if (block && typeof block === 'object' && (block as { type?: unknown }).type === 'image') {
        const data = (block as { data?: unknown }).data;
        if (typeof data === 'string' && data.length > 0) {
          const mime = (block as { mimeType?: unknown }).mimeType;
          images.push({ data, mimeType: typeof mime === 'string' && mime ? mime : 'image/png' });
        }
      }
    }
    if (images.length > 0) {
      const text = content
        .filter((b): b is { type: 'text'; text: string } =>
          !!b && typeof b === 'object' && (b as { type?: unknown }).type === 'text' && typeof (b as { text?: unknown }).text === 'string')
        .map(b => b.text)
        .join('\n');
      return { content: text || `[${images.length} image(s) returned by the tool]`, images };
    }
  }
  return JSON.stringify(result);
}

/**
 * Diagnostic logger. Stays silent unless `SYNDATIS_DEBUG_MCP=1` so
 * day-to-day workflow runs don't drown the user's terminal in MCP
 * connection / tool-listing noise. `console.error` / `console.warn`
 * call sites are left intact — those signal real problems.
 */
function mcpDebug(...args: unknown[]): void {
  if (process.env.SYNDATIS_DEBUG_MCP === '1') {
    console.log(...args);
  }
}

/** An interrupted call, said as such: the SDK reports a cancel as a timeout. Not logged — it is not a failure. */
function interruptedError(serverName: string, toolName: string, signal: AbortSignal, cause: unknown): Error {
  const error = new Error(`MCP tool "${toolName}" on server "${serverName}" was interrupted: ${toolAbortReason(signal)}`);
  (error as { cause?: unknown }).cause = cause;
  return error;
}

/** Minimal parent environment inherited by stdio children. Secrets must be opted in per server. */
function safeInheritedEnvironment(): Record<string, string> {
  const names = [
    'HOME', 'LOGNAME', 'PATH', 'SHELL', 'TERM', 'USER',
    'SystemRoot', 'ComSpec', 'PATHEXT', 'WINDIR', 'TEMP', 'TMP',
  ];
  const env: Record<string, string> = {};
  for (const name of names) {
    const value = process.env[name];
    if (value !== undefined) env[name] = value;
  }
  return env;
}

/**
 * Match a tool name against one of the entries in an ability's
 * tool-name list (the value array in mcp.json's `abilities` map).
 *
 * A `*` in the pattern matches any sequence (including empty). All
 * other characters are matched literally — the pattern is NOT a full
 * regex, just `*` as a wildcard, which is what every other tool /
 * shell glob convention does. Implemented by escaping non-`*`
 * characters before splicing in `.*`, so a `(`, `+`, or `.` in a
 * tool name doesn't accidentally turn into a regex metachar.
 *
 * Exported for unit tests; the runtime use site is `buildToolMap`.
 */
export function toolMatchesPattern(toolName: string, pattern: string): boolean {
  if (pattern === '*') return true;
  if (!pattern.includes('*')) return pattern === toolName;
  // Translate glob → regex: escape regex metachars except `*`, then
  // replace `*` with `.*`. Anchored on both sides so `"foo_*"`
  // doesn't accidentally match `prefix_foo_bar`.
  const escaped = pattern.replace(/[.+?^${}()|[\]\\]/g, '\\$&').replace(/\*/g, '.*');
  return new RegExp(`^${escaped}$`).test(toolName);
}

/**
 * Returns true when the tool name matches any entry in the pattern
 * list, OR when the list is empty (legacy "all tools" sentinel). The
 * union semantics let workflows write things like
 * `["clear", "browser_*"]` to grant the ability to the special-case
 * tool plus the entire prefix family.
 */
export function toolMatchesAnyPattern(toolName: string, patterns: string[]): boolean {
  if (patterns.length === 0) return true;
  return patterns.some((p) => toolMatchesPattern(toolName, p));
}

/**
 * One entry of mcp.json. `type` picks the transport: `stdio` (the default)
 * spawns `command` with `args` and `env`; `http` (Streamable HTTP, alias
 * `streamable-http`) and `sse` (the 2024 HTTP+SSE protocol) connect to
 * `url`, sending `headers` with every request. `${VAR}` in `url` and
 * `headers` expands from the environment, so a token need not be written
 * into the file. See `lib/mcp-transport.ts`.
 */
export interface MCPServerConfig {
  name: string;
  type?: 'stdio' | 'http' | 'sse' | 'streamable-http';
  command?: string;
  args?: string[];
  env?: Record<string, string>;
  url?: string;
  headers?: Record<string, string>;
  abilities?: Record<string, string[]>; // Abilities provided by this server: { "ability:name": ["tool1", "tool2"] }
}

export interface MCPConfig {
  servers: MCPServerConfig[];
}

export class MCPClientWrapper {
  private clients: Map<string, MCPClient> = new Map();
  private toolMap: Map<string, Tool[]> = new Map();
  private pythonSandboxProxyTools = new Set<string>();
  private serverNamesFilter: string[] | undefined;
  /** Why a configured server has no client, for callers that must say so. */
  private connectErrors: Map<string, string> = new Map();
  /** The protocol each connected server speaks (an `http` entry may have fallen back to `sse`). */
  private transportKinds: Map<string, McpTransportKind> = new Map();
  /** Remote entries, kept to reconnect a session the server dropped. */
  private remoteConfigs: Map<string, MCPServerConfig> = new Map();
  /** A reconnect in flight per server, shared by every call that found the session gone. */
  private reconnecting: Map<string, Promise<MCPClient | undefined>> = new Map();
  /** Tool calls in flight per client. */
  private inFlight: Map<MCPClient, number> = new Map();
  /** Replaced clients waiting for their in-flight calls to settle before they are closed. */
  private retiring: Map<MCPClient, string> = new Map();
  /** Closes started outside close() (a replaced client), which close() waits for. */
  private closing: Set<Promise<void>> = new Set();
  /** Set by close(): a reconnect that lands afterwards closes its client instead of installing it. */
  private closed = false;

  constructor(serverNamesFilter?: string[]) {
    this.serverNamesFilter = serverNamesFilter;
  }

  /**
   * Initializes MCP clients based on the mcp.json config file in
   * `~/.synagent`. If the file is missing or fails to parse, the
   * wrapper ends up with no clients (prior behaviour).
   */
  public async initializeClients(
    additionalEnv?: Record<string, string>,
    additionalEnvByServer?: Record<string, Record<string, string>>,
  ): Promise<void> {
    const configPathToUse = _path.join(FileService.getSynagentDir(), 'mcp.json');

    let config: MCPConfig;
    try {
      const configFileContent = fs.readFileSync(configPathToUse, 'utf-8');
      config = JSON.parse(configFileContent);
    } catch (error) {
      console.error(`Error reading or parsing mcp.json at ${configPathToUse}:`, error);
      return;
    }

    await this.initializeClientsFromConfig(config, additionalEnv, additionalEnvByServer);
  }

  /**
   * Initialize MCP clients directly from an inline `MCPConfig` object,
   * bypassing `~/.synagent/mcp.json`. Designed for tests that need a
   * self-contained MCP setup — pass only the servers the test requires
   * so it does not depend on whatever happens to be in the user's
   * global mcp.json.
   *
   * The server-names filter passed to the constructor is still
   * honoured; pass `undefined` to that to let all inline servers
   * through.
   */
  public async initializeClientsFromConfig(
    config: MCPConfig,
    additionalEnv?: Record<string, string>,
    additionalEnvByServer?: Record<string, Record<string, string>>,
  ): Promise<void> {
    this.closed = false;
    for (const serverConfig of config.servers) {
      if (this.serverNamesFilter !== undefined && !this.serverNamesFilter.includes(serverConfig.name)) {
        continue;
      }
      await this.connectServer(serverConfig, {
        ...additionalEnv,
        ...additionalEnvByServer?.[serverConfig.name],
      });
    }
  }

  /**
   * Connect and register a single MCP server. Used by both
   * file-based and inline initialization paths.
   */
  private async connectServer(
    serverConfig: MCPServerConfig,
    additionalEnv?: Record<string, string>,
  ): Promise<void> {
    const finalEnv: Record<string, string> = safeInheritedEnvironment();

    if (serverConfig.env) {
      Object.assign(finalEnv, serverConfig.env);
    }
    if (additionalEnv) {
      Object.assign(finalEnv, additionalEnv);
    }

    this.connectErrors.delete(serverConfig.name);
    const kind = transportKindOf(serverConfig.type);
    if (kind === null) {
      this.recordConnectError(serverConfig.name, `unsupported MCP transport '${String(serverConfig.type)}'`);
      return;
    }
    if (kind !== 'stdio') {
      await this.connectRemoteServer(serverConfig, kind);
      return;
    }
    if (!serverConfig.command) {
      this.recordConnectError(serverConfig.name, 'a stdio server needs a command');
      return;
    }

    try {
      const resolvedCommand = serverConfig.command;
      const resolvedArgs = [...(serverConfig.args || [])];

      Object.keys(finalEnv).forEach(key => {
        if (finalEnv[key] === undefined) {
          delete finalEnv[key];
        }
      });

      // `stderr: 'pipe'` keeps the child's diagnostic output OUT of the
      // parent's terminal (the default `'inherit'` floods our TUI with
      // every MCP server's startup banner / log lines). We attach our
      // own listener below so the output is still available — gated by
      // SYNDATIS_DEBUG_MCP=1 — for actual debugging.
      // Tie the child's life to ours at the kernel level where we can, so a
      // SIGKILLed parent (OOM killer) does not leave MCP servers running.
      const launch = withParentDeathSignal(resolvedCommand, resolvedArgs);
      const transport = new StdioClientTransport({
        command: launch.command,
        args: launch.args,
        env: finalEnv,
        stderr: 'pipe',
        maxBufferSize: MCP_STDIO_MAX_MESSAGE_BYTES,
      });
      // Forward each line to the gated debug logger so users opting into
      // SYNDATIS_DEBUG_MCP can still see what every server is saying.
      const stderrStream = (transport as unknown as { stderr?: NodeJS.ReadableStream }).stderr;
      if (stderrStream) {
        let leftover = '';
        stderrStream.on('data', (chunk: Buffer | string) => {
          const text = leftover + (typeof chunk === 'string' ? chunk : chunk.toString('utf8'));
          const lines = text.split('\n');
          leftover = lines.pop() ?? '';
          for (const line of lines) {
            if (line.length > 0) mcpDebug(`[${serverConfig.name} stderr]`, line);
          }
        });
        stderrStream.on('end', () => {
          if (leftover.length > 0) mcpDebug(`[${serverConfig.name} stderr]`, leftover);
        });
      }

      const client = this.newClient(serverConfig.name);

      try {
        mcpDebug('Awaiting client connect for ' + serverConfig.name);
        await client.connect(transport);
      } catch (connectError) {
        this.recordConnectError(
          serverConfig.name,
          connectError instanceof Error ? connectError.message : String(connectError),
        );
        // A child that started but failed the handshake is still running.
        await this.closeClient(serverConfig.name, client);
        return;
      }
      await this.registerConnected(serverConfig, client, 'stdio');
    } catch (error) {
      this.recordConnectError(serverConfig.name, error instanceof Error ? error.message : String(error));
    }
  }

  private newClient(serverName: string): MCPClient {
    const client = new MCPClient({
      name: 'mcp-client-wrapper',
      version: '1.0.0',
    });
    // No `onerror` yet: a failed connect rejects with the reason, which is
    // recorded as one clean line; the SDK's hook would print the raw error
    // object beside it. It is attached once the server is connected.
    client.setNotificationHandler(LoggingMessageNotificationSchema, (notification) => {
      mcpDebug(`[${serverName} log]:`, notification.params.data);
    });
    return client;
  }

  private recordConnectError(serverName: string, message: string): void {
    this.connectErrors.set(serverName, message);
    console.error(`Failed to connect to MCP server ${serverName}: ${message}`);
  }

  /** Connect an `http` / `sse` entry. Errors are recorded, never thrown: one bad server must not stop the rest. */
  private async connectRemoteServer(serverConfig: MCPServerConfig, kind: 'http' | 'sse'): Promise<void> {
    if (!serverConfig.url) {
      this.recordConnectError(serverConfig.name, `an ${kind} server needs a url`);
      return;
    }
    let connected: Awaited<ReturnType<typeof connectRemote>>;
    try {
      connected = await connectRemote(
        { name: serverConfig.name, kind, url: serverConfig.url, headers: serverConfig.headers },
        () => this.newClient(serverConfig.name),
      );
    } catch (error) {
      this.recordConnectError(serverConfig.name, error instanceof Error ? error.message : String(error));
      return;
    }
    if (connected.kind !== kind) {
      console.warn(
        `MCP server ${serverConfig.name} at ${redactUrl(serverConfig.url)} has no Streamable HTTP endpoint; connected over SSE instead. ` +
          `Set "type": "sse" to skip the probe.`,
      );
    }
    this.remoteConfigs.set(serverConfig.name, serverConfig);
    await this.registerConnected(serverConfig, connected.client, connected.kind);
  }

  /** List a freshly connected server's tools and register it; a server whose tools cannot be listed is dropped. */
  private async registerConnected(
    serverConfig: MCPServerConfig,
    client: MCPClient,
    kind: McpTransportKind,
  ): Promise<void> {
    this.clients.set(serverConfig.name, client);
    this.transportKinds.set(serverConfig.name, kind);
    this.attachErrorLog(serverConfig.name, client);
    try {
      mcpDebug('Listing tools...');
      const toolsList = await client.listTools();
      this.buildToolMap(serverConfig.name, toolsList.tools as unknown as Tool[], serverConfig.abilities || {});
    } catch (toolsError) {
      this.recordConnectError(
        serverConfig.name,
        `connected, but listing its tools failed: ${toolsError instanceof Error ? toolsError.message : String(toolsError)}`,
      );
      this.clients.delete(serverConfig.name);
      this.transportKinds.delete(serverConfig.name);
      this.remoteConfigs.delete(serverConfig.name);
      await this.closeClient(serverConfig.name, client);
    }
  }

  /** Why `serverName` has no client, when connecting it failed. */
  public getConnectionError(serverName: string): string | undefined {
    return this.connectErrors.get(serverName);
  }

  /** The protocol a connected server speaks; `undefined` when it is not connected. */
  public getTransportKind(serverName: string): McpTransportKind | undefined {
    return this.transportKinds.get(serverName);
  }

 /**
   * Builds the tool map from the list of tools and registers abilities.
   * @param serverName The name of the server.
   * @param toolsList The list of tools from client.listTools().
   * @param abilitiesMap The abilities configuration from mcp.json: { "ability:name": ["tool1", "tool2"] }
   */
  private buildToolMap(serverName: string, toolsList: Tool[], abilitiesMap: Record<string, string[]>): void {
    const tools: Tool[] = [];
    const registry = getAbilityRegistry();

    // Convert abilities map to AbilityMapping[] format for registration
    const abilityMappings: AbilityMapping[] = [];
    for (const [ability, toolNames] of Object.entries(abilitiesMap)) {
      abilityMappings.push({
        ability,
        tools: toolNames,
      });
    }

    // Register server-level abilities with the registry
    registry.registerServerAbilities(serverName, abilityMappings);

    // Iterate directly over the toolsList array
    for (const toolInfo of toolsList) {
      const parameters: Tool['parameters'] = [];

      // Access inputSchema and properties based on user provided structure
      if ((toolInfo as any).inputSchema && (toolInfo as any).inputSchema.properties) {
        const requiredParams = (toolInfo as any).inputSchema.required || [];

        for (const propName in (toolInfo as any).inputSchema.properties) {
          if (Object.prototype.hasOwnProperty.call((toolInfo as any).inputSchema.properties, propName)) {
            const prop = (toolInfo as any).inputSchema.properties[propName];
            parameters.push({
              name: propName,
              type: prop.type,
              description: prop.description,
              required: requiredParams.includes(propName),
            });
          }
        }
      }

      const executor = async (params: Record<string, unknown>): Promise<string | ToolExecutionResult> => {
        const result = await this.executeTool(serverName, toolInfo.name, params, { signal: getToolAbortSignal() });
        // Preserve image blocks (e.g. Playwright screenshots) as vision
        // content instead of stringifying them into an unreadable base64
        // blob; text-only results are JSON-stringified exactly as before.
        return mcpResultToToolOutput(result);
      };

      const tool: Tool = {
        name: toolInfo.name,
        description: toolInfo.description,
        parameters: parameters,
        executor: executor,
      };

      tools.push(tool);

      // Determine which abilities this specific tool has.
      //
      // Matching rules for the `abilities` map in mcp.json:
      //   • `[]` (empty array)           → every tool on this server
      //                                    has the ability (legacy
      //                                    "all" sentinel, kept for
      //                                    back-compat).
      //   • `["*"]`                      → also matches every tool;
      //                                    explicit alias for the
      //                                    empty-list shorthand.
      //   • `["foo", "bar"]`             → exact-name match.
      //   • `["browser_*"]`              → glob prefix match (`*`
      //                                    matches any sequence,
      //                                    including empty). Useful
      //                                    for verbose servers
      //                                    (Playwright, smartsheet,
      //                                    etc.) where naming a
      //                                    common prefix is much
      //                                    less effort than
      //                                    enumerating every tool.
      //   • Mixed entries — `["click", "browser_*"]` — work as the
      //     union of every entry's match.
      const toolAbilities: string[] = [];
      for (const [ability, toolNames] of Object.entries(abilitiesMap)) {
        if (toolMatchesAnyPattern(toolInfo.name, toolNames)) {
          toolAbilities.push(ability);
        }
      }

      // Register the tool with its abilities
      registry.registerTool(tool, serverName, toolAbilities);
    }

    this.toolMap.set(serverName, tools);
    mcpDebug(`Tool map built for server: ${serverName} with ${tools.length} tools.`);
    mcpDebug(`Registered abilities for server: ${JSON.stringify(abilityMappings)}`);
  }

  /**
   * Gets the tool map for a specific server.
   * @param serverName The name of the server.
   * @returns An array of Tools for the server, or undefined if the server is not found.
   */
  public getToolsForServer(serverName: string): Tool[] | undefined {
    return this.toolMap.get(serverName);
  }

  /**
   * Gets all initialized MCP clients.
   * @returns A Map of server names to MCPClient instances.
   */
  public getClients(): Map<string, MCPClient> {
    return this.clients;
  }

  /** Exact server/tool pairs written into the sandbox's generated tool manifest. */
  public canProxyToolToPythonSandbox(serverName: string, toolName: string): boolean {
    return this.pythonSandboxProxyTools.has(JSON.stringify([serverName, toolName]));
  }

  // Method to execute a tool using the new SDK's callTool method.
  //
  // The MCP SDK's default request timeout is 60s. Tools that drive a
  // language server (e.g. Serena's `find_symbol`/`read_file` while
  // clangd is indexing a large project) or an LLM probe can exceed that
  // on first use, so we bump the per-call timeout to 5 minutes and let
  // progress notifications reset the clock. Callers can override
  // `SYNDATIS_MCP_TIMEOUT_MS` for slower environments.
  //
  // `signal` is the calling tool call's (lib/tool-abort): an interrupt
  // cancels the request (the SDK sends `notifications/cancelled`) instead of
  // waiting up to that timeout for a result nobody will read.
  public async executeTool(
    serverName: string,
    toolName: string,
    args: Record<string, unknown>,
    options: { signal?: AbortSignal } = {},
  ): Promise<unknown> {
    const { signal } = options;
    const client = this.clients.get(serverName);
    if (!client) {
      const reason = this.connectErrors.get(serverName);
      throw new Error(`Client not found for server: ${serverName}${reason ? ` (${reason})` : ''}`);
    }

    const envTimeout = Number.parseInt(process.env.SYNDATIS_MCP_TIMEOUT_MS ?? '', 10);
    const timeout = Number.isFinite(envTimeout) && envTimeout > 0 ? envTimeout : 300_000;

    const call = (c: MCPClient) =>
      this.track(c, c.callTool({ name: toolName, arguments: args }, undefined, { timeout, resetTimeoutOnProgress: true, signal }));
    try {
      return await call(client);
    } catch (error) {
      if (signal?.aborted) throw interruptedError(serverName, toolName, signal, error);
      // A remote server that restarted, or dropped an idle session, answers
      // the next call with "session not found" (404), and a closed event
      // stream leaves the client with no transport. In both cases the call
      // never ran, so reconnecting and sending it again cannot repeat a side
      // effect. Anything else is the tool's own failure and is not retried.
      if (this.remoteConfigs.has(serverName) && isSessionGone(error)) {
        const fresh = await this.reconnectRemote(serverName, client);
        if (!fresh) {
          const reason = this.closed ? 'the MCP client was closed' : (this.connectErrors.get(serverName) ?? 'no reason recorded');
          const failed = new Error(`MCP server ${serverName}: the session was gone and reconnecting failed: ${reason}`);
          (failed as { cause?: unknown }).cause = error;
          console.error(`Error executing tool "${toolName}" on server "${serverName}":`, failed.message);
          throw failed;
        }
        try {
          return await call(fresh);
        } catch (retryError) {
          if (signal?.aborted) throw interruptedError(serverName, toolName, signal, retryError);
          console.error(`Error executing tool "${toolName}" on server "${serverName}" after reconnecting:`, retryError);
          throw retryError;
        }
      }
      console.error(`Error executing tool "${toolName}" on server "${serverName}":`, error);
      throw error; // Re-throw the error after logging
    }
  } // End of executeTool method

  /**
   * Replace a remote server's client with a newly connected one; `undefined`
   * when that fails too. Parallel calls that all found the session gone share
   * one reconnect, and a call that failed on a client already replaced just
   * uses the replacement: each doing its own would leak every client but one.
   */
  private reconnectRemote(serverName: string, failed: MCPClient): Promise<MCPClient | undefined> {
    const inFlight = this.reconnecting.get(serverName);
    if (inFlight) return inFlight;
    const current = this.clients.get(serverName);
    if (current && current !== failed) return Promise.resolve(current);
    const attempt = this.doReconnect(serverName).finally(() => this.reconnecting.delete(serverName));
    this.reconnecting.set(serverName, attempt);
    return attempt;
  }

  /**
   * Connect a replacement, install it, and only then retire the old client.
   * Retiring first left the old client in `clients` while it was being
   * closed, so a call starting in that window was sent on it and aborted
   * with "Connection closed" — not retried, because that error does not say
   * whether the call ran.
   *
   * A failed reconnect keeps the old client installed: its next call finds
   * the session gone again and retries the reconnect, so a server that was
   * only restarting comes back. Removing it left "Client not found" for the
   * rest of the session.
   */
  private async doReconnect(serverName: string): Promise<MCPClient | undefined> {
    const config = this.remoteConfigs.get(serverName);
    // The kind that last connected: an `http` entry that fell back to SSE
    // will not grow a Streamable HTTP endpoint in the meantime.
    const kind = this.transportKinds.get(serverName);
    if (this.closed || !config || (kind !== 'http' && kind !== 'sse')) return undefined;
    let connected: Awaited<ReturnType<typeof connectRemote>>;
    try {
      connected = await connectRemote(
        { name: serverName, kind, url: config.url!, headers: config.headers },
        () => this.newClient(serverName),
      );
    } catch (error) {
      this.recordConnectError(serverName, error instanceof Error ? error.message : String(error));
      return undefined;
    }
    if (this.closed) {
      // close() ran while this was connecting and has already drained the maps.
      await this.closeClient(serverName, connected.client);
      return undefined;
    }
    const old = this.clients.get(serverName);
    this.clients.set(serverName, connected.client);
    this.transportKinds.set(serverName, connected.kind);
    this.connectErrors.delete(serverName);
    this.attachErrorLog(serverName, connected.client);
    console.warn(`MCP server ${serverName}: session was gone; reconnected.`);
    if (old && old !== connected.client) this.retire(serverName, old);
    return connected.client;
  }

  /**
   * Prepares the environment for the Python Sandbox IPC proxy.
   * Creates a temporary directory, an empty external_tools.json,
   * and starts the IPC proxy.
   * @returns A promise that resolves to an object containing the IPC port,
   *          the path to external_tools.json, a function to stop the IPC proxy,
   *          and a function to clean up temporary resources.
   */
  public async preparePythonSandboxProxyEnvironment(): Promise<{
    ipcPort: number;
    ipcToken: string;
    externalToolsJsonPath: string;
    stopIPCProxy: () => Promise<void>;
    cleanupTemporaryResources: () => Promise<void>;
  }> {
    // Create a unique temporary directory
    const uniqueSuffix = `${Date.now()}-${Math.random().toString(36).substring(2, 15)}`;
    const tempDirPath = _path.join(os.tmpdir(), `python-sandbox-ipc-${uniqueSuffix}`);
    await fsPromises.mkdir(tempDirPath, { recursive: true });

    // Define the path for external_tools.json
    const externalToolsJsonPath = _path.join(tempDirPath, 'external_tools.json');

    // Asynchronously write an empty JSON array to external_tools.json
    await fsPromises.writeFile(externalToolsJsonPath, JSON.stringify([]));

    // Start the Python Sandbox IPC Proxy
    const { ipcPort, ipcToken, stop: stopIPCProxy } = await startPythonSandboxIPCProxy(this);

    // Define an asynchronous cleanup function
    const cleanupTemporaryResources = async (): Promise<void> => {
      try {
        await fsPromises.unlink(externalToolsJsonPath);
      } catch (error) {
        console.error(`Error deleting external_tools.json at ${externalToolsJsonPath}:`, error);
        // Continue to attempt to remove the directory
      }
      try {
        await fsPromises.rm(tempDirPath, { recursive: true, force: true });
      } catch (error) {
        console.error(`Error deleting temporary directory ${tempDirPath}:`, error);
      }
    };

    return {
      ipcPort,
      ipcToken,
      externalToolsJsonPath,
      stopIPCProxy,
      cleanupTemporaryResources,
    };
  }

/**
   * Finalizes the external tools configuration for the Python Sandbox.
   * It gathers tool definitions from specified MCP servers and writes them
   * to a JSON file.
   * @param externalToolsJsonPath The path to the external_tools.json file.
   * @param targetServerNames An array of server names whose tools should be included.
   * @returns A promise that resolves when the operation is complete.
   */
  public async finalizeExternalToolsConfigForPythonSandbox(
    externalToolsJsonPath: string,
    targetServerNames: string[],
    allowedToolNames?: string[] // New optional parameter
  ): Promise<void> {
    mcpDebug(`[MCPClientWrapper.finalizeExternalToolsConfigForPythonSandbox] Called with:`);
    mcpDebug(`  externalToolsJsonPath: ${externalToolsJsonPath}`);
    mcpDebug(`  targetServerNames: ${JSON.stringify(targetServerNames)}`);
    mcpDebug(`  allowedToolNames: ${JSON.stringify(allowedToolNames)}`);

    const finalToolDefinitions: Partial<Tool>[] = [];
    const proxyTools = new Set<string>();

    for (const serverName of targetServerNames) {
      mcpDebug(`[MCPClientWrapper.finalizeExternalToolsConfigForPythonSandbox] Processing server: ${serverName}`);
      const initialToolsForServer = this.getToolsForServer(serverName);
      mcpDebug(`  Initial tools from getToolsForServer('${serverName}'): ${initialToolsForServer ? initialToolsForServer.length : 'undefined'} tools`);
      if (initialToolsForServer) {
        mcpDebug(`    Tool names: ${initialToolsForServer.map(t => t.name).join(', ')}`);
      }

      let toolsForThisServer = initialToolsForServer;

      if (toolsForThisServer) {
        // Filter tools if allowedToolNames is provided and has entries
        if (allowedToolNames && allowedToolNames.length > 0) {
          mcpDebug(`  Applying allowedToolNames filter: ${JSON.stringify(allowedToolNames)}`);
          toolsForThisServer = toolsForThisServer.filter(tool => allowedToolNames.includes(tool.name));
          mcpDebug(`    Tools after filtering: ${toolsForThisServer.length} tools`);
          if (toolsForThisServer.length > 0) {
            mcpDebug(`      Filtered tool names: ${toolsForThisServer.map(t => t.name).join(', ')}`);
          }
        } else {
          mcpDebug(`  No allowedToolNames filter applied or allowedToolNames is empty.`);
        }

        const formattedTools = toolsForThisServer.map(tool => ({
          name: tool.name,
          description: tool.description,
          parameters: tool.parameters, // Assuming parameters is already in the desired format
          serverName: serverName, // Include serverName for context in the JSON
        }));
        mcpDebug(`    Formatted ${formattedTools.length} tools for server ${serverName}.`);
        finalToolDefinitions.push(...formattedTools);
        for (const tool of toolsForThisServer) {
          proxyTools.add(JSON.stringify([serverName, tool.name]));
        }
      } else {
        mcpDebug(`  No tools found or returned for server: ${serverName}`);
      }
    }
    mcpDebug(`[MCPClientWrapper.finalizeExternalToolsConfigForPythonSandbox] finalToolDefinitions before stringify: ${JSON.stringify(finalToolDefinitions, null, 2)}`);

    try {
      const jsonData = JSON.stringify(finalToolDefinitions, null, 2);
      await fsPromises.writeFile(externalToolsJsonPath, jsonData);
      this.pythonSandboxProxyTools = proxyTools;
      mcpDebug(`Final tool definitions written to ${externalToolsJsonPath}:`);
      mcpDebug(jsonData);
    } catch (error) {
      console.error(`Error writing final tool definitions to ${externalToolsJsonPath}:`, error);
      throw error; // Re-throw the error to indicate failure
    }
  }
  public async close(): Promise<void> {
    this.closed = true;
    // A reconnect still connecting closes its own client once it sees `closed`.
    await Promise.allSettled([...this.reconnecting.values()]);
    for (const [serverName, client] of this.clients.entries()) {
      await this.closeClient(serverName, client);
    }
    for (const [client, serverName] of this.retiring) {
      await this.closeClient(serverName, client);
    }
    await Promise.allSettled([...this.closing]);
    this.retiring.clear();
    this.inFlight.clear();

    this.clients.clear();
    this.toolMap.clear();
    this.transportKinds.clear();
    this.remoteConfigs.clear();
    this.pythonSandboxProxyTools.clear();
  }

  /** Count a call against its client, and close a retired client once its last call settles. */
  private track<T>(client: MCPClient, pending: Promise<T>): Promise<T> {
    this.inFlight.set(client, (this.inFlight.get(client) ?? 0) + 1);
    return pending.finally(() => {
      const left = (this.inFlight.get(client) ?? 1) - 1;
      if (left > 0) {
        this.inFlight.set(client, left);
        return;
      }
      this.inFlight.delete(client);
      const name = this.retiring.get(client);
      if (name !== undefined) {
        this.retiring.delete(client);
        this.closeInBackground(name, client);
      }
    });
  }

  /**
   * Take a replaced client out of service. Closing it at once would abort
   * the calls still in flight on it with "Connection closed" — an error that
   * cannot be told apart from a server dying mid-call, so it is never
   * retried. Left open, each of those calls gets the server's own "session
   * gone" answer, which is retried on the new client.
   */
  private retire(serverName: string, client: MCPClient): void {
    if ((this.inFlight.get(client) ?? 0) > 0) {
      this.retiring.set(client, serverName);
      return;
    }
    this.closeInBackground(serverName, client);
  }

  /**
   * Close a client no call can reach any more, without holding up the caller:
   * ending a session is a network round trip, and the call that triggered the
   * reconnect is waiting to be re-sent. close() waits for these.
   */
  private closeInBackground(serverName: string, client: MCPClient): void {
    const done = this.closeClient(serverName, client).finally(() => this.closing.delete(done));
    this.closing.add(done);
  }

  private attachErrorLog(serverName: string, client: MCPClient): void {
    client.onerror = (err) => {
      console.error(`Client error for ${serverName}:`, err instanceof Error ? err.message : err);
    };
  }

  private async closeClient(serverName: string, client: MCPClient): Promise<void> {
    // Closing aborts the transport's own streams; those aborts are expected
    // and not worth an error line each.
    client.onerror = undefined;
    try {
      const transport = client.transport;
      // Capture the child first: the SDK drops its handle once the process
      // exits, so reading it after close() can come back empty. A remote
      // transport has none; it gets its session ended instead.
      const child = childProcessOf(transport as StdioClientTransport | undefined);
      await terminateRemoteSession(transport);
      await client.close();
      // The previous version polled `proc.killed`, which reports only that a
      // signal was DELIVERED — it is true the moment kill() returns, so the
      // wait loop fell straight through and the SIGKILL escalation never ran.
      // reapChild waits on the actual `exit` event instead.
      await reapChild(child);
    } catch (error) {
      console.error(`Error closing client for server ${serverName}:`, error);
    }
  }
}
