/**
 * Ability Registry
 *
 * Manages the mapping between abilities and MCP servers/tools.
 * This registry is populated from mcp.json configuration and tool discovery.
 */

import type { Tool } from '../classes/LLMExecutor.js';
import type {
  AbilityIdentifier,
  AbilityPattern,
  AbilityMapping,
  ToolWithAbilities,
} from '../types/ability.js';
import { matchesAbility, hasMatchingAbility } from '../types/ability.js';

/**
 * Entry in the ability registry.
 */
export interface AbilityRegistryEntry {
  /** The ability pattern */
  ability: AbilityPattern;
  /** Server name that provides this ability */
  serverName: string;
  /** Specific tool names that provide this ability (empty = all tools from server) */
  toolNames: string[];
  /** Description of the ability */
  description?: string;
}

/**
 * Tool entry with its abilities.
 */
export interface ToolEntry {
  /** Tool definition */
  tool: Tool;
  /** Server name */
  serverName: string;
  /** Abilities this tool provides */
  abilities: AbilityIdentifier[];
}

/**
 * Ability Registry - manages ability-to-tool mappings.
 */
export class AbilityRegistry {
  /** Ability entries by ability pattern */
  private abilityEntries: Map<AbilityPattern, AbilityRegistryEntry[]> = new Map();

  /** Tool entries by tool name */
  private toolEntries: Map<string, ToolEntry> = new Map();

  /** Tools by server name */
  private toolsByServer: Map<string, ToolEntry[]> = new Map();

  /**
   * Register abilities from an MCP server configuration.
   *
   * @param serverName - Name of the MCP server
   * @param abilities - Ability mappings from the server configuration
   */
  registerServerAbilities(serverName: string, abilities: AbilityMapping[]): void {
    for (const mapping of abilities) {
      const entry: AbilityRegistryEntry = {
        ability: mapping.ability,
        serverName,
        toolNames: mapping.tools || [],
        description: mapping.description,
      };

      // Add to ability entries map
      const existing = this.abilityEntries.get(mapping.ability) || [];
      existing.push(entry);
      this.abilityEntries.set(mapping.ability, existing);
    }
  }

  /**
   * Register a tool with its abilities.
   *
   * @param tool - Tool definition
   * @param serverName - Server that provides this tool
   * @param abilities - Abilities this tool provides
   */
  registerTool(tool: Tool, serverName: string, abilities: AbilityIdentifier[]): void {
    const entry: ToolEntry = {
      tool,
      serverName,
      abilities,
    };

    // Register by tool name
    this.toolEntries.set(tool.name, entry);

    // Register by server
    const serverTools = this.toolsByServer.get(serverName) || [];
    serverTools.push(entry);
    this.toolsByServer.set(serverName, serverTools);
  }

  /**
   * Get all abilities a tool provides.
   *
   * @param toolName - Name of the tool
   * @returns Array of abilities the tool provides
   */
  getAbilitiesForTool(toolName: string): AbilityIdentifier[] {
    const entry = this.toolEntries.get(toolName);
    if (entry) {
      return entry.abilities;
    }

    // If tool not directly registered, check ability entries.
    // Matching mirrors MCPClientWrapper.toolMatchesAnyPattern so the
    // fallback path treats `["*"]` and glob patterns the same way the
    // primary registration path does.
    const abilities: AbilityIdentifier[] = [];
    for (const [ability, entries] of this.abilityEntries) {
      for (const entry of entries) {
        if (matchesPatternList(toolName, entry.toolNames)) {
          if (!abilities.includes(ability)) {
            abilities.push(ability);
          }
        }
      }
    }

    return abilities;
  }

  /**
   * Get all tools that provide a specific ability.
   *
   * @param abilityPattern - The ability pattern to match
   * @returns Array of tool entries that provide the ability
   */
  getToolsForAbility(abilityPattern: AbilityPattern): ToolEntry[] {
    const matchingTools: ToolEntry[] = [];

    // Check all registered tools
    for (const [, entry] of this.toolEntries) {
      if (hasMatchingAbility([abilityPattern], entry.abilities)) {
        matchingTools.push(entry);
      }
    }

    return matchingTools;
  }

  /**
   * Get all tools that provide any of the specified abilities.
   *
   * @param abilityPatterns - Array of ability patterns to match
   * @returns Array of tool entries that provide at least one of the abilities
   */
  getToolsForAbilities(abilityPatterns: AbilityPattern[]): ToolEntry[] {
    const matchingTools: ToolEntry[] = [];
    const seenTools = new Set<string>();

    for (const pattern of abilityPatterns) {
      const tools = this.getToolsForAbility(pattern);
      for (const tool of tools) {
        if (!seenTools.has(tool.tool.name)) {
          seenTools.add(tool.tool.name);
          matchingTools.push(tool);
        }
      }
    }

    return matchingTools;
  }

