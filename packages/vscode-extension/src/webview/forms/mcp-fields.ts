/**
 * The MCP server form. Its fields depend on the transport: a stdio server is
 * a command line, an http / sse server is a URL and the headers sent with
 * every request. Kept apart from the renderer so it can be tested.
 */
import {
  SAVED_VALUE_TEXT,
  showSavedValues,
  transportOf as storedTransport,
  withSavedValues,
  type McpServerConfig,
  type McpTransport,
} from '@syndatis-agent/api-client';

import type { Field } from './fields';

export type { McpTransport };

const MCP_TRANSPORTS: readonly McpTransport[] = ['stdio', 'http', 'sse'];

/** The transport a form's `type` value names, by api-client's rule (`streamable-http` is `http`). */
export function transportOf(type: unknown): McpTransport {
  return storedTransport({ type: typeof type === 'string' ? (type as McpServerConfig['type']) : undefined });
}

const HINTS: Record<McpTransport, string> = {
  stdio: 'stdio: launched on the server machine. http: Streamable HTTP at a URL (falls back to SSE). sse: the older HTTP+SSE protocol.',
  http: 'Streamable HTTP at a URL. A server that only speaks the older protocol is retried over SSE.',
  sse: 'The older HTTP+SSE protocol: an event stream at the URL.',
};

/**
 * The first header line that is not `Name: value` (a name without spaces, a
 * colon, then the value), worded for the form. Without this check such a line
 * was dropped silently, and the server saved without the header.
 */
export function headerLinesProblem(raw: string): string | undefined {
  const lines = raw.split('\n');
  for (let i = 0; i < lines.length; i += 1) {
    const trimmed = lines[i].trim();
    if (!trimmed) continue;
    const colon = trimmed.indexOf(':');
    const name = colon > 0 ? trimmed.slice(0, colon).trim() : '';
    if (!name) return `Line ${i + 1} is not "Name: value": ${trimmed}`;
    if (/\s/.test(name)) return `Line ${i + 1}: a header name has no spaces ("${name}").`;
  }
  return undefined;
}

/** `Name: value` per line; a line that is not one is skipped (the form reports it, see `headerLinesProblem`). */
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

/** `KEY=value` per line; a line without a key is skipped. */
export function parseEnvLines(raw: string): Record<string, string> {
  const env: Record<string, string> = {};
  for (const line of raw.split('\n')) {
    const trimmed = line.trim();
    if (!trimmed) continue;
    const eq = trimmed.indexOf('=');
    if (eq <= 0) continue;
    env[trimmed.slice(0, eq).trim()] = trimmed.slice(eq + 1).trim();
  }
  return env;
}

/** The lines of a map, each saved value shown as "(saved value, unchanged)", never as its placeholder. */
function formatLines(v: unknown, separator: string): string {
  if (!v || typeof v !== 'object') return '';
  return Object.entries(showSavedValues(v as Record<string, string>).shown)
    .map(([k, val]) => `${k}${separator}${val}`)
    .join('\n');
}

/**
 * The placeholders the server sent for a server's saved env and header
 * values, by key: a line still reading "(saved value, unchanged)" goes back
 * as its placeholder, which keeps the saved value.
 */
export interface SavedMcpValues {
  env: Record<string, string>;
  headers: Record<string, string>;
}

export function savedMcpValues(server: Record<string, unknown>): SavedMcpValues {
  const saved = (v: unknown) => showSavedValues(v && typeof v === 'object' ? (v as Record<string, string>) : undefined).saved;
  return { env: saved(server.env), headers: saved(server.headers) };
}

const SAVED_HINT = ` A saved value shows as ${SAVED_VALUE_TEXT} and is kept; replace that text to change it.`;

export function mcpServerFields(type: unknown, saved: SavedMcpValues = { env: {}, headers: {} }): Field[] {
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
        hint: `One Name: value per line. \${VAR} is replaced from the Syndatis server's environment.${SAVED_HINT}`,
        parse: (raw) => withSavedValues(parseHeaderLines(raw), saved.headers).values,
        format: (v) => formatLines(v, ': '),
        check: (raw) => headerLinesProblem(raw) ?? withSavedValues(parseHeaderLines(raw), saved.headers).problems[0],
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
      hint: `One KEY=value per line.${SAVED_HINT}`,
      parse: (raw) => withSavedValues(parseEnvLines(raw), saved.env).values,
      format: (v) => formatLines(v, '='),
      check: (raw) => withSavedValues(parseEnvLines(raw), saved.env).problems[0],
    },
  ];
}

const STDIO_ONLY = ['command', 'args', 'env'];
const REMOTE_ONLY = ['url', 'headers'];

/** The fields of the transports a server of `type` does not use. */
export function unusedMcpFields(type: unknown): readonly string[] {
  return transportOf(type) === 'stdio' ? REMOTE_ONLY : STDIO_ONLY;
}

/**
 * Keep only the fields the chosen transport uses: a server switched from
 * stdio to http must not keep a stale command that reads as its own.
 */
export function cleanMcpServer(value: Record<string, unknown>): Record<string, unknown> {
  const drop = unusedMcpFields(value.type);
  const out: Record<string, unknown> = {};
  for (const [k, v] of Object.entries(value)) if (!drop.includes(k)) out[k] = v;
  out.type = transportOf(value.type);
  return out;
}

/** The test result line: which protocol answered and how many tools it has. */
export function describeMcpTest(result: { ok: boolean; toolCount?: number; transport?: string }): string {
  if (!result.ok) return 'Server did not respond.';
  const over = result.transport === 'http' ? ' over Streamable HTTP' : result.transport === 'sse' ? ' over SSE' : result.transport === 'stdio' ? ' over stdio' : '';
  const tools = result.toolCount === undefined ? '' : ` · ${result.toolCount} ${result.toolCount === 1 ? 'tool' : 'tools'}`;
  return `Connected${over}${tools}.`;
}
