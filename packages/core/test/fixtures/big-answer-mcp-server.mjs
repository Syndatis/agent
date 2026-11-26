// A stdio MCP server whose answers exceed the SDK's default 10 MiB message cap (BIG_ANSWER_BYTES, default 12 MiB).
import { McpServer } from '@modelcontextprotocol/sdk/server/mcp.js';
import { StdioServerTransport } from '@modelcontextprotocol/sdk/server/stdio.js';

const bytes = Number(process.env.BIG_ANSWER_BYTES ?? 12 * 1024 * 1024);
const big = () => JSON.stringify(Array.from({ length: Math.ceil(bytes / 1024) }, () => 'x'.repeat(1020)));
const answer = async () => ({ content: [{ type: 'text', text: big() }] });

import { writeFileSync } from 'node:fs';

// Where a test can find this process, to check it was stopped.
if (process.env.PID_FILE) writeFileSync(process.env.PID_FILE, String(process.pid));

const mcp = new McpServer({ name: 'big-answer', version: '1.0.0' });
mcp.registerTool('big', { description: 'A large answer' }, answer);
// The knowledge engine's call that broke: an answer with every entry.
mcp.registerTool('list_object_types', { description: 'A large list' }, answer);
await mcp.connect(new StdioServerTransport());
