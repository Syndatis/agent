import { createHmac } from "crypto";
import { promises as fsPromises } from "fs";
import * as fs from "fs";
import * as path from "path";

import { MCPClientWrapper, OpenAILLMExecutor, PersonaExecutorFactory } from "@syndatis-agent/core/classes";
import { initializeOpenTelemetry } from "@syndatis-agent/core/lib/LangfuseInstrumentation";
import { closeKnowledgeBase, FileService, RoundRobinHardwareQueue, setArtifactLinkProvider, setDeliverableLinkProvider, setDiskRootsSource, setHardwareQueueProvider, setSessionHistoryProvider } from "@syndatis-agent/core/services";
import type { ConnectionConfig } from "@syndatis-agent/core/types/connection";
import { registerHarnessProvider } from "@syndatis-agent/harness";
import cors from "cors";
import { configDotenv } from "dotenv";
import express from "express";
import { Database, open } from "sqlite";
import sqlite3 from "sqlite3";

import { AgentHandlerLoader } from "../core/AgentHandlerLoader.js";
import { WorkflowAgentHandler } from "../handlers/WorkflowAgentHandler.js";
import { requireAuth } from "../routes/auth.js";
import { createHealthRouter, todoHealth } from "../routes/healthRoutes.js";
import { mountRoutes } from "../routes/index.js";
import { stopAgentLogins } from "../services/agent/login.js";
import { ArtifactLinker } from "../services/ArtifactLinks.js";
import { ChatHistoryStore } from "../services/ChatHistoryStore.js";
import { setCodingDelegator } from "../services/coding/delegation.js";
import { DeliverableLinker } from "../services/DeliverableLinks.js";
import { DiskWatch, sessionManagerDiskRuns } from "../services/DiskWatch.js";
import { createKnowledgeConsolidation, type KnowledgeConsolidation } from "../services/KnowledgeConsolidation.js";
import { knowledgeMcpBridge } from "../services/KnowledgeMcpBridge.js";
import { resumeAfterRestart } from "../services/restart-resume.js";
import { ServerRestart, awaitRestartHandoff, workspaceRoot } from "../services/ServerRestart.js";
import { SessionHistoryService } from "../services/SessionHistoryService.js";
import { SessionStore } from "../services/SessionStore.js";
import { TodoService } from "../services/TodoService.js";
import { WorkflowManager } from "../services/WorkflowManager.js";
import { SessionManager } from "../sessions/SessionManager.js";

import { errorHandler } from "./errorHandler.js";
import { configureHttpSession } from "./httpSession.js";
import { LinguisticProcessor } from "./LinguisticProcessor.js";
import { createServerListener } from "./listener.js";
import { createCorsOriginPolicy, resolveServerHost, resolveSessionSecret, secretsEqual } from "./securityConfig.js";
import { mountStaticBundle } from "./staticBundle.js";

await awaitRestartHandoff(Number(process.env.PORT || 4040), resolveServerHost());
configDotenv();
initializeOpenTelemetry();

/**
 * This package's version, for /api/health. `../../../package.json` resolves
 * to packages/server from both layouts the entry point runs under:
 * `dist/src/server/main.js` and `src/server/main.ts` (tsx).
 */
function readOwnVersion(): string {
  try {
    const manifest = new URL("../../../package.json", import.meta.url);
    return JSON.parse(fs.readFileSync(manifest, "utf8")).version ?? "unknown";
  } catch {
    return "unknown";
  }
}

const app: express.Application = express();
const port = process.env.PORT || 4040;
const host = resolveServerHost();
const sessionSecret = resolveSessionSecret();

// Credentialed cross-origin requests are limited to the Tauri origins and
// explicitly configured deployments. Same-origin web clients need no CORS
// response header.
app.use(cors({
  origin: createCorsOriginPolicy(),
  credentials: true,
  allowedHeaders: ['Content-Type', 'x-api-key'],
}));
app.use(express.json({ limit: "50mb" }));
app.use(express.urlencoded({ limit: "50mb", extended: true }));

