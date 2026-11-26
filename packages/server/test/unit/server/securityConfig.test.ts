import cors from 'cors';
import express from 'express';
import request from 'supertest';

import {
  corsOptions,
  createCorsOriginPolicy,
  isTrustedOrigin,
  resolveServerHost,
  resolveSessionSecret,
  resolveTrustProxy,
  secretsEqual,
} from '../../../src/server/securityConfig.js';

function allowsOrigin(origin: string | undefined, env: NodeJS.ProcessEnv): Promise<boolean> {
  const policy = createCorsOriginPolicy(env);
  return new Promise((resolve, reject) => {
    if (typeof policy !== 'function') throw new Error('Expected a CORS callback.');
    policy(origin, (err, allowed) => err ? reject(err) : resolve(allowed === true));
  });
}

describe('server security configuration', () => {
  test('requires a strong explicit session secret outside tests', () => {
    expect(() => resolveSessionSecret({ NODE_ENV: 'production' })).toThrow(/required/i);
    expect(() => resolveSessionSecret({ NODE_ENV: 'production', SESSION_SECRET: 'short' }))
      .toThrow(/32 characters/i);
    expect(resolveSessionSecret({
      NODE_ENV: 'production',
      SESSION_SECRET: '0123456789abcdef0123456789abcdef',
    })).toHaveLength(32);
  });

  test('binds loopback unless HOST is explicitly supplied', () => {
    expect(resolveServerHost({})).toBe('127.0.0.1');
    expect(resolveServerHost({ HOST: '0.0.0.0' })).toBe('0.0.0.0');
  });

  test('trusts exactly one TLS-terminating proxy in production by default', () => {
    expect(resolveTrustProxy({ NODE_ENV: 'production' })).toBe(1);
    expect(resolveTrustProxy({ NODE_ENV: 'development' })).toBe(false);
    expect(resolveTrustProxy({ NODE_ENV: 'production', TRUST_PROXY: '2' })).toBe(2);
    expect(resolveTrustProxy({ NODE_ENV: 'production', TRUST_PROXY: 'loopback' })).toBe('loopback');
    expect(() => resolveTrustProxy({ NODE_ENV: 'production', TRUST_PROXY: 'true' }))
      .toThrow(/too broad/i);
  });

  test('compares authentication secrets without accepting prefixes', () => {
    expect(secretsEqual('same-secret', 'same-secret')).toBe(true);
    expect(secretsEqual('same-secret', 'same-secrex')).toBe(false);
    expect(secretsEqual('same-secret', 'same-secret-extra')).toBe(false);
  });

  test('does not reflect arbitrary origins', async () => {
    const env = {
      NODE_ENV: 'production',
      CORS_ALLOWED_ORIGINS: 'https://trusted.example',
    };
    await expect(allowsOrigin('https://attacker.example', env)).resolves.toBe(false);
    await expect(allowsOrigin('https://trusted.example', env)).resolves.toBe(true);
    await expect(allowsOrigin('tauri://localhost', env)).resolves.toBe(true);
    await expect(allowsOrigin(undefined, env)).resolves.toBe(true);
  });

  test('lets the Tauri shell send the provider key header to model discovery', async () => {
    const app = express();
    app.use(cors(corsOptions({ NODE_ENV: 'test' })));
    app.get('/api/models/openai', (_req, res) => res.json({ models: [] }));
    const preflight = await request(app)
      .options('/api/models/openai')
      .set('Origin', 'tauri://localhost')
      .set('Access-Control-Request-Method', 'GET')
      .set('Access-Control-Request-Headers', 'x-api-key,x-provider-api-key');
    expect(preflight.headers['access-control-allow-origin']).toBe('tauri://localhost');
    expect(preflight.headers['access-control-allow-headers']).toMatch(/x-provider-api-key/);

    const stranger = await request(app)
      .options('/api/models/openai')
      .set('Origin', 'http://127.0.0.1:8000')
      .set('Access-Control-Request-Method', 'POST');
    expect(stranger.headers['access-control-allow-origin']).toBeUndefined();
  });

  test('names the trusted cross-origin callers', () => {
    expect(isTrustedOrigin('tauri://localhost', {})).toBe(true);
    expect(isTrustedOrigin('https://app.example.com/', { CORS_ALLOWED_ORIGINS: 'https://app.example.com' })).toBe(true);
    expect(isTrustedOrigin('http://127.0.0.1:8000', {})).toBe(false);
  });
});
