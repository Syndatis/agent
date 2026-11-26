/**
 * REST API Provider Executor
 *
 * Executes HTTP requests to REST APIs with `${param}` and `${expression}`
 * values filled in; an expression (`${user.id}`) is evaluated in the
 * workflow's expression sandbox.
 */

import { substituteExpressions, type ExpressionOptions } from '../agents/workflow-expressions.js';
import { getToolAbortSignal } from '../lib/tool-abort.js';
import type {
  RestApiProvider,
  ProviderResult,
  ProviderContext,
} from '../types/provider.js';

import { BaseProviderExecutor, successResult, failureResult } from './ProviderExecutor.js';

/**
 * Default timeout for REST requests (30 seconds).
 */
const DEFAULT_TIMEOUT = 30000;

/**
 * The URL with its `${...}` values written in, each URL-encoded so a value
 * cannot change the path or the query (`1/../admin?x=`). A placeholder that
 * opens the URL supplies its base and goes in as it is.
 */
export function substituteUrl(template: string, params: Map<string, unknown>, options: ExpressionOptions): Promise<string> {
  return substituteExpressions(template, params, options, (value, offset) => offset === 0 ? value : encodeURIComponent(value));
}

/**
 * Executor for REST API providers.
 */
export class RestApiProviderExecutor extends BaseProviderExecutor<RestApiProvider> {
  /**
   * Execute a REST API request.
   */
  async execute(provider: RestApiProvider, context: ProviderContext): Promise<ProviderResult> {
    try {
      const options: ExpressionOptions = { trusted: context.allowTrusted, memory: context.memory };
      const url = await substituteUrl(provider.url, context.params, options);

      // Substitute parameters in headers
      const headers: Record<string, string> = {};
      if (provider.headers) {
        for (const [key, value] of Object.entries(provider.headers)) {
          headers[key] = await substituteExpressions(value, context.params, options);
        }
      }

      // Substitute parameters in body (if string)
      let body: string | undefined;
      if (provider.body !== undefined) {
        if (typeof provider.body === 'string') {
          body = await substituteExpressions(provider.body, context.params, options);
        } else {
          // For objects, substitute in string values recursively
          body = JSON.stringify(await this.substituteInObject(provider.body, context.params, options));
          if (!headers['Content-Type']) {
            headers['Content-Type'] = 'application/json';
          }
        }
      }

      // The timeout covers reading the body too, and the run's own signal stops it.
      const caller = context.abortSignal ?? getToolAbortSignal();
      const timeout = AbortSignal.timeout(provider.timeout ?? DEFAULT_TIMEOUT);
      const signal = caller ? AbortSignal.any([caller, timeout]) : timeout;

      try {
        const response = await fetch(url, {
          method: provider.method,
          headers,
          body,
          signal,
        });

        const contentType = response.headers.get('content-type') || '';
        let responseData: unknown;
        const text = await response.text();
        if (contentType.includes('application/json')) {
          try {
            responseData = JSON.parse(text);
          } catch (error) {
            return failureResult(`The response is not valid JSON: ${error instanceof Error ? error.message : String(error)}`, {
              errorCode: 'PARSE_ERROR',
              recoverable: false,
            });
          }
        } else {
          responseData = text;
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
        if (error instanceof Error) {
          if (caller?.aborted) {
            return failureResult('Request was aborted', { errorCode: 'ABORTED', recoverable: false });
          }
          if (error.name === 'AbortError' || error.name === 'TimeoutError') {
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
   * Recursively substitute parameters in an object.
   */
  private async substituteInObject(obj: unknown, params: Map<string, unknown>, options: ExpressionOptions): Promise<unknown> {
    if (typeof obj === 'string') {
      return substituteExpressions(obj, params, options);
    }

    if (Array.isArray(obj)) {
      return Promise.all(obj.map(item => this.substituteInObject(item, params, options)));
    }

    if (obj !== null && typeof obj === 'object') {
      const result: Record<string, unknown> = {};
      for (const [key, value] of Object.entries(obj)) {
        result[key] = await this.substituteInObject(value, params, options);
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
