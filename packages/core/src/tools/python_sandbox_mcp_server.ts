import * as net from 'net';
import * as fs from 'node:fs/promises';
import * as path from 'path';
import { fileURLToPath } from 'url';

import { FastMCP } from "fastmcp";
import { z } from "zod";

import { Tool, ToolParameter } from '../classes/LLMExecutor.js';
import PythonSandbox from '../classes/PythonSandbox.js';


// Define the structure for external tool schemas loaded from JSON
interface ExternalToolSchema {
  name: string;
  description: string;
  serverName: string; // Crucial for routing proxied calls
  parameters: ToolParameter[]; // Assuming parameters follow the ToolParameter structure
  input_schema?: unknown; // Or a more specific type if available
}

const __filename = fileURLToPath(import.meta.url);
const __dirname = path.dirname(__filename);
const mountDir = process.env.PYTHON_SANDBOX_MOUNT_DIR
  ? path.resolve(process.env.PYTHON_SANDBOX_MOUNT_DIR)
  : path.resolve(__dirname, '../../sandbox_mount');
let sandbox: PythonSandbox | undefined = undefined; // Module scope, will be managed per-call

// TCP IPC Management for Parent Communication
let ipcSocket: net.Socket | null = null;
let ipcResponseBuffer = '';
interface PendingIPCRequest {
  resolve: (value: string) => void;
  reject: (reason?: Error) => void;
  timeoutId?: NodeJS.Timeout;
}
const pendingIPCRequests = new Map<string, PendingIPCRequest>();
let ipcCallIdCounter = 0;
const PROXY_IPC_PORT_ENV_VAR = 'PROXY_IPC_PORT';
const PROXY_IPC_TOKEN_ENV_VAR = 'PROXY_IPC_TOKEN';
const MAX_PROXY_RESPONSE_BYTES = 1024 * 1024;

async function connectToParentIPC(): Promise<void> {
  const portString = process.env[PROXY_IPC_PORT_ENV_VAR];
  if (!portString) {
    return;
  }
  const port = parseInt(portString, 10);
  if (!Number.isInteger(port) || port < 1 || port > 65535) {
    throw new Error(`${PROXY_IPC_PORT_ENV_VAR} must be a valid TCP port.`);
  }
  const ipcToken = process.env[PROXY_IPC_TOKEN_ENV_VAR];
  if (!ipcToken) throw new Error(`${PROXY_IPC_TOKEN_ENV_VAR} is required when proxy IPC is enabled.`);

  return new Promise((resolveConnect, rejectConnect) => {
    ipcSocket = new net.Socket();

    ipcSocket.on('connect', () => {
      resolveConnect();
    });

    ipcSocket.on('data', (data) => {
      ipcResponseBuffer += data.toString();
      if (Buffer.byteLength(ipcResponseBuffer) > MAX_PROXY_RESPONSE_BYTES && !ipcResponseBuffer.includes('\n')) {
        ipcSocket?.destroy(new Error('Parent proxy response exceeded the 1 MiB line limit.'));
        return;
      }
      let newlineIndex;
      while ((newlineIndex = ipcResponseBuffer.indexOf('\n')) >= 0) {
        const line = ipcResponseBuffer.substring(0, newlineIndex);
        ipcResponseBuffer = ipcResponseBuffer.substring(newlineIndex + 1);

        if (line.startsWith('MCP_PROXY_RESPONSE:')) {
          try {
            const responsePayload = JSON.parse(line.substring('MCP_PROXY_RESPONSE:'.length));
            const { callId, result, error } = responsePayload;
            const pending = pendingIPCRequests.get(callId);

            if (pending) {
              if (pending.timeoutId) clearTimeout(pending.timeoutId);
              // pendingIPCRequests.delete(callId); // Moved down
              if (error) {
                pending.reject(new Error(error.message || String(error)));
                pendingIPCRequests.delete(callId); // Moved here
              } else {
                // Ensure the result is a string to match Tool executor's expected Promise<string>
                let resultString: string;
                if (typeof result === 'string') {
                  resultString = result;
                } else if (result === undefined || result === null) {
                  resultString = "";
                } else {
                  try {
                    resultString = JSON.stringify(result);
                  } catch (e: unknown) {
                    const message = e instanceof Error ? e.message : String(e);
                    pending.reject(new Error(`Failed to stringify tool result: ${message}`));
                    pendingIPCRequests.delete(callId); // Added here
                    return;
                  }
                }
                pending.resolve(resultString);
                pendingIPCRequests.delete(callId); // Moved here
              }
            } else {
              console.warn(`[PythonSandboxMCP_IPC] Received response for unknown or timed-out callId: ${callId}`);
            }
          } catch {
          }
        } else if (line.trim().length > 0) {
        }
      }
    });

    ipcSocket.on('close', () => {
      ipcSocket = null;
      // Optionally, handle reconnection logic or fail pending requests
      pendingIPCRequests.forEach((pending, callId) => {
        if (pending.timeoutId) clearTimeout(pending.timeoutId);
        pending.reject(new Error('IPC connection to parent closed.'));
        pendingIPCRequests.delete(callId);
      });
    });

    ipcSocket.on('error', (err) => {
      ipcSocket = null; // Ensure socket is nulled on error
      rejectConnect(err); // Reject the connection promise
    });

    ipcSocket.connect(port, '127.0.0.1');
  });
}


