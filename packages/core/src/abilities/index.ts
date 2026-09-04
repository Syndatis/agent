/**
 * Ability System
 *
 * Exports for the ability-based tool selection system.
 */

// Registry
export {
  AbilityRegistry,
  getAbilityRegistry,
  resetAbilityRegistry,
  type AbilityRegistryEntry,
  type ToolEntry,
} from './AbilityRegistry.js';

// Tool filtering
export {
  createAbilityToolFilter,
  filterToolsByAbilities,
  getToolsWithAbilities,
  hasToolWithAbility,
  validateRequiredAbilities,
  createMissingAbilitiesError,
  type AbilityFilterOptions,
} from './AbilityToolFilter.js';

// Re-export types and utility functions from types module
export {
  matchesAbility,
  hasMatchingAbility,
  filterAbilitiesByPattern,
  isValidAbilityFormat,
  ABILITY_NAMESPACES,
  ABILITIES,
  type AbilityIdentifier,
  type AbilityPattern,
  type AbilityMapping,
  type McpServerAbilities,
  type ToolWithAbilities,
} from '../types/ability.js';
