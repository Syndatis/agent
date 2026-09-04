/**
 * Provider Executor Base
 *
 * Base interface and factory for executing providers.
 */

import type {
  BaseProvider,
  Provider,
  ProviderResult,
  ProviderContext,
  RestApiProvider,
  ExecutableProvider,
  ExpressionProvider,
} from '../types/provider.js';

/**
 * Abstract base class for provider executors.
 */
export abstract class BaseProviderExecutor<T extends Provider = Provider> {
  /**
   * Execute the provider and return a result.
   */
  abstract execute(provider: T, context: ProviderContext): Promise<ProviderResult>;

  /**
   * Validate the provider configuration.
   * Returns an error message if invalid, null if valid.
   */
  abstract validate(provider: T): string | null;
}

/**
 * Provider executor factory.
 */
export class ProviderExecutorFactory {
  private static restExecutor: BaseProviderExecutor<RestApiProvider> | null = null;
  private static executableExecutor: BaseProviderExecutor<ExecutableProvider> | null = null;
  private static expressionExecutor: BaseProviderExecutor<ExpressionProvider> | null = null;
  /**
   * Externally-registered executors keyed by provider.type. Used by
   * the harness provider (which lives in a peer package and registers
   * itself at boot) so core stays independent of higher-level packages.
   */
  private static externalExecutors: Map<string, BaseProviderExecutor> = new Map();

  /**
   * Register a provider executor for a given type. Allows packages
   * outside core to plug in additional provider variants without
   * core depending on them. The new type must already exist in the
   * Provider union (extend types/provider.ts).
   */
  static register(type: string, executor: BaseProviderExecutor): void {
    this.externalExecutors.set(type, executor);
  }

  /**
   * Get the appropriate executor for a provider type.
   */
  static async getExecutor(provider: Provider): Promise<BaseProviderExecutor> {
    switch (provider.type) {
      case 'rest':
        if (!this.restExecutor) {
          const { RestApiProviderExecutor } = await import('./RestApiProviderExecutor.js');
          this.restExecutor = new RestApiProviderExecutor();
        }
        return this.restExecutor;

      case 'executable':
        if (!this.executableExecutor) {
          const { ExecutableProviderExecutor } = await import('./ExecutableProviderExecutor.js');
          this.executableExecutor = new ExecutableProviderExecutor();
        }
        return this.executableExecutor;

      case 'expression':
        if (!this.expressionExecutor) {
          const { ExpressionProviderExecutor } = await import('./ExpressionProviderExecutor.js');
          this.expressionExecutor = new ExpressionProviderExecutor();
        }
        return this.expressionExecutor;

      default: {
        const ext = this.externalExecutors.get((provider as BaseProvider).type);
        if (ext) return ext;
        throw new Error(
          `Unknown provider type: '${(provider as BaseProvider).type}'. ` +
          `For 'harness' providers, ensure registerHarnessProvider() has been called at boot.`,
        );
      }
    }
  }

  /**
   * Execute a provider.
   */
  static async execute(provider: Provider, context: ProviderContext): Promise<ProviderResult> {
    const executor = await this.getExecutor(provider);
    return executor.execute(provider, context);
  }

  /**
   * Validate a provider configuration.
   */
  static async validate(provider: Provider): Promise<string | null> {
    const executor = await this.getExecutor(provider);
    return executor.validate(provider);
  }

  /**
   * Reset cached executors (for testing).
   */
  static reset(): void {
    this.restExecutor = null;
    this.executableExecutor = null;
    this.expressionExecutor = null;
    this.externalExecutors.clear();
  }
}

/**
 * Helper to create a successful provider result.
 */
export function successResult(data: unknown): ProviderResult {
  return {
    success: true,
    data,
  };
}

/**
 * Helper to create a failed provider result.
 */
export function failureResult(
  error: string,
  options?: {
    errorCode?: string;
    recoverable?: boolean;
    retryAfter?: number;
  }
): ProviderResult {
  return {
    success: false,
    error,
    errorCode: options?.errorCode,
    recoverable: options?.recoverable ?? false,
    retryAfter: options?.retryAfter,
  };
}

/**
 * Helper to create an executable provider result with output details.
 */
export function executableResult(
  success: boolean,
  exitCode: number,
  stdout: string,
  stderr: string,
  parsedData?: unknown
): ProviderResult {
  return {
    success,
    exitCode,
    stdout,
    stderr,
    data: parsedData ?? stdout,
    error: success ? undefined : stderr || `Process exited with code ${exitCode}`,
  };
}
