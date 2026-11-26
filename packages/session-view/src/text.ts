/** Small text helpers every surface shares. */

/** One line, at most `max` characters, cut with an ellipsis. */
export function clipLine(text: string, max = 100): string {
  const line = text.replace(/\s+/g, ' ').trim();
  return line.length > max ? `${line.slice(0, max - 1)}…` : line;
}

/** The last two parts of a path: enough to tell checkouts apart, short enough to read. */
export function shortPath(path: string): string {
  const parts = path.split('/').filter(Boolean);
  return parts.length > 2 ? `…/${parts.slice(-2).join('/')}` : path;
}