const httpSessionStore = configureHttpSession(app, { secret: sessionSecret });
app.use((_req, res, next) => {
  if (shuttingDown) res.status(503).json({ error: 'Server is restarting.' });
  else next();
});

declare global {
  // eslint-disable-next-line @typescript-eslint/no-namespace
  namespace Express {
    interface Request {
      agentHandlerLoader?: AgentHandlerLoader;
      linguisticProcessor?: LinguisticProcessor;
      db?: Database;
    }
  }
}

declare module "express-session" {
  interface SessionData {
    apiKey?: string;
    createdAt?: Date;
    activeAgent?: {
      agentId: string;
      instanceId: string;
    };
  }
}

// Declare WorkflowManager at module level to ensure it's a singleton and persists
let workflowManager: WorkflowManager;

// Module-level reference for graceful shutdown. Declared before
// initializeServer so it is in scope when that function runs — the
// previous declaration at the bottom of the file hit a TDZ ReferenceError
// during top-level module evaluation.
let _sessionManager: SessionManager | undefined;
let _handlerLoader: AgentHandlerLoader | undefined;
let _consolidation: KnowledgeConsolidation | undefined;
let _diskWatch: DiskWatch | undefined;
let _todoService: TodoService | undefined;
let _chatHistoryStore: ChatHistoryStore | undefined;
const restartSweep = new AbortController();
const restartController = new ServerRestart(async () => {
  shuttingDown = true;
  await closeServer();
});

