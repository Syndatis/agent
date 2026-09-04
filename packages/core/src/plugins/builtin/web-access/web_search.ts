import type { Tool } from '../../../classes/LLMExecutor.js';

import type { WebAccessConfig } from './config.js';
import { clampInt } from './number-utils.js';

export interface SearchResultItem {
  title?: string;
  url: string;
  snippet?: string;
}

export interface WebSearchResponse {
  query: string;
  provider: string;
  results: SearchResultItem[];
  error?: string;
}

export function createWebSearchTool(getConfig: () => WebAccessConfig): Tool {
  return {
    name: 'web_search',
    description:
      'Search the web and return a list of result URLs with titles and snippets. ' +
      'Tries Exa, Perplexity, and Jina in order of available API keys; Jina works without a key.',
    parameters: [
      { name: 'query', type: 'string', description: 'Natural-language search query.', required: true },
      { name: 'numResults', type: 'integer', description: 'Maximum number of results (1-20). Defaults to 5.', required: false },
      {
        name: 'provider',
        type: 'string',
        description: "Force a specific provider: 'auto' (default), 'exa', 'perplexity', or 'jina'.",
        required: false,
      },
    ],
    executor: async (params): Promise<string> => {
      const cfg = getConfig();
      const query = String(params.query ?? '').trim();
      if (!query) {
        return JSON.stringify({ query: '', provider: 'none', results: [], error: 'Empty query.' });
      }
      const numResults = clampInt(params.numResults, 1, 20, 5);
      const requested = (typeof params.provider === 'string' ? params.provider : cfg.defaultProvider) ?? 'auto';

      const providers = pickProviders(requested, cfg);
      let lastError: string | undefined;

      for (const provider of providers) {
        try {
          const results = await runProvider(provider, query, numResults, cfg);
          if (results.length > 0) {
            return JSON.stringify({ query, provider, results } satisfies WebSearchResponse);
          }
          lastError = `Provider '${provider}' returned no results.`;
        } catch (err) {
          lastError = err instanceof Error ? err.message : String(err);
          console.warn(`[web_search] provider '${provider}' failed: ${lastError}`);
        }
      }

      return JSON.stringify({
        query,
        provider: 'none',
        results: [],
        error: lastError ?? 'No search providers available. Configure exaApiKey/perplexityApiKey or rely on Jina (zero-config).',
      } satisfies WebSearchResponse);
    },
  };
}

function pickProviders(requested: string, cfg: WebAccessConfig): string[] {
  if (requested === 'exa') return ['exa'];
  if (requested === 'perplexity') return ['perplexity'];
  if (requested === 'jina') return ['jina'];
  // Auto: try Exa first (works with a keyless free tier), then any
  // provider for which we have a key. Jina Search now requires an API
  // key so it stays out of the no-config fallback chain.
  const order: string[] = ['exa'];
  if (cfg.perplexityApiKey) order.push('perplexity');
  if (cfg.jinaApiKey) order.push('jina');
  return order;
}

async function runProvider(
  provider: string,
  query: string,
  numResults: number,
  cfg: WebAccessConfig,
): Promise<SearchResultItem[]> {
  switch (provider) {
    case 'exa':
      return searchExa(query, numResults, cfg);
    case 'perplexity':
      return searchPerplexity(query, numResults, cfg);
    case 'jina':
      return searchJina(query, numResults, cfg);
    default:
      throw new Error(`Unknown search provider '${provider}'.`);
  }
}

async function searchExa(query: string, numResults: number, cfg: WebAccessConfig): Promise<SearchResultItem[]> {
  // With an API key: hit the regular Exa REST endpoint.
  if (cfg.exaApiKey) {
    const res = await fetchWithTimeout('https://api.exa.ai/search', cfg.searchTimeoutMs!, {
      method: 'POST',
      headers: { 'content-type': 'application/json', 'x-api-key': cfg.exaApiKey },
      body: JSON.stringify({ query, numResults, type: 'auto' }),
    });
    if (!res.ok) throw new Error(`Exa returned HTTP ${res.status}: ${await safeText(res)}`);
    const json = (await res.json()) as {
      results?: Array<{ title?: string; url?: string; text?: string; snippet?: string }>;
    };
    return (json.results ?? [])
      .filter((r): r is { url: string } & typeof r => typeof r.url === 'string')
      .map(r => ({ title: r.title, url: r.url, snippet: r.snippet ?? truncate(r.text, 280) }));
  }

  // Keyless: call Exa's public MCP endpoint, which exposes `web_search_exa`
  // without auth. Same pattern pi-web-access uses for its zero-config path.
  const text = await callExaMcp(
    'web_search_exa',
    { query, numResults, livecrawl: 'fallback', type: 'auto', contextMaxCharacters: 3000 },
    cfg.searchTimeoutMs!,
  );
  const parsed = parseExaMcpText(text);
  return parsed.slice(0, numResults).map(r => ({
    title: r.title,
    url: r.url,
    snippet: truncate(r.content, 280),
  }));
}

/**
 * Call a tool on Exa's public MCP gateway over HTTP. The server speaks
 * JSON-RPC and may respond either as a single JSON object or as
 * Streamable-HTTP SSE (lines prefixed with `data:`). Parse both shapes.
 */