  /**
   * Get servers that provide a specific ability.
   *
   * @param abilityPattern - The ability pattern to match
   * @returns Array of server names that provide the ability
   */
  getServersForAbility(abilityPattern: AbilityPattern): string[] {
    const servers = new Set<string>();

    // Check ability entries
    for (const [ability, entries] of this.abilityEntries) {
      if (matchesAbility(ability, abilityPattern)) {
        for (const entry of entries) {
          servers.add(entry.serverName);
        }
      }
    }

    // Also check tool entries
    for (const [, entry] of this.toolEntries) {
      if (hasMatchingAbility([abilityPattern], entry.abilities)) {
        servers.add(entry.serverName);
      }
    }

    return Array.from(servers);
  }

  /**
   * Check if a specific ability is available.
   *
   * @param abilityPattern - The ability pattern to check
   * @returns true if at least one server/tool provides the ability
   */
  hasAbility(abilityPattern: AbilityPattern): boolean {
    return this.getServersForAbility(abilityPattern).length > 0;
  }

  /**
   * Get all registered abilities.
   *
   * @returns Array of all ability patterns registered
   */
  getAllAbilities(): AbilityPattern[] {
    const abilities = new Set<AbilityPattern>();

    // From ability entries
    for (const ability of this.abilityEntries.keys()) {
      abilities.add(ability);
    }

    // From tool entries
    for (const [, entry] of this.toolEntries) {
      for (const ability of entry.abilities) {
        abilities.add(ability);
      }
    }

    return Array.from(abilities);
  }

  /**
   * Get all tools for a specific server.
   *
   * @param serverName - Name of the server
   * @returns Array of tool entries for the server
   */
  getToolsForServer(serverName: string): ToolEntry[] {
    return this.toolsByServer.get(serverName) || [];
  }

  /**
   * Convert tool entries to Tool objects.
   *
   * @param entries - Array of tool entries
   * @returns Array of Tool objects
   */
  static toTools(entries: ToolEntry[]): Tool[] {
    return entries.map(entry => entry.tool);
  }

  /**
   * Convert tool entries to ToolWithAbilities objects.
   *
   * @param entries - Array of tool entries
   * @returns Array of ToolWithAbilities objects
   */
  static toToolsWithAbilities(entries: ToolEntry[]): ToolWithAbilities[] {
    return entries.map(entry => ({
      name: entry.tool.name,
      description: entry.tool.description,
      abilities: entry.abilities,
      serverName: entry.serverName,
    }));
  }

  /**
   * Clear all registered abilities and tools.
   */
  clear(): void {
    this.abilityEntries.clear();
    this.toolEntries.clear();
    this.toolsByServer.clear();
  }

  /**
   * Get a summary of the registry for debugging.
   */
  getSummary(): { abilities: number; tools: number; servers: number } {
    return {
      abilities: this.abilityEntries.size,
      tools: this.toolEntries.size,
      servers: this.toolsByServer.size,
    };
  }
}

/**
 * Global ability registry instance.
 */
let globalRegistry: AbilityRegistry | null = null;

/**
 * Get the global ability registry.
 */
export function getAbilityRegistry(): AbilityRegistry {
  if (!globalRegistry) {
    globalRegistry = new AbilityRegistry();
  }
  return globalRegistry;
}

/**
 * Reset the global ability registry (for testing).
 */
export function resetAbilityRegistry(): void {
  if (globalRegistry) {
    globalRegistry.clear();
  }
  globalRegistry = null;
}

/**
 * Match a tool name against one of mcp.json's tool-name patterns.
 *
 * `*` is a wildcard matching any sequence (including empty); other
 * characters are matched literally. Used by the fallback ability-
 * lookup path here and by MCPClientWrapper's primary registration
 * path (which re-implements the same rule). Duplicated rather than
 * imported to avoid the registry depending on the wrapper.
 */
function matchesPattern(toolName: string, pattern: string): boolean {
  if (pattern === '*') return true;
  if (!pattern.includes('*')) return pattern === toolName;
  const escaped = pattern.replace(/[.+?^${}()|[\]\\]/g, '\\$&').replace(/\*/g, '.*');
  return new RegExp(`^${escaped}$`).test(toolName);
}

/**
 * Empty pattern list = "all tools" (legacy shorthand). Otherwise the
 * union of every pattern's match.
 */
function matchesPatternList(toolName: string, patterns: string[]): boolean {
  if (patterns.length === 0) return true;
  return patterns.some((p) => matchesPattern(toolName, p));
}
