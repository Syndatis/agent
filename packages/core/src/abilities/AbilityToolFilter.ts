/**
 * Ability Tool Filter
 *
 * Filters tools based on required abilities for workflow states.
 * Integrates with the existing tool use filter mechanism.
 */

import type { Tool, ToolCall, ToolFilterResponse } from '../classes/LLMExecutor.js';
import type { AbilityPattern } from '../types/ability.js';
import { hasMatchingAbility } from '../types/ability.js';

import { AbilityRegistry, getAbilityRegistry } from './AbilityRegistry.js';

/**
 * Options for ability-based tool filtering.
 */
export interface AbilityFilterOptions {
  /** Required abilities - only tools providing these are allowed */
  requiredAbilities?: AbilityPattern[];
  /** Blocked abilities - tools providing these are blocked */
  blockedAbilities?: AbilityPattern[];
  /** Additional tool names to always allow (e.g., transition tools) */
  alwaysAllowTools?: string[];
  /** Additional tool names to always block */
  alwaysBlockTools?: string[];
  /** Custom error message when tool is blocked */
  blockMessage?: string;
  /** Registry to use (defaults to global) */
  registry?: AbilityRegistry;
}

/**
 * Create a tool filter function based on abilities.
 *
 * This can be used with LLMExecutor.setToolUseFilter().
 *
 * @param options - Filter options
 * @returns Tool filter function
 */
export function createAbilityToolFilter(options: AbilityFilterOptions): (toolCall: ToolCall) => ToolFilterResponse {
  const registry = options.registry || getAbilityRegistry();

  return (toolCall: ToolCall): ToolFilterResponse => {
    const toolName = toolCall.name;

    // Check always-allow list first
    if (options.alwaysAllowTools?.includes(toolName)) {
      return { allowUse: true };
    }

    // Check always-block list
    if (options.alwaysBlockTools?.includes(toolName)) {
      return {
        allowUse: false,
        response: options.blockMessage || `Tool '${toolName}' is not available in this state`,
      };
    }

    // Get abilities for this tool
    const toolAbilities = registry.getAbilitiesForTool(toolName);

    // If no abilities registered for tool, check if it might be a transition tool
    // Transition tools have no abilities but should be handled by alwaysAllowTools
    if (toolAbilities.length === 0) {
      // Allow if no required abilities specified (permissive mode)
      if (!options.requiredAbilities || options.requiredAbilities.length === 0) {
        return { allowUse: true };
      }

      // Block tool with no known abilities when abilities are required
      return {
        allowUse: false,
        response: options.blockMessage || `Tool '${toolName}' does not provide any of the required abilities`,
      };
    }

    // Check blocked abilities
    if (options.blockedAbilities && options.blockedAbilities.length > 0) {
      if (hasMatchingAbility(options.blockedAbilities, toolAbilities)) {
        return {
          allowUse: false,
          response: options.blockMessage || `Tool '${toolName}' provides a blocked ability`,
        };
      }
    }

    // Check required abilities
    if (options.requiredAbilities && options.requiredAbilities.length > 0) {
      if (!hasMatchingAbility(options.requiredAbilities, toolAbilities)) {
        return {
          allowUse: false,
          response: options.blockMessage || `Tool '${toolName}' does not provide any of the required abilities: ${options.requiredAbilities.join(', ')}`,
        };
      }
    }

    // Tool passes all checks
    return { allowUse: true };
  };
}

/**
 * Filter a list of tools based on abilities.
 *
 * @param tools - Tools to filter
 * @param options - Filter options
 * @returns Filtered list of tools
 */
export function filterToolsByAbilities(tools: Tool[], options: AbilityFilterOptions): Tool[] {
  const registry = options.registry || getAbilityRegistry();

  return tools.filter(tool => {
    // Check always-allow list
    if (options.alwaysAllowTools?.includes(tool.name)) {
      return true;
    }

    // Check always-block list
    if (options.alwaysBlockTools?.includes(tool.name)) {
      return false;
    }

    // Get abilities for this tool
    const toolAbilities = registry.getAbilitiesForTool(tool.name);

    // If no abilities registered, allow if no required abilities specified
    if (toolAbilities.length === 0) {
      return !options.requiredAbilities || options.requiredAbilities.length === 0;
    }

    // Check blocked abilities
    if (options.blockedAbilities && options.blockedAbilities.length > 0) {
      if (hasMatchingAbility(options.blockedAbilities, toolAbilities)) {
        return false;
      }
    }

    // Check required abilities
    if (options.requiredAbilities && options.requiredAbilities.length > 0) {
      return hasMatchingAbility(options.requiredAbilities, toolAbilities);
    }

    return true;
  });
}

/**
 * Get tools that provide specific abilities from a list.
 *
 * @param tools - Tools to check
 * @param abilities - Required abilities
 * @param registry - Optional registry (defaults to global)
 * @returns Tools that provide at least one of the abilities
 */
export function getToolsWithAbilities(
  tools: Tool[],
  abilities: AbilityPattern[],
  registry?: AbilityRegistry
): Tool[] {
  const reg = registry || getAbilityRegistry();

  return tools.filter(tool => {
    const toolAbilities = reg.getAbilitiesForTool(tool.name);
    return hasMatchingAbility(abilities, toolAbilities);
  });
}

/**
 * Check if any tool in a list provides a specific ability.
 *
 * @param tools - Tools to check
 * @param ability - Ability to look for
 * @param registry - Optional registry (defaults to global)
 * @returns true if at least one tool provides the ability
 */
export function hasToolWithAbility(
  tools: Tool[],
  ability: AbilityPattern,
  registry?: AbilityRegistry
): boolean {
  const reg = registry || getAbilityRegistry();

  return tools.some(tool => {
    const toolAbilities = reg.getAbilitiesForTool(tool.name);
    return hasMatchingAbility([ability], toolAbilities);
  });
}

/**
 * Validate that all required abilities are available.
 *
 * @param requiredAbilities - Abilities that must be available
 * @param registry - Optional registry (defaults to global)
 * @returns Array of missing abilities (empty if all are available)
 */
export function validateRequiredAbilities(
  requiredAbilities: AbilityPattern[],
  registry?: AbilityRegistry
): AbilityPattern[] {
  const reg = registry || getAbilityRegistry();
  const missing: AbilityPattern[] = [];

  for (const ability of requiredAbilities) {
    if (!reg.hasAbility(ability)) {
      missing.push(ability);
    }
  }

  return missing;
}

/**
 * Create an error message for missing abilities.
 *
 * @param missingAbilities - Abilities that are missing
 * @returns Error message
 */
export function createMissingAbilitiesError(missingAbilities: AbilityPattern[]): string {
  if (missingAbilities.length === 0) {
    return '';
  }

  if (missingAbilities.length === 1) {
    return `No MCP server provides the required ability: ${missingAbilities[0]}`;
  }

  return `No MCP servers provide the following required abilities: ${missingAbilities.join(', ')}`;
}
