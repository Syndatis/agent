/**
 * What a configuration form sends to the server. Kept apart from the
 * renderer so it can be tested.
 */
import type { Field } from './fields';
import { cleanMcpServer, unusedMcpFields } from './mcp-fields';

export type FormKind = 'connection' | 'persona' | 'mcpServer';

/** Drop empty optionals so the server stores absence, not empty strings. */
function withoutEmpty(value: Record<string, unknown>): Record<string, unknown> {
  const out: Record<string, unknown> = {};
  for (const [k, v] of Object.entries(value)) {
    if (v === undefined || v === null) continue;
    if (typeof v === 'string' && v.trim() === '') continue;
    if (Array.isArray(v) && v.length === 0) continue;
    if (typeof v === 'number' && Number.isNaN(v)) continue;
    out[k] = v;
  }
  return out;
}

function isEmptyCollection(v: unknown): boolean {
  if (v === undefined || v === null) return true;
  if (Array.isArray(v)) return v.length === 0;
  return typeof v === 'object' && Object.keys(v as object).length === 0;
}

/**
 * Fields whose empty value means "keep what is stored", not "clear it": a
 * connection's key (the form never shows the saved one) and a persona's
 * system prompt (empty means its prompt file, which the form does not load).
 */
const KEPT_WHEN_EMPTY: Record<FormKind, readonly string[]> = {
  connection: ['apiKey'],
  persona: ['systemPrompt'],
  mcpServer: [],
};

function isEmptyValue(v: unknown): boolean {
  return v === undefined || v === null || (typeof v === 'string' && v.trim() === '') || (typeof v === 'number' && Number.isNaN(v));
}

/**
 * The body of a create (`mode: 'create'`, also used for Test) or an edit.
 *
 * The server merges an edit into the stored object: a key left out keeps its
 * old value and `null` removes it. An edit therefore sends a list or map the
 * user emptied as `[]` or `{}`, a value the user cleared as `null`, and
 * `null` for the fields of the transport an MCP server no longer uses.
 */
export function formPayload(kind: FormKind, mode: 'create' | 'edit', value: Record<string, unknown>, fields: Field[]): Record<string, unknown> {
  const base = withoutEmpty(value);
  const out = kind === 'mcpServer' ? cleanMcpServer(base) : base;
  if (mode === 'create') return out;
  for (const field of fields) {
    if (field.type === 'info' || field.lockedInEdit) continue;
    const collection = field.type === 'checkboxes' || field.type === 'workflows' || (field.type === 'lines' && field.parse !== undefined);
    if (collection) {
      if (isEmptyCollection(value[field.key])) out[field.key] = field.parse ? field.parse('') : [];
    } else if (isEmptyValue(value[field.key]) && !KEPT_WHEN_EMPTY[kind].includes(field.key)) {
      out[field.key] = null;
    }
  }
  if (kind === 'mcpServer') {
    for (const key of unusedMcpFields(out.type)) out[key] = null;
  }
  return out;
}
