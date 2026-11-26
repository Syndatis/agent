import * as path from 'path';
import { fileURLToPath } from 'url';

import { FastMCP } from "fastmcp";
import { z } from "zod";

import PythonSandbox from '../classes/PythonSandbox.js';
import { DOCKER_IMAGES } from '../lib/dockerUtils.js';

const __filename = fileURLToPath(import.meta.url);
const __dirname = path.dirname(__filename);
const mountDir = process.env.PYTHON_SANDBOX_MOUNT_DIR
  ? path.resolve(process.env.PYTHON_SANDBOX_MOUNT_DIR)
  : path.resolve(__dirname, '../../sandbox_mount');
/** Sandboxes of calls in flight, so a SIGINT closes every one still running. */
const liveSandboxes = new Set<PythonSandbox>();

const server = new FastMCP({
  name: "PythonSandbox",
  version: "1.0.0"
});

/** Off unless the call asks: the script then reaches neither the LAN nor the internet. */
const networkParameter = z.boolean().optional().describe('Give the sandbox network access (default false: no network at all).');

/**
 * Run one call in a sandbox of its own, closed when the call ends however it
 * ends. Calls may overlap, so nothing about a sandbox is shared between them.
 */
async function inSandbox<T>(network: boolean, run: (sandbox: PythonSandbox) => Promise<T>): Promise<T> {
  const sandbox = new PythonSandbox(DOCKER_IMAGES.PYTHON_SANDBOX, mountDir, '/mnt', { network });
  liveSandboxes.add(sandbox);
  try {
    await sandbox.start();
    return await run(sandbox);
  } finally {
    liveSandboxes.delete(sandbox);
    await sandbox.close().catch((error: unknown) => {
      console.error("[PythonSandboxMCP_TOOL] Error closing sandbox:", error instanceof Error ? error.message : String(error));
    });
  }
}

// Define tools
// These tools are local to the PythonSandbox MCP server itself
server.addTool({
  name: "executeShellCommand",
  description: "Execute a shell command in the sandbox",
  parameters: z.object({
    command: z.string().describe("Shell command to execute"),
    network: networkParameter,
  }),
  execute: async (args) => {
    const result = await inSandbox(args.network === true, (sandbox) => sandbox.executeShellCommand(args.command));
    return {
      content: [{ type: "text", text: result }]
    };
  }
});

server.addTool({
  name: "executePythonScript",
  description: "Execute a Python script in the sandbox. The result is what the script prints to standard output: " +
    "print() whatever the script should return.",
  parameters: z.object({
    script: z.string().describe("Python script to execute"),
    network: networkParameter,
  }),
  execute: async (args) => {
    try {
      const result = await inSandbox(args.network === true, (sandbox) => sandbox.executePythonScript(args.script));
      return { content: [{ type: "text", text: result }] };
    } catch (error: unknown) {
        const message = error instanceof Error ? error.message : String(error);
        const stack = error instanceof Error ? error.stack : '';
        console.error("[PythonSandboxMCP_TOOL] CRITICAL ERROR in executePythonScript tool:", message, stack);
        // It's important for the MCP call to actually throw an error if the tool execution fails.
        // This allows the MCPClientWrapper and subsequently the LLMExecutor to handle it as a tool failure.
        throw new Error(`PythonSandboxMCP_TOOL executePythonScript failed: ${message}`);
    }
  }
});

async function main() {
  server.start({
    transportType: "stdio",
  });

  process.on('SIGINT', async () => {
    console.error("Received SIGINT. Closing server...");
    await Promise.all([...liveSandboxes].map((sandbox) => sandbox.close().catch(() => undefined)));
    process.exit(0);
  });
}

// This module is also publishable through the core package's tools subpath.
// Importing a library module must never seize the host process's stdin or add
// process-level signal handlers; start the stdio server only when this file is
// the actual program entry point.
if (process.argv[1] && path.resolve(process.argv[1]) === __filename) {
  main().catch(error => {
    console.error("[PythonSandboxMCP] Critical error during server startup:", error);
    process.exitCode = 1;
  });
}
