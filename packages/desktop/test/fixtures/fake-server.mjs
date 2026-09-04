#!/usr/bin/env node
/**
 * Minimal HTTP server used by the sidecar integration test as a stand-in for
 * the real `@syndatis-agent/server` bundle. It reads PORT and
 * AGENT_HANDLERS_CONFIG from the environment (same contract the Tauri Rust
 * shell uses), then listens and exposes GET /api/agents returning a JSON
 * array. This lets the spike prove the spawn + env + fetch path works even
 * when the real server has unrelated startup issues.
 */
import { createServer } from "node:http";
import { readFileSync } from "node:fs";

const port = Number(process.env.PORT);
if (!Number.isFinite(port) || port <= 0) {
  console.error(`[fake-server] invalid PORT env: ${process.env.PORT}`);
  process.exit(2);
}

const handlersConfigPath = process.env.AGENT_HANDLERS_CONFIG;
if (!handlersConfigPath) {
  console.error("[fake-server] AGENT_HANDLERS_CONFIG env var is required");
  process.exit(2);
}

let handlers = [];
try {
  const raw = readFileSync(handlersConfigPath, "utf8");
  const parsed = JSON.parse(raw);
  handlers = parsed.handlers ?? [];
} catch (err) {
  console.error(`[fake-server] failed to read ${handlersConfigPath}: ${err}`);
}

const server = createServer((req, res) => {
  if (req.method === "GET" && req.url === "/api/agents") {
    res.writeHead(200, { "content-type": "application/json" });
    res.end(JSON.stringify(handlers));
    return;
  }
  res.writeHead(404, { "content-type": "application/json" });
  res.end(JSON.stringify({ error: "not found" }));
});

server.listen(port, "127.0.0.1", () => {
  console.log(`[fake-server] listening on 127.0.0.1:${port}`);
});

const shutdown = (signal) => {
  console.log(`[fake-server] received ${signal}, shutting down`);
  server.close(() => process.exit(0));
  setTimeout(() => process.exit(1), 5000).unref();
};
process.on("SIGTERM", () => shutdown("SIGTERM"));
process.on("SIGINT", () => shutdown("SIGINT"));
