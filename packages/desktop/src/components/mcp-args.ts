/** The MCP form's text boxes for a stdio server's arguments and environment. */

/**
 * Command-line arguments from one line of text, split at whitespace outside
 * quotes: `--root "/data/My Models"` is two arguments. Inside double quotes
 * a backslash escapes a double quote or a backslash; single quotes take everything literally.
 */
export function parseArgs(text: string): string[] {
  const args: string[] = [];
  let current = '';
  let inArg = false;
  let quote: '"' | "'" | null = null;
  for (let i = 0; i < text.length; i++) {
    const ch = text[i];
    if (quote) {
      if (ch === quote) quote = null;
      else if (quote === '"' && ch === '\\' && (text[i + 1] === '"' || text[i + 1] === '\\')) current += text[++i];
      else current += ch;
    } else if (ch === '"' || ch === "'") {
      quote = ch;
      inArg = true;
    } else if (/\s/.test(ch)) {
      if (inArg) args.push(current);
      current = '';
      inArg = false;
    } else {
      current += ch;
      inArg = true;
    }
  }
  if (inArg) args.push(current);
  return args;
}

/** The arguments as one line that `parseArgs` reads back unchanged. */
export function formatArgs(args: readonly string[]): string {
  return args
    .map((arg) => (arg !== '' && !/[\s"'\\]/.test(arg) ? arg : `"${arg.replace(/[\\"]/g, (c) => `\\${c}`)}"`))
    .join(' ');
}

/** KEY=value lines; a line that is not one is reported, not dropped. */
export function parseEnvLines(text: string): { env: Record<string, string>; invalid: string[] } {
  const env: Record<string, string> = {};
  const invalid: string[] = [];
  for (const raw of text.split('\n')) {
    const line = raw.trim();
    if (!line) continue;
    const eq = line.indexOf('=');
    const key = eq === -1 ? '' : line.slice(0, eq).trim();
    if (!key || /\s/.test(key)) {
      invalid.push(line);
      continue;
    }
    env[key] = line.slice(eq + 1).trim();
  }
  return { env, invalid };
}
