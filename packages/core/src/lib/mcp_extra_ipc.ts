import * as net from 'net';
import { AddressInfo } from 'net';
import { randomBytes, timingSafeEqual } from 'node:crypto';
import process from 'process'; // Added for process.env access

import { MCPClientWrapper } from '../classes/MCPClientWrapper.js';

const debugEnabled = process.env.SYNDATIS_DEBUG_MCP === '1';
const debug = (...args: unknown[]): void => {
  if (debugEnabled) console.debug(...args);
};

export interface PythonSandboxIPCProxyControls {
  ipcPort: number;
  ipcToken: string;
  stop: () => Promise<void>;
}

export interface SetupMCPClientResult {
  mcpWrapper: MCPClientWrapper;
  activeStopIPCProxy: (() => Promise<void>) | null;
  activeCleanupResources: (() => Promise<void>) | null;
}

/**
 * Initializes MCPClientWrapper and sets up Python Sandbox environment if needed.
 * This function encapsulates logic previously in main.ts's start-chat and restore-session.
 */
export async function setupMCPClientWithPythonSandbox(
  selectedServerNames: string[],
  currentActiveStopIPCProxy: (() => Promise<void>) | null,
  currentActiveCleanupResources: (() => Promise<void>) | null
): Promise<SetupMCPClientResult> {
  let activeStopIPCProxy = currentActiveStopIPCProxy;
  let activeCleanupResources = currentActiveCleanupResources;
  let sandboxProxyEnv: Record<string, string> = {};

  const mcpWrapper = new MCPClientWrapper(selectedServerNames);

  // Python Sandbox specific setup
  if (selectedServerNames.includes('python-sandbox-server')) {
    console.log('[mcp_extra_ipc.setupMCPClientWithPythonSandbox] python-sandbox-server is selected. Preparing environment...');
    // Clean up any existing proxy and resources first
    if (activeStopIPCProxy) {
      console.log('[mcp_extra_ipc.setupMCPClientWithPythonSandbox] Stopping previous Python Sandbox IPC proxy...');
      await activeStopIPCProxy();
      activeStopIPCProxy = null;
    }
    if (activeCleanupResources) {
      console.log('[mcp_extra_ipc.setupMCPClientWithPythonSandbox] Cleaning up previous Python Sandbox resources...');
      await activeCleanupResources();
      activeCleanupResources = null;
    }

    console.log('[mcp_extra_ipc.setupMCPClientWithPythonSandbox] Setting up Python Sandbox proxy environment...');
    const proxySetup = await mcpWrapper.preparePythonSandboxProxyEnvironment();
    sandboxProxyEnv = {
      PROXY_IPC_PORT: String(proxySetup.ipcPort),
      PROXY_IPC_TOKEN: proxySetup.ipcToken,
      MCP_EXTERNAL_TOOLS_PATH: proxySetup.externalToolsJsonPath,
    };
    activeStopIPCProxy = proxySetup.stopIPCProxy;
    activeCleanupResources = proxySetup.cleanupTemporaryResources;
    console.log(`[mcp_extra_ipc.setupMCPClientWithPythonSandbox] Python Sandbox proxy env prepared: IPC Port=${proxySetup.ipcPort}, Tools Path=${proxySetup.externalToolsJsonPath}`);
  }

  await mcpWrapper.initializeClients(undefined, {
    'python-sandbox-server': sandboxProxyEnv,
  });
  console.log(`[mcp_extra_ipc.setupMCPClientWithPythonSandbox] MCP Clients initialized for servers: ${selectedServerNames.join(', ')} with isolated proxy credentials.`);

  const externalToolsPath = sandboxProxyEnv.MCP_EXTERNAL_TOOLS_PATH;
  if (selectedServerNames.includes('python-sandbox-server') && externalToolsPath) {
    const otherSelectedServers = selectedServerNames.filter(name => name !== 'python-sandbox-server');
    console.log(`[mcp_extra_ipc.setupMCPClientWithPythonSandbox] Finalizing external tools config for Python Sandbox. Other servers: ${otherSelectedServers.join(', ')}`);
    await mcpWrapper.finalizeExternalToolsConfigForPythonSandbox(
      externalToolsPath,
      otherSelectedServers,
      undefined // Allow all tools from otherSelectedServers
    );
    console.log('[mcp_extra_ipc.setupMCPClientWithPythonSandbox] External tools config for Python Sandbox finalized.');
  }

  return {
    mcpWrapper,
    activeStopIPCProxy,
    activeCleanupResources,
  };
}

