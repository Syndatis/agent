import { isIP } from 'node:net';

import type { Tool } from '../../../classes/LLMExecutor.js';

import type { WebAccessConfig } from './config.js';
import { clampInt } from './number-utils.js';

export interface FetchContentResponse {
  url: string;
  contentType: string;
  content: string;
  truncated: boolean;
  error?: string;
}

const DEFAULT_MAX_CHARS = 100_000;

/**
 * Fetches a URL and returns it as readable markdown via Jina Reader
 * (https://r.jina.ai/<url>). Zero API key required; an optional
 * `jinaApiKey` raises rate limits but does not unlock new behaviour.
 */
export function createFetchContentTool(getConfig: () => WebAccessConfig): Tool {
  return {
    name: 'fetch_content',
    description:
      'Fetch a URL and return its main content as readable markdown. ' +
      'Uses Jina Reader for extraction (HTML, articles, PDFs). Returns at most ~100k characters by default.',
    parameters: [
      { name: 'url', type: 'string', description: 'Absolute URL to fetch (http/https).', required: true },
      {
        name: 'maxChars',
        type: 'integer',
        description: `Maximum characters of content to return. Defaults to ${DEFAULT_MAX_CHARS}.`,
        required: false,
      },
    ],
    executor: async (params): Promise<string> => {
      const cfg = getConfig();
      const url = String(params.url ?? '').trim();
      if (!url) {
        return JSON.stringify(errorResponse('', 'Missing url.'));
      }
      let target: URL;
      try {
        target = validatePublicHttpUrl(url);
      } catch (err) {
        const reason = err instanceof Error ? err.message : `Invalid URL: ${url}`;
        return JSON.stringify(errorResponse(url, reason));
      }
      if (!target) {
        return JSON.stringify(errorResponse(url, `Invalid URL: ${url}`));
      }
      const maxChars = clampInt(params.maxChars, 1_000, 1_000_000, DEFAULT_MAX_CHARS);

      try {
        const headers: Record<string, string> = { accept: 'text/markdown, text/plain;q=0.9' };
        if (cfg.jinaApiKey) headers.authorization = `Bearer ${cfg.jinaApiKey}`;

        const controller = new AbortController();
        const timer = setTimeout(() => controller.abort(), cfg.fetchTimeoutMs!);
        let res: Response;
        try {
          res = await fetch(`https://r.jina.ai/${target.href}`, { headers, signal: controller.signal });
        } finally {
          clearTimeout(timer);
        }

        if (!res.ok) {
          return JSON.stringify(errorResponse(url, `Jina Reader returned HTTP ${res.status}: ${await res.text().catch(() => '')}`));
        }
        const contentType = res.headers.get('content-type') ?? 'text/markdown';
        const body = await res.text();
        const truncated = body.length > maxChars;
        const content = truncated ? body.slice(0, maxChars) : body;

        return JSON.stringify({ url, contentType, content, truncated } satisfies FetchContentResponse);
      } catch (err) {
        const message = err instanceof Error ? err.message : String(err);
        return JSON.stringify(errorResponse(url, message));
      }
    },
  };
}

/**
 * Reader requests leave the user's machine and are fetched by a third party.
 * Restrict them to public HTTP(S) resources so model-authored input cannot
 * probe local services or smuggle URL credentials to that service.
 */
function validatePublicHttpUrl(raw: string): URL {
  let target: URL;
  try {
    target = new URL(raw);
  } catch {
    throw new Error(`Invalid URL: ${raw}`);
  }
  if (target.protocol !== 'http:' && target.protocol !== 'https:') {
    throw new Error('Only http:// and https:// URLs are supported.');
  }
  if (target.username || target.password) {
    throw new Error('URLs containing credentials are not supported.');
  }

  const hostname = target.hostname.toLowerCase().replace(/^\[|\]$/g, '').replace(/\.$/, '');
  if (
    hostname === 'localhost' ||
    hostname.endsWith('.localhost') ||
    hostname.endsWith('.local') ||
    hostname.endsWith('.internal') ||
    hostname.endsWith('.home') ||
    hostname.endsWith('.lan')
  ) {
    throw new Error('Local and private-network URLs are not supported.');
  }
  if (isIP(hostname) && !isPublicIp(hostname)) {
    throw new Error('Local and private-network URLs are not supported.');
  }
  return target;
}

function isPublicIp(hostname: string): boolean {
  if (isIP(hostname) === 4) {
    const [a, b] = hostname.split('.').map(Number);
    return !(
      a === 0 ||
      a === 10 ||
      a === 127 ||
      (a === 100 && b >= 64 && b <= 127) ||
      (a === 169 && b === 254) ||
      (a === 172 && b >= 16 && b <= 31) ||
      (a === 192 && b === 0) ||
      (a === 192 && b === 168) ||
      (a === 198 && (b === 18 || b === 19)) ||
      a >= 224
    );
  }

  const ip = hostname.toLowerCase();
  if (ip === '::' || ip === '::1') return false;
  if (/^(?:fc|fd)/.test(ip) || /^fe[89ab]/.test(ip)) return false;
  const mappedV4 = ip.match(/::ffff:(\d+\.\d+\.\d+\.\d+)$/)?.[1];
  return mappedV4 ? isPublicIp(mappedV4) : true;
}

function errorResponse(url: string, error: string): FetchContentResponse {
  return { url, contentType: '', content: '', truncated: false, error };
}
