/**
 * Curl Tool
 *
 * Performs HTTP requests similar to curl command.
 */

import { request, type IncomingMessage } from 'http';
import { request as httpsRequest } from 'https';

import type { Tool } from '@syndatis-agent/core/classes/LLMExecutor';

import type { CurlResult } from '../types/index.js';

/**
 * Create curl tool.
 *
 * This tool performs HTTP requests similar to the curl command:
 * - Supports GET, POST, PUT, DELETE, PATCH methods
 * - Custom headers
 * - Request body
 * - Configurable timeout
 *
 * @returns Tool definition for use in state machine workflows
 */
export function createCurlTool(): Tool {
  return {
    name: 'curl',
    description: 'Perform an HTTP request (GET, POST, PUT, DELETE, PATCH) and return results in JSON format. Similar to the curl command.',
    parameters: [
      {
        name: 'url',
        type: 'string',
        description: 'URL to send request to.',
        required: true,
      },
      {
        name: 'method',
        type: 'string',
        description: 'HTTP method (GET, POST, PUT, DELETE, PATCH). Defaults to GET.',
        required: false,
      },
      {
        name: 'headers',
        type: 'object',
        description: 'Object containing request headers (e.g., {"Content-Type": "application/json"}).',
        required: false,
      },
      {
        name: 'body',
        type: 'string',
        description: 'Request body as string. Can be JSON string for POST/PUT requests.',
        required: false,
      },
      {
        name: 'timeout',
        type: 'number',
        description: 'Request timeout in milliseconds. Defaults to 10000 (10 seconds).',
        required: false,
      },
    ],
    executor: async (params: Record<string, unknown>): Promise<string> => {
      try {
        const {
          url,
          method = 'GET',
          headers,
          body,
          timeout = 10000,
        } = params as {
          url: string;
          method?: string;
          headers?: Record<string, string>;
          body?: string;
          timeout?: number;
        };

        // Parse URL to determine protocol
        const urlObj = new URL(url);
        const isHttps = urlObj.protocol === 'https:';
        const httpRequest = isHttps ? httpsRequest : request;

        return new Promise<string>((resolve) => {
          // Prepare request options
          const options = {
            method: method.toUpperCase(),
            headers: headers || {},
            timeout,
          };

          // Create request
          const req = httpRequest(url, options, (res: IncomingMessage) => {
            let data = '';

            // Collect response data
            res.on('data', (chunk) => {
              data += chunk;
            });

            // Request completed
            res.on('end', () => {
              const curlResult: CurlResult = {
                success: res.statusCode ? res.statusCode < 400 : false,
                statusCode: res.statusCode || 0,
                headers: res.headers as Record<string, string>,
                body: data,
                url,
                method: method.toUpperCase(),
              };

              resolve(JSON.stringify(curlResult, null, 2));
            });
          });

          // Handle request errors
          req.on('error', (error) => {
            const curlResult: CurlResult = {
              success: false,
              statusCode: 0,
              headers: {},
              body: '',
              url,
              method: method.toUpperCase(),
              error: error.message,
            };

            resolve(JSON.stringify(curlResult, null, 2));
          });

          // Handle timeout
          req.setTimeout(timeout, () => {
            req.destroy();
            const curlResult: CurlResult = {
              success: false,
              statusCode: 0,
              headers: {},
              body: '',
              url,
              method: method.toUpperCase(),
              error: `Request timed out after ${timeout}ms`,
            };

            resolve(JSON.stringify(curlResult, null, 2));
          });

          // Write body if provided
          if (body) {
            req.write(body);
          }

          // End request
          req.end();
        });
      } catch (error) {
        const errorMessage = error instanceof Error ? error.message : String(error);
        
        const paramsTyped = params as { url: string; method?: string };
        const curlResult: CurlResult = {
          success: false,
          statusCode: 0,
          headers: {},
          body: '',
          url: paramsTyped.url,
          method: (paramsTyped.method || 'GET').toUpperCase(),
          error: errorMessage,
        };

        return JSON.stringify(curlResult, null, 2);
      }
    },
  };
}