async function callExaMcp(
  toolName: string,
  args: Record<string, unknown>,
  timeoutMs: number,
): Promise<string> {
  const res = await fetchWithTimeout('https://mcp.exa.ai/mcp', timeoutMs, {
    method: 'POST',
    headers: {
      'content-type': 'application/json',
      accept: 'application/json, text/event-stream',
    },
    body: JSON.stringify({
      jsonrpc: '2.0',
      id: 1,
      method: 'tools/call',
      params: { name: toolName, arguments: args },
    }),
  });
  if (!res.ok) throw new Error(`Exa MCP returned HTTP ${res.status}: ${await safeText(res)}`);
  const body = await res.text();

  type Rpc = {
    result?: { content?: Array<{ type?: string; text?: string }>; isError?: boolean };
    error?: { code?: number; message?: string };
  };

  let parsed: Rpc | null = null;
  for (const line of body.split('\n')) {
    if (!line.startsWith('data:')) continue;
    const payload = line.slice(5).trim();
    if (!payload) continue;
    try {
      const candidate = JSON.parse(payload) as Rpc;
      if (candidate?.result || candidate?.error) {
        parsed = candidate;
        break;
      }
    } catch {
      // skip malformed event line
    }
  }
  if (!parsed) {
    try {
      const candidate = JSON.parse(body) as Rpc;
      if (candidate?.result || candidate?.error) parsed = candidate;
    } catch {
      // fallthrough
    }
  }
  if (!parsed) throw new Error('Exa MCP returned an empty response');
  if (parsed.error) {
    throw new Error(`Exa MCP error: ${parsed.error.message ?? 'Unknown'}`);
  }
  if (parsed.result?.isError) {
    const msg = parsed.result.content?.find(c => c.type === 'text')?.text?.trim();
    throw new Error(msg || 'Exa MCP returned an error');
  }
  const text = parsed.result?.content?.find(c => c.type === 'text' && c.text && c.text.trim().length > 0)?.text;
  if (!text) throw new Error('Exa MCP returned empty content');
  return text;
}

/**
 * Exa MCP returns a flat text blob with one result per block:
 *
 *   Title: ...
 *   URL: ...
 *   Text: ...    (or Highlights: ... )
 *
 * Match pi-web-access's parser so we get the same result quality.
 */
function parseExaMcpText(text: string): Array<{ title: string; url: string; content: string }> {
  const blocks = text.split(/(?=^Title: )/m).filter(b => b.trim().length > 0);
  const out: Array<{ title: string; url: string; content: string }> = [];
  for (const block of blocks) {
    const title = block.match(/^Title: (.+)/m)?.[1]?.trim() ?? '';
    const url = block.match(/^URL: (.+)/m)?.[1]?.trim() ?? '';
    if (!url) continue;
    let content = '';
    const textStart = block.indexOf('\nText: ');
    if (textStart >= 0) {
      content = block.slice(textStart + 7).trim();
    } else {
      const hl = block.match(/\nHighlights:\s*\n/);
      if (hl?.index != null) {
        content = block.slice(hl.index + hl[0].length).trim();
      }
    }
    content = content.replace(/\n---\s*$/, '').trim();
    out.push({ title, url, content });
  }
  return out;
}

async function searchPerplexity(query: string, numResults: number, cfg: WebAccessConfig): Promise<SearchResultItem[]> {
  if (!cfg.perplexityApiKey) throw new Error('Perplexity API key not configured.');
  const res = await fetchWithTimeout('https://api.perplexity.ai/chat/completions', cfg.searchTimeoutMs!, {
    method: 'POST',
    headers: { 'content-type': 'application/json', authorization: `Bearer ${cfg.perplexityApiKey}` },
    body: JSON.stringify({
      model: 'sonar',
      messages: [{ role: 'user', content: query }],
      return_citations: true,
    }),
  });
  if (!res.ok) throw new Error(`Perplexity returned HTTP ${res.status}: ${await safeText(res)}`);
  const json = (await res.json()) as {
    choices?: Array<{ message?: { content?: string } }>;
    citations?: string[];
    search_results?: Array<{ title?: string; url?: string; snippet?: string }>;
  };
  const summary = json.choices?.[0]?.message?.content;
  const explicit = (json.search_results ?? []).filter((r): r is { url: string } & typeof r => typeof r.url === 'string');
  if (explicit.length > 0) {
    return explicit.slice(0, numResults).map(r => ({ title: r.title, url: r.url, snippet: r.snippet }));
  }
  const citations = json.citations ?? [];
  return citations.slice(0, numResults).map((url, i) => ({
    title: `Citation ${i + 1}`,
    url,
    snippet: i === 0 ? truncate(summary, 280) : undefined,
  }));
}

async function searchJina(query: string, numResults: number, cfg: WebAccessConfig): Promise<SearchResultItem[]> {
  const headers: Record<string, string> = { accept: 'application/json' };
  if (cfg.jinaApiKey) headers.authorization = `Bearer ${cfg.jinaApiKey}`;
  const res = await fetchWithTimeout(
    `https://s.jina.ai/${encodeURIComponent(query)}`,
    cfg.searchTimeoutMs!,
    { headers },
  );
  if (!res.ok) throw new Error(`Jina returned HTTP ${res.status}: ${await safeText(res)}`);
  const json = (await res.json()) as { data?: Array<{ title?: string; url?: string; description?: string; content?: string }> };
  return (json.data ?? [])
    .filter((r): r is { url: string } & typeof r => typeof r.url === 'string')
    .slice(0, numResults)
    .map(r => ({ title: r.title, url: r.url, snippet: r.description ?? truncate(r.content, 280) }));
}

async function fetchWithTimeout(url: string, timeoutMs: number, init: RequestInit): Promise<Response> {
  const controller = new AbortController();
  const timer = setTimeout(() => controller.abort(), timeoutMs);
  try {
    return await fetch(url, { ...init, signal: controller.signal });
  } finally {
    clearTimeout(timer);
  }
}

async function safeText(res: Response): Promise<string> {
  try {
    return truncate(await res.text(), 200) ?? '';
  } catch {
    return '';
  }
}

function truncate(s: string | undefined, max: number): string | undefined {
  if (!s) return undefined;
  return s.length > max ? `${s.slice(0, max)}…` : s;
}
