/**
 * @syndatis-agent/harness
 *
 * A set of parametrizable tools for development workflows.
 * These tools can be plugged into the state machine system
 * for use in automated development pipelines.
 */

// Export all tools
export * from './tools/index.js';

// Export utilities
export * from './lib/architecture-detector.js';
export * from './lib/file-utils.js';
export * from './lib/shell-utils.js';
export * from './lib/HarnessProviderExecutor.js';

// Export types
export * from './types/index.js';

/**
 * Get all available harness tools.
 *
 * @example
 * ```typescript
 * import { getAllTools } from '@syndatis-agent/harness';
 * 
 * const tools = getAllTools();
 * executor.addTools(tools);
 * ```
 */
export { getAllTools } from './tools/index.js';
