import {
  createCorsOriginPolicy,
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
});
