export interface WebAccessConfig {
  exaApiKey?: string;
  perplexityApiKey?: string;
  jinaApiKey?: string;
  defaultProvider?: 'auto' | 'exa' | 'perplexity' | 'jina';
  searchTimeoutMs?: number;
  fetchTimeoutMs?: number;
}

const PROVIDERS = new Set(['auto', 'exa', 'perplexity', 'jina']);

export function resolveWebAccessConfig(
  fileConfig: Record<string, unknown>,
  env: Readonly<Record<string, string | undefined>>,
): WebAccessConfig {
  const exaApiKey = pickString(fileConfig.exaApiKey) ?? env.EXA_API_KEY;
  const perplexityApiKey = pickString(fileConfig.perplexityApiKey) ?? env.PERPLEXITY_API_KEY;
  const jinaApiKey = pickString(fileConfig.jinaApiKey) ?? env.JINA_API_KEY;

  const defaultProviderRaw = pickString(fileConfig.defaultProvider) ?? env.WEB_ACCESS_DEFAULT_PROVIDER;
  const defaultProvider = defaultProviderRaw && PROVIDERS.has(defaultProviderRaw)
    ? (defaultProviderRaw as WebAccessConfig['defaultProvider'])
    : 'auto';

  return {
    exaApiKey,
    perplexityApiKey,
    jinaApiKey,
    defaultProvider,
    searchTimeoutMs: pickNumber(fileConfig.searchTimeoutMs) ?? 20000,
    fetchTimeoutMs: pickNumber(fileConfig.fetchTimeoutMs) ?? 30000,
  };
}

function pickString(v: unknown): string | undefined {
  return typeof v === 'string' && v.trim().length > 0 ? v : undefined;
}

function pickNumber(v: unknown): number | undefined {
  return typeof v === 'number' && Number.isFinite(v) && v > 0 ? v : undefined;
}
