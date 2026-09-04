import * as net from 'node:net';

import type { MCPClientWrapper } from '../../src/classes/MCPClientWrapper.js';
import { startPythonSandboxIPCProxy } from '../../src/lib/mcp_extra_ipc.js';

interface ProxyResponse {
  callId: string;
  result?: unknown;
  error?: { message: string };
}

function sendProxyRequest(port: number, payload: Record<string, unknown>): Promise<ProxyResponse> {
  return new Promise((resolve, reject) => {
    const socket = net.createConnection({ host: '127.0.0.1', port });
    let buffer = '';
    socket.once('error', reject);
    socket.on('connect', () => {
      socket.write(`MCP_PROXY_REQUEST:${JSON.stringify(payload)}\n`);
    });
    socket.on('data', (chunk) => {
      buffer += chunk.toString();
      const newline = buffer.indexOf('\n');
      if (newline < 0) return;
      const line = buffer.slice(0, newline);
      socket.end();
      resolve(JSON.parse(line.slice('MCP_PROXY_RESPONSE:'.length)) as ProxyResponse);
    });
  });
}

describe('Python sandbox IPC proxy', () => {
  test('requires its nonce and permits only advertised tools', async () => {
    const executeTool = vi.fn(async () => ({ content: 'ok' }));
    const wrapper = {
      canProxyToolToPythonSandbox: (serverName: string, toolName: string) =>
        serverName === 'search' && toolName === 'lookup',
      executeTool,
    } as unknown as MCPClientWrapper;
    const proxy = await startPythonSandboxIPCProxy(wrapper);

    try {
      const unauthenticated = await sendProxyRequest(proxy.ipcPort, {
        callId: 'unauthenticated',
        serverName: 'search',
        toolName: 'lookup',
        args: {},
      });
      expect(unauthenticated.error?.message).toMatch(/unauthorized/i);
      expect(executeTool).not.toHaveBeenCalled();

      const unadvertised = await sendProxyRequest(proxy.ipcPort, {
        callId: 'unadvertised',
        serverName: 'search',
        toolName: 'delete_everything',
        args: {},
        token: proxy.ipcToken,
      });
      expect(unadvertised.error?.message).toMatch(/not exported/i);
      expect(executeTool).not.toHaveBeenCalled();

      const allowed = await sendProxyRequest(proxy.ipcPort, {
        callId: 'allowed',
        serverName: 'search',
        toolName: 'lookup',
        args: { query: 'test' },
        token: proxy.ipcToken,
      });
      expect(allowed.result).toEqual({ content: 'ok' });
      expect(executeTool).toHaveBeenCalledWith('search', 'lookup', { query: 'test' });
    } finally {
      await proxy.stop();
    }
  });
});