export function startPythonSandboxIPCProxy(mcpClientWrapper: MCPClientWrapper): Promise<PythonSandboxIPCProxyControls> {
  return new Promise((resolvePromise, rejectPromise) => {
    const connectedSockets = new Set<net.Socket>();
    const ipcServer = net.createServer();
    const ipcToken = randomBytes(32).toString('base64url');
    const maxLineBytes = 1024 * 1024;

    const tokenMatches = (presented: unknown): boolean => {
      if (typeof presented !== 'string') return false;
      const expectedBytes = Buffer.from(ipcToken);
      const presentedBytes = Buffer.from(presented);
      return expectedBytes.length === presentedBytes.length &&
        timingSafeEqual(expectedBytes, presentedBytes);
    };

    ipcServer.on('error', (err) => {
      console.error('[PythonSandboxIPCProxy] TCP Server error:', err);
      rejectPromise(err); // Reject the main promise if server fails to start or has a major error
    });

    ipcServer.listen(0, '127.0.0.1', () => {
      const address = ipcServer.address() as AddressInfo;
      const ipcPort = address.port;
      console.log(`[PythonSandboxIPCProxy] TCP server for proxy IPC listening on port ${ipcPort}`);

      resolvePromise({
        ipcPort,
        ipcToken,
        stop: async () => {
          return new Promise<void>((resolveStop, rejectStop) => {
            console.log('[PythonSandboxIPCProxy] Stopping TCP server...');
            connectedSockets.forEach(socket => socket.destroy());
            connectedSockets.clear();
            ipcServer.close((err) => {
              if (err) {
                console.error('[PythonSandboxIPCProxy] Error closing TCP server:', err);
                rejectStop(err);
              } else {
                console.log('[PythonSandboxIPCProxy] TCP server closed.');
                resolveStop();
              }
            });
          });
        },
      });
    });

    ipcServer.on('connection', (socket) => {
      console.log('[PythonSandboxIPCProxy] Python sandbox server connected via TCP.');
      connectedSockets.add(socket);
      let ipcRequestBuffer = '';

      socket.on('data', async (data: Buffer) => {
        ipcRequestBuffer += data.toString();
        if (Buffer.byteLength(ipcRequestBuffer) > maxLineBytes && !ipcRequestBuffer.includes('\n')) {
          socket.destroy(new Error('Python sandbox IPC request exceeded the 1 MiB line limit.'));
          return;
        }
        let newlineIndex;
        while ((newlineIndex = ipcRequestBuffer.indexOf('\n')) >= 0) {
          const line = ipcRequestBuffer.substring(0, newlineIndex);
          ipcRequestBuffer = ipcRequestBuffer.substring(newlineIndex + 1);

          if (line.startsWith('MCP_PROXY_REQUEST:')) {
            let callId = 'invalid-request';
            try {
              if (Buffer.byteLength(line) > maxLineBytes) {
                throw new Error('Proxy request exceeded the 1 MiB line limit.');
              }
              const requestPayload = JSON.parse(line.substring('MCP_PROXY_REQUEST:'.length)) as Record<string, unknown>;
              const rawCallId = requestPayload.callId;
              const { toolName, serverName, args, token } = requestPayload;
              if (!tokenMatches(token)) throw new Error('Unauthorized Python sandbox proxy request.');
              if (typeof rawCallId !== 'string' || rawCallId.length < 1 || rawCallId.length > 256) {
                throw new Error('Invalid proxy call id.');
              }
              callId = rawCallId;
              if (typeof serverName !== 'string' || typeof toolName !== 'string') {
                throw new Error('Proxy requests require string serverName and toolName fields.');
              }
              if (serverName === 'python-sandbox-server') {
                throw new Error('The Python sandbox cannot proxy calls back into itself.');
              }
              if (!args || typeof args !== 'object' || Array.isArray(args)) {
                throw new Error('Proxy tool arguments must be an object.');
              }
              if (!mcpClientWrapper.canProxyToolToPythonSandbox(serverName, toolName)) {
                throw new Error(`Tool '${toolName}' is not exported for proxy server '${serverName}'.`);
              }
              debug(`[PythonSandboxIPCProxy_TCP_RECV] Request for callId ${callId}: tool=${toolName}, server=${serverName}`);

              let resultPayload;
              try {
                const toolResult = await mcpClientWrapper.executeTool(
                  serverName,
                  toolName,
                  args as Record<string, unknown>,
                );
                debug(`[PythonSandboxIPCProxy_TCP_EXEC_RESULT] Completed callId ${callId}, tool ${toolName} on ${serverName}`);
                resultPayload = { callId, result: toolResult };
              } catch (executionError: unknown) {
                console.error(`[PythonSandboxIPCProxy] Error executing proxied tool ${toolName} via TCP:`, executionError);
                const message = executionError instanceof Error ? executionError.message : String(executionError);
                resultPayload = { callId, error: { message } };
              }
              debug(`[PythonSandboxIPCProxy_TCP_SEND_RESP] Sending response for callId ${callId}`);
              socket.write(`MCP_PROXY_RESPONSE:${JSON.stringify(resultPayload)}\n`);
            } catch (requestError) {
              const message = requestError instanceof Error ? requestError.message : String(requestError);
              socket.write(`MCP_PROXY_RESPONSE:${JSON.stringify({ callId, error: { message } })}\n`);
            }
          } else if (line.trim().length > 0) {
            debug('[PythonSandboxIPCProxy] Received a non-proxy message on the TCP socket.');
          }
        }
      });

      socket.on('error', (err) => {
        console.error('[PythonSandboxIPCProxy] TCP socket error with python_sandbox_mcp_server:', err);
        connectedSockets.delete(socket);
      });

      socket.on('close', () => {
        console.log('[PythonSandboxIPCProxy] Python sandbox server TCP connection closed.');
        connectedSockets.delete(socket);
      });
    });

    // Handle server 'error' event specifically for the initial listen phase as well
    // This is a bit redundant with the top-level 'error' handler but ensures listen errors are caught by the promise
    const initialListenErrorHandler = (err: Error) => {
        console.error('[PythonSandboxIPCProxy] Failed to start TCP server during listen:', err);
        ipcServer.removeListener('error', initialListenErrorHandler); // Clean up this specific listener
        rejectPromise(err);
    };
    ipcServer.once('error', initialListenErrorHandler);
    // If listen succeeds, the 'listening' event will fire and resolvePromise will be called.
    // At that point, we can remove this specific error handler for the listen phase.
    ipcServer.once('listening', () => {
        ipcServer.removeListener('error', initialListenErrorHandler);
    });

  });
}