export const initializeServer = async (
  dbPath?: string,
  connectionOverride?: ConnectionConfig,
): Promise<express.Application> => {
  const agentHandlerLoader = new AgentHandlerLoader();
  _handlerLoader = agentHandlerLoader;
  // Use the configuration directory for the agent handlers config
  const configDir = FileService.getSynagentDir();
  const configFile =
    process.env.AGENT_HANDLERS_CONFIG ||
    path.join(configDir, "agent-handlers.json");
  if (fs.existsSync(configFile)) {
    await agentHandlerLoader.loadHandlers(configFile);
  } else {
    console.warn(
      `[server] Agent handlers config not found at ${configFile} — continuing without external handlers. ` +
      `Create the file or set AGENT_HANDLERS_CONFIG to silence this warning.`,
    );
  }

  let linguisticProcessor: LinguisticProcessor;
   let connectionConfig: any;
   try {
     const configPath = path.join(
       FileService.getSynagentDir(),
       "llm_config.json"
     );
     const configData = await fsPromises.readFile(configPath, "utf-8");
     connectionConfig = JSON.parse(configData);
     const mcpWrapper = new MCPClientWrapper(connectionConfig.mcpServers ?? []);
     await mcpWrapper.initializeClients();
     const lpLLMExecutor = await PersonaExecutorFactory.createExecutor(
       connectionConfig,
       mcpWrapper
     );
     linguisticProcessor = new LinguisticProcessor(lpLLMExecutor);
   } catch (error) {
      console.warn(
        "Failed to load llm_config.json for Linguistic Processor, falling back. Error:",
        error
      );
      // Fallback: talk to a local LMStudio via its OpenAI-compatible endpoint.
      const lpLLMExecutor = new OpenAILLMExecutor('http://127.0.0.1:1234/v1', 'lm-studio');
      linguisticProcessor = new LinguisticProcessor(lpLLMExecutor);
      // Use a fallback connection config for the workflow manager
      connectionConfig = {
        provider: "openai",
        apiKey: "",
        model: "gpt-4o",
      };
    }

    // Register the harness provider with core so workflows can invoke
    // harness service nodes (build, lint, find_files, …) via
    // { type: 'harness', tool, args } providers. Idempotent.
    registerHarnessProvider();

    // Boot the native plugin loader up-front so workflows that start
    // right after server-ready see the built-in file-system / shell-exec
    // / web-access tools in the AbilityRegistry. Without an awaited
    // load, SessionManager's fire-and-forget initialiser can still
    // be in flight when the first workflow asks for tools.
    const { getNativePluginLoader } = await import("@syndatis-agent/core/plugins");
    try {
      await getNativePluginLoader();
    } catch (err) {
      console.warn("[main] Native plugin loader init failed:", err);
    }

    // Initialize Workflow Manager with the connection configuration.
    // A caller-supplied connectionOverride (used by the integration-test
    // harness to inject TEST_CONNECTION_ID's connection) wins over the
    // llm_config.json-derived default.
    workflowManager = new WorkflowManager(connectionOverride ?? connectionConfig);

  // Use the configuration directory for the database if dbPath is not provided
  const dbPathToUse = dbPath || path.join(configDir, "api_keys.sqlite");
  const db = await open({
    filename: dbPathToUse,
    driver: sqlite3.Database,
  });
  if (dbPathToUse !== ':memory:' && process.platform !== 'win32') {
    try {
      await fsPromises.chmod(dbPathToUse, 0o600);
    } catch (error) {
      const code = (error as NodeJS.ErrnoException).code;
      if (code !== 'ENOENT' && code !== 'EROFS' && code !== 'EPERM') throw error;
    }
  }

  // Create database schema if it doesn't exist
  await db.exec(`
    CREATE TABLE IF NOT EXISTS api_keys (
      id INTEGER PRIMARY KEY AUTOINCREMENT,
      key TEXT NOT NULL UNIQUE,
      creation_date TEXT NOT NULL,
      description TEXT,
      status TEXT NOT NULL DEFAULT 'active'
    );
  `);

  // Session persistence layer (workflows + external session pointers)
  const sessionStore = new SessionStore(db);
  await sessionStore.initialize();
  workflowManager.setSessionStore(sessionStore);

  // Share the store and manager with every loaded handler that supports them
  for (const handler of agentHandlerLoader.listAvailableAgents()) {
    const inst = agentHandlerLoader.getHandler(handler.agentId);
    if (!inst) continue;
    if (inst.setSessionStore) inst.setSessionStore(sessionStore);
    if (inst instanceof WorkflowAgentHandler) inst.setManager(workflowManager);
  }

  // Restore persisted sessions (external agents + workflow metadata)
  for (const handler of agentHandlerLoader.listAvailableAgents()) {
    const inst = agentHandlerLoader.getHandler(handler.agentId);
    if (inst?.restorePersistedSessions) {
      try {
        await inst.restorePersistedSessions();
      } catch (err) {
        console.warn(`[main] restorePersistedSessions failed for ${handler.agentId}:`, err);
      }
    }
  }

  app.use((req, res, next) => {
    req.agentHandlerLoader = agentHandlerLoader;
    req.linguisticProcessor = linguisticProcessor;
    req.db = db;
    next();
  });

  const chatHistoryStore = new ChatHistoryStore();
  await chatHistoryStore.initialize();
  _chatHistoryStore = chatHistoryStore;
  // The TODO store behind every `todo_*` tool (chats, persona subagents, and
  // Claude Code / Codex through the knowledge bridge), opened on first use.
  // SYNDATIS_TODO_DISABLED=1 leaves it out: no tools, no protocol, no routes.
  const todos = process.env.SYNDATIS_TODO_DISABLED === '1' ? undefined : new TodoService().install();
  _todoService = todos;
  const sessionManager = new SessionManager(workflowManager, chatHistoryStore, sessionStore, todos);
  // Which TODO lists on file have lost their owner (proposal D12): reported
  // to the log and the health routes, in the background. Nothing is removed.
  void todos?.sweepOrphans();
  // Idle sessions leave memory and come back from the store when next used.
  sessionManager.startIdleUnloading();
  // Chats with a goal on are reminded of it when they come to rest.
  sessionManager.goals.start();
  // The dashboard timeline's activity for events stored before it was kept (once, in the background).
  setTimeout(() => {
    void chatHistoryStore.backfillActivity()
      .then((n) => { if (n > 0) console.log(`[main] filled in the activity of ${n} session(s)`); })
      .catch((err) => console.warn('[main] activity backfill failed:', err));
  }, 15_000).unref();
  // Serves session_list / session_history to agents: native ones in-process,
  // Claude Code and Codex through the knowledge MCP bridge.
  setSessionHistoryProvider(new SessionHistoryService(sessionManager, chatHistoryStore));
  // Claude Code and Codex sessions start each other through the knowledge bridge.
  setCodingDelegator(sessionManager.codingDelegator);
  // The shared hardware-resource queue (gpu/cpu/disk): one round-robin
  // scheduler per server process, reached by the `hardware_queue` tool from
  // every session. SessionManager releases a session's grants when it is
  // deleted, and closeServer drains the rest.
  setHardwareQueueProvider(new RoundRobinHardwareQueue());
  // Links to the files runs publish for the user (deliverable_publish), signed
  // with the session secret so they open without a cookie.
  const deliverables = new DeliverableLinker(sessionManager, sessionSecret);
  setDeliverableLinkProvider(deliverables);
  // Links to artifacts (artifact_create / artifact_display): the same secret,
  // signed over the artifact rather than a session.
  const artifacts = new ArtifactLinker(sessionSecret);
  setArtifactLinkProvider(artifacts);
  // Unauthenticated liveness probe. Mounted before the authenticated
  // routers so the tray manager and the desktop shell can ask whether a
  // server is already up without holding a credential yet.
  app.use('/api/health', createHealthRouter({ host, port: Number(port), version: readOwnVersion(), todos: () => todoHealth(todos) }));

  // The knowledge base's nightly near-duplicate sweep and the weekly
  // consolidation pass on what it found (SYNDATIS_KB_CONSOLIDATION_DISABLED=1
  // turns the schedule off; the hand triggers under /api/knowledge stay).
  const consolidation = await createKnowledgeConsolidation(sessionManager);
  consolidation.start();
  _consolidation = consolidation;

  // Free space on the disks the harness stores data on: an alert below the
  // threshold in ~/.synagent/disk.json, and a disk-cleanup run for the disk
  // (SYNDATIS_DISK_WATCH_DISABLED=1 turns the schedule off).
  setDiskRootsSource({
    workingDirectories: async () => (await chatHistoryStore.listWorkingDirectories()).map((row) => row.directory).filter(Boolean),
    harnessRoot: (() => { try { return workspaceRoot(); } catch { return undefined; } })(),
  });
  const disk = new DiskWatch({ runs: sessionManagerDiskRuns(sessionManager) });
  disk.start();
  _diskWatch = disk;

  _sessionManager = sessionManager;
  mountRoutes(app, { sessionManager, chatHistoryStore, sessionStore, consolidation, restart: restartController, deliverables, artifacts, disk, todos });

 app.post("/api/sessions", async (req, res, next) => {
    try {
      const apiKeyHeader = req.headers["x-api-key"] as string;
      if (!apiKeyHeader)
        return res.status(400).json({ error: "API key is required." });

      // Sidecar bootstrap: when the Rust shell launched this process it
      // injected a per-launch random token via SIDECAR_AUTH_TOKEN. The
      // desktop frontend learns the same token via `invoke('get_api_key')`
      // and posts it here. Accept that bypass without a DB lookup so the
      // local sidecar is usable without a pre-seeded api_keys row.
      const sidecarToken = process.env.SIDECAR_AUTH_TOKEN;
      let acceptedKey: string;
      if (sidecarToken && secretsEqual(apiKeyHeader, sidecarToken)) {
        acceptedKey = apiKeyHeader;
      } else {
        // Always query the database fresh to pick up newly added keys
        const apiKeyRecord = await req.db!.get(
          "SELECT key, status FROM api_keys WHERE key = ?",
          apiKeyHeader
        );
        if (!apiKeyRecord || apiKeyRecord.status !== 'active')
          return res.status(401).json({ error: "Invalid API key." });
        acceptedKey = apiKeyRecord.key;
      }

      // Initialize session data
      if (req.session) {
        req.session.apiKey = acceptedKey;
        req.session.createdAt = new Date();
        // activeAgent will be set when an agent is created
        delete req.session.activeAgent; // Ensure it's undefined initially
      }
      
      // Return the session ID AND the full cookie value so that non-browser
      // HTTP clients (Flutter web uses XMLHttpRequest/fetch which cannot read
      // the Set-Cookie header due to CORS security) can construct the Cookie
      // header manually for subsequent requests.
      const sid = req.sessionID;
      // express-session uses signed cookies via 'cookie-signature'.
      // Format: connect.sid=s:<sid>.<signature>
      // The cookie-signature package signs the VALUE (which is "s:<sid>")
      // but express-session actually signs the RAW sid and then prefixes "s:".
      // So: signature = base64(HMAC-SHA256(sid, secret)) with trailing '=' removed
      // Then the full cookie value is: s:<sid>.<signature>
      const sig = createHmac('sha256', sessionSecret)
        .update(sid)
        .digest('base64')
        .replace(/=+$/, '');
      const cookieValue = `s:${sid}.${sig}`;
      const sessionCookie = `connect.sid=${cookieValue}`;
      res.status(201).json({
        sessionId: sid,
        sessionCookie
      });
    } catch (error) {
      next(error);
    }
  });

  app.get("/api/agents", requireAuth, (req, res) => {
    const agents = req.agentHandlerLoader!.listAvailableAgents();
    res.status(200).json(agents);
  });

  app.post(
    "/api/agents",
    requireAuth,
    (req, res, next) => {
      const { agentId } = req.body;
      if (!agentId)
        return res.status(400).json({ error: "agentId is required." });
      const handler = req.agentHandlerLoader!.getHandler(agentId);
      if (!handler)
        return res.status(400).json({ error: `Invalid agentId: ${agentId}.` });
      handler.setLinguisticProcessor(linguisticProcessor);
      handler.createAgent(req, res, next);
    }
  );

  app.post(
     "/api/agents/execute",
     requireAuth,
     (req, res, next) => {
       if (!req.session?.activeAgent)
         return res.status(403).json({ error: "No active agent." });
       const { agentId } = req.session.activeAgent;
       const handler = req.agentHandlerLoader!.getHandler(agentId);
       if (!handler)
         return res
           .status(404)
           .json({ error: `Handler for agentId '${agentId}' not found.` });

       // If the handler supports streaming and the client asks for SSE, use it
       const wantsSSE = req.body.stream === true
         || req.accepts('text/event-stream');
       if (wantsSSE && handler.executeCommandStreaming) {
         handler.executeCommandStreaming(req, res, next);
       } else {
         handler.executeCommand(req, res, next);
       }
     }
   );

   /**
    * SSE streaming endpoint for agent execution.
    * Always streams regardless of Accept header.
    *
    * POST /api/agents/execute/stream
    * Body: { parameters: { instruction: "..." } }
    * Response: SSE stream of agent events
    */
   app.post(
     "/api/agents/execute/stream",
     requireAuth,
     (req, res, next) => {
       if (!req.session?.activeAgent)
         return res.status(403).json({ error: "No active agent." });
       const { agentId } = req.session.activeAgent;
       const handler = req.agentHandlerLoader!.getHandler(agentId);
       if (!handler)
         return res
           .status(404)
           .json({ error: `Handler for agentId '${agentId}' not found.` });

       if (handler.executeCommandStreaming) {
         handler.executeCommandStreaming(req, res, next);
       } else {
         // Fallback: run non-streaming and wrap the result as an SSE event
         handler.executeCommand(req, res, next);
       }
     }
   );

   /**
    * GET /api/agents/:instanceId/summary
    *
    * Ask the handler that owns `instanceId` to produce a short handoff
    * summary. The result can be fed to the `/api/agents/handoff`
    * endpoint or passed verbatim in a subsequent createAgent call.
    */
   app.get(
     "/api/agents/:instanceId/summary",
     requireAuth,
     async (req, res, next) => {
       try {
         const { instanceId } = req.params;
         const loader = req.agentHandlerLoader!;
         // Find whichever handler owns this instance. Try the active one first.
         const agents = loader.listAvailableAgents();
         for (const a of agents) {
           const h = loader.getHandler(a.agentId);
           if (!h?.getSummary) continue;
           const result = await h.getSummary(typeof instanceId === 'string' ? instanceId : instanceId[0]);
           if (result) {
             res.status(200).json(result);
             return;
           }
         }
         res.status(404).json({ error: `No handler owns instance ${instanceId}.` });
       } catch (error) {
         next(error);
       }
     }
   );

   /**
    * POST /api/agents/handoff
    *
    * One-shot orchestration: pull a summary from `sourceInstanceId`,
    * then create a new agent of `targetAgentId` with that summary
    * supplied as `handoffContext`. Returns the new instance descriptor.
    *
    * Body: { sourceInstanceId: string, targetAgentId: string, extraParams?: object }
    */
   app.post(
     "/api/agents/handoff",
     requireAuth,
     async (req, res, next) => {
       try {
         const { sourceInstanceId, targetAgentId, extraParams } = req.body ?? {};
         if (!sourceInstanceId || !targetAgentId) {
           return res.status(400).json({
             error: "sourceInstanceId and targetAgentId are required.",
           });
         }

         const loader = req.agentHandlerLoader!;

         // Find source handler and pull summary
         let summary: import('../types/external-agent.js').SummaryResult | null = null;
         for (const a of loader.listAvailableAgents()) {
           const h = loader.getHandler(a.agentId);
           if (!h?.getSummary) continue;
           const s = await h.getSummary(sourceInstanceId);
           if (s) { summary = s; break; }
         }
         if (!summary) {
           return res.status(404).json({
             error: `No source agent owns instance ${sourceInstanceId}.`,
           });
         }

         // Synthesize a createAgent call on the target handler
         const targetHandler = loader.getHandler(targetAgentId);
         if (!targetHandler) {
           return res.status(400).json({ error: `Invalid targetAgentId: ${targetAgentId}.` });
         }
         targetHandler.setLinguisticProcessor(linguisticProcessor);

         // Patch req.body so the target handler sees the handoffContext
         const originalBody = req.body;
         req.body = {
           ...(extraParams ?? {}),
           agentId: targetAgentId,
           handoffContext: {
             summary: summary.summary,
             sourceAgentId: summary.agentId,
             sourceAgentType: summary.agentType,
             sourceInstanceId: summary.instanceId,
             result: summary.result,
           },
         };
         try {
           await targetHandler.createAgent(req, res, next);
         } finally {
           req.body = originalBody;
         }
       } catch (error) {
         next(error);
       }
     }
   );

  // Webapp static bundle + SPA fallback. Mounted AFTER the API routers
  // so `/api/*` always wins, and BEFORE the error handler so sendFile
  // errors propagate through the normal express pipeline. Gated on the
  // bundle being present — installs without it run unchanged.
  mountStaticBundle(app);

  app.use(errorHandler);

  return app;
};

