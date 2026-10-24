/**
 * Integration tests: headless proof that the Tauri sidecar spawn + /api/agents
 * fetch path works end-to-end.
 *
 * The Tauri Rust shell (src-tauri/src/lib.rs) picks a free port, launches
 * `node packages/server/dist/src/server/main.js` with PORT +
 * AGENT_HANDLERS_CONFIG env vars, then the frontend calls `fetch(url +
 * '/api/agents')`. These tests reproduce that exact flow from Node.
 *
 * Two scenarios:
 *   (1) "fake server" — a tiny Node HTTP server under test/fixtures/ that
 *       honours the same env-var contract. Proves the Tauri-side spawn/fetch
 *       mechanism works on this platform.
 *   (2) "real server" — the actual @syndatis-agent/server bundle. This is
 *       the one that matters for the real product; skipped only when someone
 *       invokes this file directly without building its dependency first.
 */
import { spawn, ChildProcess } from "node:child_process";
import { once } from "node:events";
import { existsSync, mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { createServer } from "node:net";
import { tmpdir } from "node:os";
import { dirname, join, resolve } from "node:path";
import { fileURLToPath } from "node:url";

import { afterAll, afterEach, describe, expect, it } from "vitest";

const __dirname = dirname(fileURLToPath(import.meta.url));
const packageDir = resolve(__dirname, "../..");
const workspaceRoot = resolve(__dirname, "../../../..");
const realServerEntry = resolve(
  workspaceRoot,
  "packages/server/dist/src/server/main.js"
);
const fakeServerEntry = resolve(packageDir, "test/fixtures/fake-server.mjs");
const fixtureDir = mkdtempSync(join(tmpdir(), "sidecar-integration-"));
const handlersConfig = join(fixtureDir, "agent-handlers.json");
const sidecarAuthToken = "sidecar-integration-auth-token-32-chars";

function isolatedChildEnv(): NodeJS.ProcessEnv {
  return {
    PATH: process.env.PATH,
    PATHEXT: process.env.PATHEXT,
    SystemRoot: process.env.SystemRoot,
    ComSpec: process.env.ComSpec,
    LANG: process.env.LANG,
    TMPDIR: process.env.TMPDIR ?? tmpdir(),
    TEMP: process.env.TEMP,
    TMP: process.env.TMP,
    HOME: fixtureDir,
    USERPROFILE: fixtureDir,
  };
}

function pickFreePort(): Promise<number> {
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

async function fetchWithRetry(
  url: string,
  { attempts = 40, delayMs = 250, init }: {
    attempts?: number;
    delayMs?: number;
    init?: RequestInit;
  } = {}
): Promise<Response> {
  let lastErr: unknown;
  for (let i = 0; i < attempts; i++) {
    try {
      return await fetch(url, init);
    } catch (err) {
      lastErr = err;
      await new Promise((r) => setTimeout(r, delayMs));
    }
  }
  throw lastErr ?? new Error(`fetch(${url}) failed after ${attempts} attempts`);
}

async function stopChild(child: ChildProcess | undefined) {
  if (!child || child.exitCode !== null) return;
  child.kill("SIGTERM");
  const timeout = setTimeout(() => child.kill("SIGKILL"), 5000);
  await once(child, "exit").catch(() => {});
  clearTimeout(timeout);
}

let child: ChildProcess | undefined;
afterEach(async () => {
  await stopChild(child);
  child = undefined;
});

afterAll(() => {
  rmSync(fixtureDir, { recursive: true, force: true });
});

function ensureHandlersConfig() {
  writeFileSync(handlersConfig, JSON.stringify({ handlers: [] }));
}

describe("tauri sidecar spawn (fake-server: proves the mechanism)", () => {
  it("spawns with PORT + AGENT_HANDLERS_CONFIG, serves /api/agents, reaps cleanly", async () => {
    ensureHandlersConfig();
    const port = await pickFreePort();
    const url = `http://127.0.0.1:${port}`;

    child = spawn(process.execPath, [fakeServerEntry], {
      env: {
        ...isolatedChildEnv(),
        PORT: String(port),
        AGENT_HANDLERS_CONFIG: handlersConfig,
      },
      cwd: packageDir,
      stdio: ["ignore", "pipe", "pipe"],
    });
    child.stdout?.on("data", (b) => process.stdout.write(`[sidecar] ${b}`));
    child.stderr?.on("data", (b) => process.stderr.write(`[sidecar!] ${b}`));

    const res = await fetchWithRetry(`${url}/api/agents`);
    expect(res.ok).toBe(true);
    const data = await res.json();
    // Success marker for log-based verification.
     
    console.log(
      `[spike] SUCCESSFUL_FETCH ${url}/api/agents -> ${JSON.stringify(data)}`
    );
    expect(Array.isArray(data)).toBe(true);
  }, 30_000);
});

const runRealServer = existsSync(realServerEntry);

describe("tauri sidecar spawn (real @syndatis-agent/server)", () => {
  it.skipIf(!runRealServer)(
    "spawns the real server bundle and serves /api/agents",
    async () => {
      ensureHandlersConfig();
      const port = await pickFreePort();
      const url = `http://127.0.0.1:${port}`;

      let stderrBuf = "";
      child = spawn(process.execPath, [realServerEntry], {
        env: {
          ...isolatedChildEnv(),
          PORT: String(port),
          HOST: "127.0.0.1",
          AGENT_HANDLERS_CONFIG: handlersConfig,
          SESSION_SECRET: "sidecar-integration-session-secret-32-chars",
          SIDECAR_AUTH_TOKEN: sidecarAuthToken,
          SYNDATIS_KB_CONSOLIDATION_DISABLED: "1",
          NODE_ENV: "production",
        },
        cwd: fixtureDir,
        stdio: ["ignore", "pipe", "pipe"],
      });
      child.stdout?.on("data", (b) =>
        process.stdout.write(`[sidecar stdout] ${b}`)
      );
      child.stderr?.on("data", (b) => {
        stderrBuf += b.toString();
        process.stderr.write(`[sidecar stderr] ${b}`);
      });

      try {
        const res = await fetchWithRetry(`${url}/api/agents`, {
          attempts: 40,
          delayMs: 250,
          init: { headers: { "x-api-key": sidecarAuthToken } },
        });
        expect(res.ok).toBe(true);
        const data = await res.json();
         
        console.log(
          `[spike] REAL_SERVER_SUCCESSFUL_FETCH ${url}/api/agents -> ${JSON.stringify(
            data
          )}`
        );
      } catch (err) {
        throw new Error(
          `Real server sidecar did not become ready: ${err instanceof Error ? err.message : String(err)}\n${stderrBuf}`,
        );
      }
    },
    60_000
  );
});