const server = new FastMCP({
  name: "PythonSandbox",
  version: "1.0.0"
});

// New function to load and prepare external tools
async function loadAndPrepareExternalTools(): Promise<Tool[]> {
    let toolsToPassToSandbox: Tool[] = [];
    const externalToolsPath = process.env.MCP_EXTERNAL_TOOLS_PATH;

    if (externalToolsPath) {
        try {
            const fileContent = await fs.readFile(externalToolsPath, 'utf-8');
            const toolSchemas = JSON.parse(fileContent) as ExternalToolSchema[];

            for (const schema of toolSchemas) {
                const proxyExecutor = async (toolArgs: Record<string, unknown>): Promise<string> => {
                    if (!ipcSocket || ipcSocket.destroyed) {
                        throw new Error("IPC socket not connected to parent for tool proxying.");
                    }
                    if (!schema.serverName) {
                        throw new Error(`Configuration error: 'serverName' missing for tool ${schema.name}.`);
                    }
                    const callId = `ipcReq-${ipcCallIdCounter++}`;
                    return new Promise<string>((resolve, reject) => {
                        const timeoutId = setTimeout(() => {
                            if (pendingIPCRequests.has(callId)) { // Check if it's still pending
                                reject(new Error(`Timeout waiting for parent to execute tool: ${schema.name} (ID: ${callId})`));
                                pendingIPCRequests.delete(callId); // Moved after reject
                            }
                        }, 60000); // 60-second timeout
                        pendingIPCRequests.set(callId, { resolve, reject, timeoutId });
                        const token = process.env[PROXY_IPC_TOKEN_ENV_VAR];
                        if (!token) throw new Error(`${PROXY_IPC_TOKEN_ENV_VAR} is not configured.`);
                        const requestToParent = {
                          callId,
                          toolName: schema.name,
                          serverName: schema.serverName,
                          args: toolArgs,
                          token,
                        };
                        try {
                            if (ipcSocket && !ipcSocket.destroyed) {
                                ipcSocket.write(`MCP_PROXY_REQUEST:${JSON.stringify(requestToParent)}\n`);
                            } else {
                                throw new Error("IPC socket is not available or destroyed.");
                            }
                        }
                        catch (e: unknown) {
                            if (timeoutId) clearTimeout(timeoutId);
                            const message = e instanceof Error ? e.message : String(e);
                            reject(new Error(`Failed to send tool execution request via IPC for ${schema.name} (callId: ${callId}): ${message}`));
                            pendingIPCRequests.delete(callId); // Moved after reject
                        }
                    });
                };
                toolsToPassToSandbox.push({
                    name: schema.name,
                    description: schema.description,
                    parameters: schema.parameters,
                    executor: proxyExecutor
                });
            }
        } catch (error: unknown) {
            const message = error instanceof Error ? error.message : String(error);
            console.error(`[PythonSandboxMCP] loadAndPrepareExternalTools: Error loading/processing external_tools.json from ${externalToolsPath}:`, message);
        }
    } else {
    }
    return toolsToPassToSandbox;
}


// Define tools
// These tools are local to the PythonSandbox MCP server itself
server.addTool({
  name: "executeShellCommand",
  description: "Execute a shell command in the sandbox",
  parameters: z.object({
    command: z.string().describe("Shell command to execute")
  }),
  execute: async (args) => {
    const toolsForShell = await loadAndPrepareExternalTools();
    // Always create a new sandbox instance for this call
    sandbox = new PythonSandbox('python:3.12-bookworm', mountDir, '/mnt', toolsForShell);
    await sandbox.start(); // This also generates/writes stubs

    const result = await sandbox.executeShellCommand(args.command);
    await sandbox.close(); // Close the sandbox after this specific command execution
    sandbox = undefined; // Allow it to be recreated on next call
    return {
      content: [{ type: "text", text: result }]
    };
  }
});

