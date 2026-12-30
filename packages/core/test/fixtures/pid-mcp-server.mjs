// A stdio MCP server whose one tool answers with its process id, so a test can tell which client a call reached.
import { McpServer } from '@modelcontextprotocol/sdk/server/mcp.js';
import { StdioServerTransport } from '@modelcontextprotocol/sdk/server/stdio.js';

const mcp = new McpServer({ name: 'pid', version: '1.0.0' });
mcp.registerTool('browser_pid', { description: 'This server\'s process id' }, async () => ({ content: [{ type: 'text', text: `pid=${process.pid}` }] }));
await mcp.connect(new StdioServerTransport());
