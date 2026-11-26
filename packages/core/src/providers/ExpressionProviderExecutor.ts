/**
 * Expression Provider Executor
 *
 * Executes JavaScript expressions with access to state parameters.
 */

import type {
  ExpressionProvider,
  ProviderResult,
  ProviderContext,
} from '../types/provider.js';

import { getSandbox, type SandboxContext } from './ExpressionSandbox.js';
import { BaseProviderExecutor, successResult, failureResult } from './ProviderExecutor.js';

/**
 * Default timeout for expression evaluation (5 seconds).
 */
const DEFAULT_TIMEOUT = 5000;

/**
 * Executor for expression providers.
 */
export class ExpressionProviderExecutor extends BaseProviderExecutor<ExpressionProvider> {
  /**
   * Execute a JavaScript expression.
   */
  async execute(provider: ExpressionProvider, context: ProviderContext): Promise<ProviderResult> {
    try {
      // Check if trusted expressions are allowed
      if (provider.trusted && !context.allowTrusted) {
        return failureResult(
          'Trusted expressions are not allowed in this workflow',
          { errorCode: 'UNTRUSTED', recoverable: false }
        );
      }

      // Get the sandbox
      const sandbox = await getSandbox();

      // Build sandbox context. `memory` is a snapshot of the
      // workflow's per-run key/value store — flattened here so the
      // sandbox can expose it as a plain object (bracket access)
      // without dragging in the WorkflowMemory class.
      const memorySnapshot: Record<string, string> = {};
      if (context.memory) {
        for (const [k, v] of context.memory.entries()) memorySnapshot[k] = v;
      }
      const sandboxContext: SandboxContext = {
        params: context.params as Map<string, unknown>,
        result: context.result,
        memory: memorySnapshot,
      };

      // Execute the expression
      const result = await sandbox.evaluate(
        provider.expression,
        sandboxContext,
        {
          timeout: DEFAULT_TIMEOUT,
          trusted: provider.trusted ?? false,
        }
      );

      if (!result.success) {
        return failureResult(
          result.error || 'Expression evaluation failed',
          { errorCode: 'EVAL_ERROR', recoverable: false }
        );
      }

      return successResult(result.value);

    } catch (error) {
      return failureResult(
        error instanceof Error ? error.message : String(error),
        { errorCode: 'PROVIDER_ERROR' }
      );
    }
  }
}
