/** Values as text for the inspector panes, tool rows and the phone. */

export interface PrettyJsonOptions {
  /** Read a string holding a JSON object or array as JSON, so it is shown indented rather than escaped. */
  parseJsonStrings?: boolean;
  /** Spaces per level; 0 puts it on one line. */
  indent?: number;
}

/** A value as text: a string as it is, anything else as JSON; empty for null and undefined. */
export function prettyJson(value: unknown, options: PrettyJsonOptions = {}): string {
  const indent = options.indent ?? 2;
  if (value === undefined || value === null) return '';
  if (typeof value === 'string') {
    if (!options.parseJsonStrings) return value;
    const trimmed = value.trim();
    if (!trimmed.startsWith('{') && !trimmed.startsWith('[')) return value;
    try {
      return JSON.stringify(JSON.parse(trimmed), null, indent);
    } catch {
      return value;
    }
  }
  try {
    return JSON.stringify(value, null, indent) ?? String(value);
  } catch {
    return String(value);
  }
}

/** A size in bytes as "512 B", "3.4 KB", "12 KB", "1.5 MB". */
export function formatBytes(bytes: number): string {
  if (bytes < 1024) return `${bytes} B`;
  if (bytes < 1024 * 1024) return `${(bytes / 1024).toFixed(bytes < 10 * 1024 ? 1 : 0)} KB`;
  return `${(bytes / (1024 * 1024)).toFixed(1)} MB`;
}
