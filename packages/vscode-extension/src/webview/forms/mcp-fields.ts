/**
 * The MCP server form. Its fields depend on the transport: a stdio server is
 * a command line, an http / sse server is a URL and the headers sent with
 * every request. Kept apart from the renderer so it can be tested.
 */
import type { Field } from './fields';

export const MCP_TRANSPORTS = ['stdio', 'http', 'sse'] as const;
export type McpTransport = (typeof MCP_TRANSPORTS)[number];

export function transportOf(type: unknown): McpTransport {
  if (type === 'http' || type === 'streamable-http') return 'http';
  if (type === 'sse') return 'sse';
  return 'stdio';
}

const HINTS: Record<McpTransport, string> = {
  stdio: 'stdio: launched on the server machine. http: Streamable HTTP at a URL (falls back to SSE). sse: the older HTTP+SSE protocol.',
  http: 'Streamable HTTP at a URL. A server that only speaks the older protocol is retried over SSE.',
  sse: 'The older HTTP+SSE protocol: an event stream at the URL.',
};

/** `Name: value` per line; lines without a name are skipped. */
export function parseHeaderLines(raw: string): Record<string, string> {
  const headers: Record<string, string> = {};
  for (const line of raw.split('\n')) {
    const trimmed = line.trim();
    const colon = trimmed.indexOf(':');
    if (colon <= 0) continue;
    const name = trimmed.slice(0, colon).trim();
    if (!name || /\s/.test(name)) continue;
    headers[name] = trimmed.slice(colon + 1).trim();
  }
  return headers;
}

export function formatHeaderLines(v: unknown): string {
  return v && typeof v === 'object'
    ? Object.entries(v as Record<string, string>)
        .map(([k, val]) => `${k}: ${val}`)
        .join('\n')
    : '';
}

export function mcpServerFields(type: unknown): Field[] {
  const transport = transportOf(type);
  const head: Field[] = [
    {
      key: 'name',
      label: 'Name',
      type: 'text',
      required: true,
      lockedInEdit: true,
      hint: 'Referenced by personas and chat sessions.',
    },
    {
      key: 'type',
      label: 'Transport',
      type: 'select',
      options: [...MCP_TRANSPORTS],
      hint: HINTS[transport],
    },
  ];

  if (transport !== 'stdio') {
    return [
      ...head,
      {
        key: 'url',
        label: 'URL',
        type: 'text',
        required: true,
        placeholder: transport === 'sse' ? 'https://mcp.example.com/sse' : 'https://mcp.example.com/mcp',
        hint: "The server's MCP endpoint, reached from the machine the Syndatis server runs on.",
      },
      {
        key: 'headers',
        label: 'Headers',
        type: 'lines',
        rows: 3,
        placeholder: 'Authorization: Bearer ${MY_MCP_TOKEN}',
        hint: 'One Name: value per line. ${VAR} is replaced from the Syndatis server\'s environment.',
        parse: parseHeaderLines,
        format: formatHeaderLines,
      },
    ];
  }

  return [
    ...head,
    {
      key: 'command',
      label: 'Command',
      type: 'text',
      required: true,
      placeholder: 'npx',
    },
    {
      key: 'args',
      label: 'Arguments',
      type: 'lines',
      rows: 4,
      hint: 'One argument per line.',
      parse: (raw) =>
        raw
          .split('\n')
          .map((l) => l.trim())
          .filter(Boolean),
      format: (v) => (Array.isArray(v) ? (v as string[]).join('\n') : ''),
    },
    {
      key: 'env',
      label: 'Environment',
      type: 'lines',
      rows: 4,
      hint: 'One KEY=value per line.',
      parse: (raw) => {
        const env: Record<string, string> = {};
        for (const line of raw.split('\n')) {
          const trimmed = line.trim();
          if (!trimmed) continue;
          const eq = trimmed.indexOf('=');
          if (eq <= 0) continue;
          env[trimmed.slice(0, eq).trim()] = trimmed.slice(eq + 1).trim();
        }
        return env;
      },
      format: (v) =>
        v && typeof v === 'object'
          ? Object.entries(v as Record<string, string>)
              .map(([k, val]) => `${k}=${val}`)
              .join('\n')
          : '',
    },
  ];
}

const STDIO_ONLY = ['command', 'args', 'env'];
const REMOTE_ONLY = ['url', 'headers'];

/**
 * Keep only the fields the chosen transport uses: a server switched from
 * stdio to http must not keep a stale command that reads as its own.
 */
export function cleanMcpServer(value: Record<string, unknown>): Record<string, unknown> {
  const transport = transportOf(value.type);
  const drop = transport === 'stdio' ? REMOTE_ONLY : STDIO_ONLY;
  const out: Record<string, unknown> = {};
  for (const [k, v] of Object.entries(value)) if (!drop.includes(k)) out[k] = v;
  out.type = transport;
  return out;
}

/** The test result line: which protocol answered and how many tools it has. */
export function describeMcpTest(result: { ok: boolean; toolCount?: number; transport?: string }): string {
  if (!result.ok) return 'Server did not respond.';
  const over = result.transport === 'http' ? ' over Streamable HTTP' : result.transport === 'sse' ? ' over SSE' : result.transport === 'stdio' ? ' over stdio' : '';
  const tools = result.toolCount === undefined ? '' : ` · ${result.toolCount} ${result.toolCount === 1 ? 'tool' : 'tools'}`;
  return `Connected${over}${tools}.`;
}
