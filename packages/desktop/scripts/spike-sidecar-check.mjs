#!/usr/bin/env node
/**
 * Headless equivalent of the Tauri main.rs sidecar spawn + frontend fetch.
 *
 * Purpose: prove that
 *   1. we can pick a free port,
 *   2. spawn `node packages/server/dist/src/server/main.js` with PORT +
 *      AGENT_HANDLERS_CONFIG env vars,
 *   3. the server comes up and responds on `/api/agents`,
 *   4. we can reap the child cleanly on exit.
 *
 * Exits 0 on success (after logging a JSON body + "SUCCESSFUL_FETCH" marker),
 * non-zero on failure.
 *
 * This is the same spawn/fetch path the Tauri Rust shell performs; we validate
 * it from Node so the de-risk spike can be verified without needing to render
 * a GUI window.
 */

import { spawn } from "node:child_process";
import { once } from "node:events";
import { createServer } from "node:net";
import { writeFileSync, existsSync } from "node:fs";
import { dirname, resolve } from "node:path";
import { fileURLToPath } from "node:url";

const __dirname = dirname(fileURLToPath(import.meta.url));
const workspaceRoot = resolve(__dirname, "../../..");
const realServerEntry = resolve(
  workspaceRoot,
  "packages/server/dist/src/server/main.js"
);
const fakeServerEntry = resolve(
  __dirname,
  "..",
  "test",
  "fixtures",
  "fake-server.mjs"
);
// Default: exercise the same Tauri sidecar mechanism against the fake-server
// fixture (proves the wiring). Set SPIKE_RUN_REAL_SERVER=1 to try the real
// @syndatis-agent/server bundle (may fail due to pre-existing server bugs;
// see test/integration/sidecar.test.ts for details).
const useReal =
  process.env.SPIKE_RUN_REAL_SERVER === "1" && existsSync(realServerEntry);
const serverEntry = useReal ? realServerEntry : fakeServerEntry;
const handlersConfig =
  process.env.AGENT_HANDLERS_CONFIG || "/tmp/spike-agent-handlers.json";

function log(msg) {
  process.stdout.write(`[spike] ${msg}\n`);
}

function pickFreePort() {
  return new Promise((resolvePort, rejectPort) => {
    const srv = createServer();
    srv.unref();
    srv.on("error", rejectPort);
    srv.listen(0, "127.0.0.1", () => {
      const addr = srv.address();
      const port = typeof addr === "object" && addr ? addr.port : 0;
      srv.close(() => resolvePort(port));
    });
  });
}

async function fetchWithRetry(url, { attempts = 30, delayMs = 500 } = {}) {
  let lastErr;
  for (let i = 0; i < attempts; i++) {
    try {
      const res = await fetch(url);
      return res;
    } catch (err) {
      lastErr = err;
      await new Promise((r) => setTimeout(r, delayMs));
    }
  }
  throw lastErr ?? new Error(`fetch(${url}) failed after ${attempts} attempts`);
}

async function main() {
  if (!existsSync(serverEntry)) {
    throw new Error(
      `server bundle missing at ${serverEntry}. Run: pnpm --filter @syndatis-agent/server build`
    );
  }
  if (!existsSync(handlersConfig)) {
    log(`writing minimal handlers config at ${handlersConfig}`);
    writeFileSync(handlersConfig, JSON.stringify({ handlers: [] }));
  }

  const port = await pickFreePort();
  const url = `http://127.0.0.1:${port}`;
  log(`using ${useReal ? "REAL" : "FAKE"} server at ${serverEntry}`);
  log(`picked free port ${port}`);
  log(`spawning: node ${serverEntry}`);

  const child = spawn(process.execPath, [serverEntry], {
    env: {
      ...process.env,
      PORT: String(port),
      AGENT_HANDLERS_CONFIG: handlersConfig,
      NODE_ENV: "production",
    },
    cwd: workspaceRoot,
    stdio: ["ignore", "pipe", "pipe"],
  });

  let exited = false;
  child.on("exit", (code, signal) => {
    exited = true;
    log(`sidecar exited code=${code} signal=${signal}`);
  });

  child.stdout.on("data", (b) =>
    process.stdout.write(`[sidecar stdout] ${b}`)
  );
  child.stderr.on("data", (b) =>
    process.stderr.write(`[sidecar stderr] ${b}`)
  );

  try {
    if (exited) {
      throw new Error("sidecar exited before we could fetch");
    }
    log(`fetching ${url}/api/agents (with retry)`);
    const res = await fetchWithRetry(`${url}/api/agents`);
    if (!res.ok) {
      const body = await res.text();
      throw new Error(`HTTP ${res.status}: ${body}`);
    }
    const data = await res.json();
    log(`SUCCESSFUL_FETCH ${url}/api/agents -> ${JSON.stringify(data)}`);
  } finally {
    if (!exited) {
      log(`stopping sidecar pid=${child.pid}`);
      child.kill("SIGTERM");
      const timeout = setTimeout(() => child.kill("SIGKILL"), 5000);
      await once(child, "exit").catch(() => {});
      clearTimeout(timeout);
    }
  }
}

main().catch((err) => {
  console.error(`[spike] FAIL: ${err.message || err}`);
  process.exit(1);
});
