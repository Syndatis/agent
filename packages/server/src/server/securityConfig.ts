import { timingSafeEqual } from 'node:crypto';

import type { CorsOptions } from 'cors';

const TEST_SESSION_SECRET = 'test-only-session-secret-not-for-production';

/**
 * Resolve the express-session signing secret.
 *
 * Production and development servers must be given an explicit secret. Tests
 * get a deterministic value so importing the server does not require every
 * unit test to mutate process.env before module evaluation.
 */
export function resolveSessionSecret(
  env: NodeJS.ProcessEnv = process.env,
): string {
  const configured = env.SESSION_SECRET?.trim();
  if (configured) {
    if (configured.length < 32) {
      throw new Error('SESSION_SECRET must contain at least 32 characters.');
    }
    return configured;
  }
  if (env.NODE_ENV === 'test') return TEST_SESSION_SECRET;
  throw new Error(
    'SESSION_SECRET is required. Generate a high-entropy value and provide it in the server environment.',
  );
}

/** The API is loopback-only unless an operator deliberately opts into another bind address. */
export function resolveServerHost(env: NodeJS.ProcessEnv = process.env): string {
  return env.HOST?.trim() || '127.0.0.1';
}

export type TrustProxySetting = false | number | string;

/**
 * Resolve Express's proxy trust boundary. Production defaults to exactly one
 * fronting proxy, which is the deployment shape used by the web client and is
 * required for secure cookies to recognize `X-Forwarded-Proto: https`.
 * Operators with a different topology must name it explicitly; the unsafe
 * blanket value `true` is deliberately rejected.
 */
export function resolveTrustProxy(
  env: NodeJS.ProcessEnv = process.env,
): TrustProxySetting {
  const configured = env.TRUST_PROXY?.trim();
  if (!configured) return env.NODE_ENV === 'production' ? 1 : false;
  if (configured === 'false' || configured === '0') return false;
  if (configured === 'true') {
    throw new Error('TRUST_PROXY=true is too broad; use a hop count, named range, IP, or CIDR.');
  }
  if (/^[1-9]\d*$/.test(configured)) return Number(configured);
  if (['loopback', 'linklocal', 'uniquelocal'].includes(configured)) return configured;
  if (/^[0-9a-fA-F:./,\s]+$/.test(configured)) return configured;
  throw new Error('TRUST_PROXY must be false, a positive hop count, a named range, or an IP/CIDR list.');
}

/** Compare secrets without leaking a useful prefix through early-return timing. */
export function secretsEqual(left: string, right: string): boolean {
  const leftBytes = Buffer.from(left);
  const rightBytes = Buffer.from(right);
  return leftBytes.length === rightBytes.length && timingSafeEqual(leftBytes, rightBytes);
}

const TAURI_ORIGINS = new Set([
  'tauri://localhost',
  'http://tauri.localhost',
  'https://tauri.localhost',
]);

function configuredOrigins(env: NodeJS.ProcessEnv): Set<string> {
  const origins = new Set(TAURI_ORIGINS);
  for (const raw of (env.CORS_ALLOWED_ORIGINS ?? '').split(',')) {
    const origin = raw.trim().replace(/\/$/, '');
    if (origin) origins.add(origin);
  }
  // Tauri's fixed Vite dev URL. It is never allowed by default in production.
  if (env.NODE_ENV !== 'production') {
    origins.add('http://127.0.0.1:1420');
    origins.add('http://localhost:1420');
  }
  return origins;
}

/** Whether an origin is one of the trusted cross-origin callers (the Tauri shells, CORS_ALLOWED_ORIGINS). */
export function isTrustedOrigin(origin: string, env: NodeJS.ProcessEnv = process.env): boolean {
  return configuredOrigins(env).has(origin.replace(/\/$/, ''));
}

/**
 * Build the CORS origin callback. Requests without an Origin header and
 * same-origin requests remain usable; only explicitly trusted cross-origin
 * callers receive credentialed CORS headers.
 */
export function createCorsOriginPolicy(
  env: NodeJS.ProcessEnv = process.env,
): NonNullable<CorsOptions['origin']> {
  const allowed = configuredOrigins(env);
  return (origin, callback) => {
    callback(null, origin === undefined || allowed.has(origin.replace(/\/$/, '')));
  };
}

/**
 * The CORS setup for the API. Credentialed cross-origin requests are limited
 * to the Tauri origins and explicitly configured deployments; same-origin web
 * clients need no CORS response header. `x-provider-api-key` carries a
 * provider key to the model discovery routes (`/api/models/*`).
 */
export function corsOptions(env: NodeJS.ProcessEnv = process.env): CorsOptions {
  return {
    origin: createCorsOriginPolicy(env),
    credentials: true,
    allowedHeaders: ['Content-Type', 'x-api-key', 'x-provider-api-key'],
  };
}