server.addTool({
  name: "executePythonScript",
  description: `Execute a Python script in the sandbox.
  
Any configured external tools are automatically available and can be called directly by their name (e.g. \`search_web(...)\`, \`get_wikipedia_summary(...)\`) without needing explicit import statements for them.
The output from those tools, if originally in JSON format, is automatically converted into corresponding Python objects (dictionaries, lists, strings, numbers, booleans, None) before being returned to your script. You do not need to parse the JSON yourself.

For example, if an external tool returns the following JSON:
\`\`\`json
{
  "object": [
    { "first": "aaa", "second": "bbb" },
    { "first": "ccc", "second": "ddd" }
  ]
}
\`\`\`
This will be available in your Python script as a dictionary. You can access its contents like this:

\`\`\`python
# Assuming 'tool_result' holds the output from an external tool call
# tool_result = some_external_tool()

# Access the list associated with the "object" key
my_list = tool_result["object"]

# Access the first dictionary in the list
first_dict_in_list = my_list[0]  # This is {'first': 'aaa', 'second': 'bbb'}

# Access the value associated with the "first" key in the first dictionary
value_from_first_dict = first_dict_in_list["first"]  # This is 'aaa'

# You can also chain the access:
# print(tool_result["object"][0]["first"])  # Output: aaa
# print(tool_result["object"][1]["second"]) # Output: ddd
\`\`\`

Make sure to check the specific external tool's documentation for the exact structure of its output.
If you want the script to return data, it must explicitly use the 'print()' function to output the desired data to standard output. The captured standard output will be the result of this tool.`,
  parameters: z.object({
    script: z.string().describe("Python script to execute")
  }),
  execute: async (args) => {
    try {
      const freshToolsForSandbox = await loadAndPrepareExternalTools();

      sandbox = new PythonSandbox('python:3.12-bookworm', mountDir, '/mnt', freshToolsForSandbox);

      await sandbox.start();

      const result = await sandbox.executePythonScript(args.script);

      await sandbox.close();

      sandbox = undefined;
      return { content: [{ type: "text", text: result }] };
    } catch (error: unknown) {
        const message = error instanceof Error ? error.message : String(error);
        const stack = error instanceof Error ? error.stack : '';
        console.error("[PythonSandboxMCP_TOOL] CRITICAL ERROR in executePythonScript tool:", message, stack);
        if (sandbox) {
            try {
                await sandbox.close();
            } catch (closeError: unknown) {
                const closeMessage = closeError instanceof Error ? closeError.message : String(closeError);
                const closeStack = closeError instanceof Error ? closeError.stack : '';
                console.error("[PythonSandboxMCP_TOOL] Error closing sandbox after critical error:", closeMessage, closeStack);
            }
            sandbox = undefined;
        }
        // It's important for the MCP call to actually throw an error if the tool execution fails.
        // This allows the MCPClientWrapper and subsequently the LLMExecutor to handle it as a tool failure.
        throw new Error(`PythonSandboxMCP_TOOL executePythonScript failed: ${message}`);
    }
  }
});

async function main() {
  try {
    await connectToParentIPC();
  } catch (err: unknown) { // Ensure 'err' is typed or cast to 'any' if needed
    const message = err instanceof Error ? err.message : String(err);
    const stack = err instanceof Error ? err.stack : '';
    console.error("[PythonSandboxMCP_MAIN] CRITICAL ERROR during connectToParentIPC():", message, stack);
    // Server will continue but proxying might not work.
  }

  // Local tools (executeShellCommand, executePythonScript) are added to 'server' here.
  // (The addTool calls are already above, this is just a comment for clarity on structure)

  server.start({
    transportType: "stdio",
  });

  // The original log below might be too late if server.start() is async or has internal waits.
  // console.log("[PythonSandboxMCP] PythonSandbox MCP Server initialized and waiting for client connections to initialize sandbox.");

  process.on('SIGINT', async () => {
    console.error("Received SIGINT. Closing server..."); // Keep existing SIGINT handler logic
    if (sandbox) {
      await sandbox.close();
    }
    if (ipcSocket && !ipcSocket.destroyed) {
      ipcSocket.destroy();
    }
    process.exit(0);
  });
}

server.on("connect", async () => {
  
});

server.on("disconnect", async () => {

});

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
