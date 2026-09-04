/**
 * Ability System Types
 *
 * Abilities are hierarchical identifiers that describe what tools can do.
 * They enable capability-based tool selection in state machines.
 *
 * Format: namespace:action (e.g., "file:read", "shell:exec", "internet:search")
 * Wildcards: "file:*" matches all file abilities, "*" matches everything
 */

/**
 * Ability identifier using hierarchical colon-separated format.
 *
 * @example
 * - "file:read" - read files
 * - "file:write" - write files
 * - "shell:exec" - execute shell commands
 * - "internet:search" - search the web
 * - "internet:fetch" - fetch web pages
 * - "state_machine:run" - run subagent state machines
 */
export type AbilityIdentifier = string;

/**
 * Ability pattern for matching - supports wildcards.
 *
 * @example
 * - "file:read" - exact match
 * - "file:*" - matches file:read, file:write, file:delete, etc.
 * - "*" - matches everything
 */
export type AbilityPattern = string;

/**
 * Well-known ability namespaces
 */
export const ABILITY_NAMESPACES = {
  /** File system operations */
  FILE: 'file',
  /** Shell/command execution */
  SHELL: 'shell',
  /** Internet/network operations */
  INTERNET: 'internet',
  /** State machine/agent operations */
  STATE_MACHINE: 'state_machine',
  /** Database operations */
  DATABASE: 'database',
  /** Memory/storage operations */
  MEMORY: 'memory',
} as const;

/**
 * Well-known abilities
 */
export const ABILITIES = {
  // File abilities
  FILE_READ: 'file:read',
  FILE_WRITE: 'file:write',
  // Surgical find/replace edit (fs_edit), distinct from whole-file FILE_WRITE.
  // Wired by the file-system builtin plugin (file:edit → fs_edit); declared
  // here so it is discoverable alongside the rest of the file family.
  FILE_EDIT: 'file:edit',
  FILE_DELETE: 'file:delete',
  FILE_SEARCH: 'file:search',
  FILE_LIST: 'file:list',

  // Shell abilities
  SHELL_EXEC: 'shell:exec',

  // Internet abilities
  INTERNET_SEARCH: 'internet:search',
  INTERNET_FETCH: 'internet:fetch',
  INTERNET_SCRAPE: 'internet:scrape',

  // State machine abilities (built-in)
  STATE_MACHINE_SEARCH: 'state_machine:search',
  STATE_MACHINE_RUN: 'state_machine:run',

  // Database abilities
  DATABASE_QUERY: 'database:query',
  DATABASE_WRITE: 'database:write',

  // Workflow-memory abilities (built-in, see workflow-memory.ts)
  // memory:write   → memory_set tool
  // memory:remove  → memory_remove + memory_clear tools
  // (memory reads use the $memory()/$memory("key") prompt template syntax,
  //  not a tool, so memory:read is unused at present.)
  MEMORY_READ: 'memory:read',
  MEMORY_WRITE: 'memory:write',
  MEMORY_REMOVE: 'memory:remove',
} as const;

/**
 * Mapping from an ability to specific tools that provide it.
 * Used in MCP server configuration.
 */
export interface AbilityMapping {
  /** The ability this mapping provides */
  ability: AbilityPattern;
  /** Specific tool names that provide this ability (optional - if omitted, all tools from the server are considered) */
  tools?: string[];
  /** Description of what this ability does in the context of this server */
  description?: string;
}

/**
 * Extended MCP server configuration with abilities.
 * This extends the base MCP server config.
 */
export interface McpServerAbilities {
  /** Abilities this server provides */
  abilities?: AbilityMapping[];
}

/**
 * Tool with ability metadata
 */
export interface ToolWithAbilities {
  /** Tool name */
  name: string;
  /** Tool description */
  description?: string;
  /** Abilities this tool provides */
  abilities: AbilityIdentifier[];
  /** Server name that provides this tool */
  serverName: string;
}

/**
 * Check if an ability matches a pattern.
 *
 * @param ability - The ability to check (e.g., "file:read")
 * @param pattern - The pattern to match against (e.g., "file:*" or "file:read")
 * @returns true if the ability matches the pattern
 *
 * @example
 * matchesAbility("file:read", "file:read") // true - exact match
 * matchesAbility("file:read", "file:*") // true - wildcard match
 * matchesAbility("file:read", "*") // true - universal wildcard
 * matchesAbility("file:read", "shell:*") // false - different namespace
 */
export function matchesAbility(ability: AbilityIdentifier, pattern: AbilityPattern): boolean {
  // Universal wildcard
  if (pattern === '*') {
    return true;
  }

  const abilityParts = ability.split(':');
  const patternParts = pattern.split(':');

  for (let i = 0; i < patternParts.length; i++) {
    // Wildcard at this level matches everything from here
    if (patternParts[i] === '*') {
      return true;
    }

    // No more ability parts to match
    if (i >= abilityParts.length) {
      return false;
    }

    // Parts don't match
    if (abilityParts[i] !== patternParts[i]) {
      return false;
    }
  }

  // All pattern parts matched, check if ability has extra parts
  return abilityParts.length === patternParts.length;
}

/**
 * Check if any of the required abilities match any of the provided abilities.
 *
 * @param required - Abilities required by a state
 * @param provided - Abilities provided by a tool/server
 * @returns true if at least one required ability is provided
 */
export function hasMatchingAbility(
  required: AbilityPattern[],
  provided: AbilityIdentifier[]
): boolean {
  return required.some(req =>
    provided.some(prov => matchesAbility(prov, req))
  );
}

/**
 * Get all abilities that match a pattern from a list.
 *
 * @param pattern - The pattern to match
 * @param abilities - List of abilities to filter
 * @returns Abilities that match the pattern
 */
export function filterAbilitiesByPattern(
  pattern: AbilityPattern,
  abilities: AbilityIdentifier[]
): AbilityIdentifier[] {
  return abilities.filter(ability => matchesAbility(ability, pattern));
}

/**
 * Validate an ability identifier format.
 *
 * @param ability - The ability to validate
 * @returns true if the ability has valid format (namespace:action)
 */
export function isValidAbilityFormat(ability: string): boolean {
  // Must contain at least one colon
  if (!ability.includes(':')) {
    return false;
  }

  // Must not start or end with colon
  if (ability.startsWith(':') || ability.endsWith(':')) {
    return false;
  }

  // Parts must not be empty
  const parts = ability.split(':');
  return parts.every(part => part.length > 0);
}
