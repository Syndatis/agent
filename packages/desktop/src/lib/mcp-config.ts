/**
 * The pieces of the MCP server editor that are not markup: transport names,
 * the headers text box, and what a server's row says it connects to.
 */
import type { McpServerConfig } from './api';

export type McpTransport = 'stdio' | 'http' | 'sse';

export const TRANSPORT_OPTIONS: Array<{ value: McpTransport; label: string; help: string }> = [
  {
    value: 'stdio',
    label: 'stdio (local process)',
    help: 'Launched on the server machine and spoken to over standard I/O.',
  },
  {
    value: 'http',
    label: 'Streamable HTTP (remote)',
    help: 'A server at a URL, current MCP protocol. Falls back to SSE if the server only speaks that.',
  },
  {
    value: 'sse',
    label: 'SSE (remote, older protocol)',
    help: 'A server at a URL speaking the 2024 HTTP+SSE protocol.',
  },
];

/** The transport a stored config uses; `streamable-http` is the same as `http`. */
export function transportOf(config: Pick<McpServerConfig, 'type'>): McpTransport {
  if (config.type === 'http' || config.type === 'streamable-http') return 'http';
  if (config.type === 'sse') return 'sse';
  return 'stdio';
}

export function isRemote(config: Pick<McpServerConfig, 'type'>): boolean {
  return transportOf(config) !== 'stdio';
}

/** Parse `Name: value` lines. A line without a colon is reported, not dropped. */
export function parseHeaders(text: string): { headers: Record<string, string>; invalid: string[] } {
  const headers: Record<string, string> = {};
  const invalid: string[] = [];
  for (const raw of text.split('\n')) {
    const line = raw.trim();
    if (!line) continue;
    const colon = line.indexOf(':');
    const name = colon === -1 ? '' : line.slice(0, colon).trim();
    if (!name || /\s/.test(name)) {
      invalid.push(line);
      continue;
    }
    headers[name] = line.slice(colon + 1).trim();
  }
  return { headers, invalid };
}

export function formatHeaders(headers: Record<string, string> | undefined): string {
  return Object.entries(headers ?? {})
    .map(([k, v]) => `${k}: ${v}`)
    .join('\n');
}

/** What a server's row shows: its command line, or its URL. */
export function describeTarget(config: McpServerConfig): string {
  if (isRemote(config)) return config.url ?? '';
  const args = config.args ?? [];
  return [config.command ?? '', ...args].join(' ').trim();
}

export const TRANSPORT_LABEL: Record<McpTransport, string> = {
  stdio: 'stdio',
  http: 'Streamable HTTP',
  sse: 'SSE',
};

/** The line shown after a successful test. */
export function describeTestSuccess(result: { toolCount?: number; transport?: string }): string {
  const tools = result.toolCount === undefined ? '' : ` · ${result.toolCount} ${result.toolCount === 1 ? 'tool' : 'tools'}`;
  const over = result.transport && result.transport in TRANSPORT_LABEL ? ` over ${TRANSPORT_LABEL[result.transport as McpTransport]}` : '';
  return `Connected${over}${tools}`;
}
