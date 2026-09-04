import { describe, expect, it } from 'vitest';

describe('core tools exports', () => {
  it('do not claim stdin or register process signal handlers on import', async () => {
    const sigintBefore = process.listenerCount('SIGINT');
    const stdinDataBefore = process.stdin.listenerCount('data');

    await import('../../src/tools/index');
    await import('../../src/tools/python_sandbox_mcp_server');

    expect(process.listenerCount('SIGINT')).toBe(sigintBefore);
    expect(process.stdin.listenerCount('data')).toBe(stdinDataBefore);
  });
});