let server: ReturnType<typeof createServerListener>;

console.log("Starting server initialization...");
if (process.env.NODE_ENV !== "test") {
  initializeServer().then((app) => {
    console.log("Server initialized, starting listener...");
    server = createServerListener(app).listen(Number(port), host, () => {
      console.log(`Server listening on ${process.env.SYNDATIS_TLS_CERT_FILE ? 'https' : 'http'}://${host}:${port}`);
    });
    server.once('listening', () => {
      process.send?.('listening');
      restartController.startWatching();
      if (_chatHistoryStore && _sessionManager) {
        void resumeAfterRestart(_chatHistoryStore, (id) => _sessionManager!.dashboard.resume(id), restartSweep.signal)
          .catch((err) => console.warn('[restart] boot sweep failed:', err));
      }
    });
    installShutdownHandlers();
  }).catch((err) => {
    console.error("Error initializing server:", err);
    process.exitCode = 1;
  });
} else {
  console.log("Skipping server startup in test environment");
}

export { app };

/**
 * Run the graceful shutdown when the process is asked to stop.
 *
 * Without this, Node's default SIGTERM/SIGINT action terminates immediately
 * and NOTHING here runs — so every stdio MCP server we spawned is abandoned
 * rather than closed. The knowledge-base engine is the one that hurts: it does
 * not exit when its stdin closes, so an abandoned one keeps the graph database
 * open and keeps writing into a WAL that no longer has an owner. That is how a
 * torn WAL is made, and it cost a day of the knowledge base running with its
 * graph tier silently dead.
 *
 * A second signal while a shutdown is already running means the user is out of
 * patience: stop waiting and exit. Not one within RELAYED_SIGNAL_MS of the
 * first: systemd signals every process of the unit at once and tsx relays the
 * same signal to us, so a stop arrives twice, 22 ms apart. Taking the copy
 * for impatience cut every service restart short before the running tasks
 * were recorded, and none was resumed (2026-11-05).
 */
