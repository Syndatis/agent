/** Recognize statusless provider server errors, including OpenAI SSE errors. */
export function isProviderServerError(error: unknown): boolean {
  const value = error as { status?: unknown; statusCode?: unknown; type?: unknown; code?: unknown; message?: unknown } | null | undefined;
  const status = Number(value?.status ?? value?.statusCode);
  if (status >= 400 && status < 500) return false;
  if (value?.type === 'server_error' || value?.code === 'server_error') return true;
  if (value?.type === 'invalid_request_error') return false;
  return /\[server_error\]/.test(String(value?.message ?? ''));
}
