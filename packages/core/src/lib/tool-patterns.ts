/**
 * The one glob syntax for tool-name patterns: mcp.json's `abilities` lists
 * and the permission packs' rules. The whole name must match; `*` matches
 * any run of characters (none included), `?` exactly one, and every other
 * character only itself, so `foo.bar` or `foo(*)` mean what they say.
 * `@syndatis-agent/permissions` has the same matcher (`matchesPattern`): it
 * has no dependencies, so it cannot import this one.
 */
export function toolMatchesPattern(toolName: string, pattern: string): boolean {
  let p = 0;
  let v = 0;
  let star = -1;
  let retry = 0;
  while (v < toolName.length) {
    if (pattern[p] === '*') {
      star = p++;
      retry = v;
    } else if (pattern[p] === '?' || pattern[p] === toolName[v]) {
      p++;
      v++;
    } else if (star >= 0) {
      p = star + 1;
      v = ++retry;
    } else {
      return false;
    }
  }
  while (pattern[p] === '*') p++;
  return p === pattern.length;
}

/**
 * True when the tool name matches any pattern in the list, or when the list
 * is empty (the legacy "all tools" shorthand), so `["clear", "browser_*"]`
 * grants one tool plus a whole prefix family.
 */
export function toolMatchesAnyPattern(toolName: string, patterns: readonly string[]): boolean {
  if (patterns.length === 0) return true;
  return patterns.some((p) => toolMatchesPattern(toolName, p));
}