let shuttingDown = false;
let firstSignalAt = 0;
const RELAYED_SIGNAL_MS = 2_000;

function installShutdownHandlers(): void {
  for (const signal of ["SIGTERM", "SIGINT", "SIGHUP"] as const) {
    process.on(signal, () => {
      if (shuttingDown) {
        if (Date.now() - firstSignalAt < RELAYED_SIGNAL_MS) return;
        console.warn(`[main] second ${signal} — exiting now.`);
        process.exit(130);
      }
      shuttingDown = true;
      firstSignalAt = Date.now();
      console.log(`[main] ${signal} received; closing MCP servers and the knowledge base…`);
      const deadline = setTimeout(() => {
        console.warn("[main] graceful shutdown timed out; exiting anyway.");
        process.exit(1);
      }, 15_000);
      deadline.unref();

      void closeServer()
        .catch((err) => console.error("[main] error during shutdown:", err))
        .finally(() => {
          clearTimeout(deadline);
          process.exit(0);
        });
    });
  }
}

export const closeServer = async () => {
  restartSweep.abort();
  restartController.stopWatching();
  // Before the sessions and the base it uses: a sweep stops between two
  // probes and keeps what it probed, and a pass stops following its run,
  // which the session manager then records for the dashboard to resume.
  try {
    await _consolidation?.stop();
  } catch (err) {
    console.error("Error stopping knowledge consolidation:", err);
  }
  _diskWatch?.stop();
  // A CLI sign-in under way holds a child process (claude auth login, or the
  // Codex app-server) that would otherwise outlive this server.
  await stopAgentLogins().catch((err) => console.error("Error stopping CLI sign-ins:", err));
  await _sessionManager?.shutdown();
  await knowledgeMcpBridge.close();
  // After the sessions and the bridge: nothing is left to write to it.
  try {
    await _todoService?.close();
  } catch (err) {
    console.error("Error closing the TODO store:", err);
  }
  _todoService = undefined;
  // The knowledge-base engine is spawned lazily and is NOT owned by a handler,
  // so handler shutdown alone leaves it running. Close it first: it is the
  // long-lived child with a database to flush.
  try {
    await closeKnowledgeBase();
  } catch (err) {
    console.error("Error closing the knowledge base:", err);
  }
  if (server) {
    // Gracefully shut down all handlers
    if (_handlerLoader) {
      try {
        await _handlerLoader.shutdownAll();
      } catch (err) {
        console.error("Error during handler shutdown:", err);
      }
    }
    await new Promise<void>((resolve, reject) => {
      server.close((error) => error ? reject(error) : resolve());
      server.closeAllConnections();
    });
  }
  if ('close' in httpSessionStore && typeof httpSessionStore.close === 'function') {
    await httpSessionStore.close();
  }
};
