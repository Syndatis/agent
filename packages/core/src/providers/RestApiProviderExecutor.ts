/**
 * REST API Provider Executor
 *
 * Executes HTTP requests to REST APIs with parameter substitution.
 */

import type {
  RestApiProvider,
  ProviderResult,
  ProviderContext,
} from '../types/provider.js';
import { substituteParams } from '../types/provider.js';

import { BaseProviderExecutor, successResult, failureResult } from './ProviderExecutor.js';

/**
 * Default timeout for REST requests (30 seconds).
 */
const DEFAULT_TIMEOUT = 30000;

/**
 * Executor for REST API providers.
 */
export class RestApiProviderExecutor extends BaseProviderExecutor<RestApiProvider> {
  /**
   * Execute a REST API request.
   */
  async execute(provider: RestApiProvider, context: ProviderContext): Promise<ProviderResult> {
    try {
      // Substitute parameters in URL
      const url = substituteParams(provider.url, context.params);

      // Substitute parameters in headers
      const headers: Record<string, string> = {};
      if (provider.headers) {
        for (const [key, value] of Object.entries(provider.headers)) {
          headers[key] = substituteParams(value, context.params);
        }
      }

      // Substitute parameters in body (if string)
      let body: string | undefined;
      if (provider.body !== undefined) {
        if (typeof provider.body === 'string') {
          body = substituteParams(provider.body, context.params);
        } else {
          // For objects, substitute in string values recursively
          body = JSON.stringify(this.substituteInObject(provider.body, context.params));
          if (!headers['Content-Type']) {
            headers['Content-Type'] = 'application/json';
          }
        }
      }

      // Create abort controller for timeout
      const controller = new AbortController();
      const timeoutId = setTimeout(
        () => controller.abort(),
        provider.timeout ?? DEFAULT_TIMEOUT
      );

      // Merge abort signals if context has one
      if (context.abortSignal) {
        context.abortSignal.addEventListener('abort', () => controller.abort());
      }

      try {
        const response = await fetch(url, {
          method: provider.method,
          headers,
          body,
          signal: controller.signal,
        });

        clearTimeout(timeoutId);

        // Read response body
        const contentType = response.headers.get('content-type') || '';
        let responseData: unknown;

        if (contentType.includes('application/json')) {
          responseData = await response.json();
        } else {
          responseData = await response.text();
        }

        // Check if request was successful
        if (!response.ok) {
          return failureResult(
            `HTTP ${response.status}: ${response.statusText}`,
            {
              errorCode: `HTTP_${response.status}`,
              recoverable: response.status >= 500 || response.status === 429,
              retryAfter: response.status === 429
                ? this.parseRetryAfter(response.headers.get('Retry-After'))
                : undefined,
            }
          );
        }

        // Apply response mapping if specified
        if (provider.responseMapping) {
          responseData = this.applyJsonPath(responseData, provider.responseMapping);
        }

        return successResult(responseData);

      } catch (error) {
        clearTimeout(timeoutId);

        if (error instanceof Error) {
          if (error.name === 'AbortError') {
            return failureResult('Request timed out', {
              errorCode: 'TIMEOUT',
              recoverable: true,
            });
          }
          return failureResult(error.message, {
            errorCode: 'NETWORK_ERROR',
            recoverable: true,
          });
        }

        return failureResult(String(error), { recoverable: true });
      }

    } catch (error) {
      return failureResult(
        error instanceof Error ? error.message : String(error),
        { errorCode: 'PROVIDER_ERROR' }
      );
    }
  }

  /**
   * Validate REST API provider configuration.
   */
  validate(provider: RestApiProvider): string | null {
    if (!provider.url) {
      return 'REST provider requires a URL';
    }

    if (!provider.method) {
      return 'REST provider requires a method';
    }

    const validMethods = ['GET', 'POST', 'PUT', 'DELETE', 'PATCH'];
    if (!validMethods.includes(provider.method)) {
      return `Invalid HTTP method: ${provider.method}`;
    }

    // Validate URL format (basic check)
    try {
      // URL might have placeholders, so we just check it's not empty
      if (provider.url.trim().length === 0) {
        return 'URL cannot be empty';
      }
    } catch {
      return 'Invalid URL format';
    }

    return null;
  }

  /**
   * Recursively substitute parameters in an object.
   */
  private substituteInObject(obj: unknown, params: Map<string, unknown>): unknown {
    if (typeof obj === 'string') {
      return substituteParams(obj, params);
    }

    if (Array.isArray(obj)) {
      return obj.map(item => this.substituteInObject(item, params));
    }

    if (obj !== null && typeof obj === 'object') {
      const result: Record<string, unknown> = {};
      for (const [key, value] of Object.entries(obj)) {
        result[key] = this.substituteInObject(value, params);
      }
      return result;
    }

    return obj;
  }

  /**
   * Apply a simple JSONPath expression.
   * Supports basic dot notation and array indexing.
   */
  private applyJsonPath(data: unknown, path: string): unknown {
    if (!path || path === '$') {
      return data;
    }

    // Remove leading $ if present
    const normalizedPath = path.startsWith('$.') ? path.slice(2) : path.startsWith('$') ? path.slice(1) : path;

    const parts = normalizedPath.split(/\.|\[|\]/).filter(p => p.length > 0);
    let current: unknown = data;

    for (const part of parts) {
      if (current === null || current === undefined) {
        return undefined;
      }

      if (typeof current === 'object') {
        if (Array.isArray(current)) {
          const index = parseInt(part, 10);
          if (isNaN(index)) {
            return undefined;
          }
          current = current[index];
        } else {
          current = (current as Record<string, unknown>)[part];
        }
      } else {
        return undefined;
      }
    }

    return current;
  }

  /**
   * Parse Retry-After header value.
   */
  private parseRetryAfter(value: string | null): number | undefined {
    if (!value) return undefined;

    // Try to parse as seconds
    const seconds = parseInt(value, 10);
    if (!isNaN(seconds)) {
      return seconds * 1000;
    }

    // Try to parse as HTTP date
    const date = new Date(value);
    if (!isNaN(date.getTime())) {
      return Math.max(0, date.getTime() - Date.now());
    }

    return undefined;
  }
}
