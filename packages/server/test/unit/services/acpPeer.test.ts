/**
 * The ACP peer (services/agent/acp-peer.ts) over a real child process: lines
 * split across chunks and across a multi-byte character, a line cap that holds
 * while a line is still arriving, requests both ways with the agent's own ids,
 * and a child that fails to start.
 */
import { spawnAcpAgent, ACP_MAX_LINE, AcpError, redact, type AcpPeerHandlers } from '../../../src/services/agent/acp-peer.js';

/** A child running `script` with node, wired as an ACP agent. */
function agent(script: string, handlers: AcpPeerHandlers = {}) {
  return spawnAcpAgent({ command: process.execPath, args: ['-e', script], name: 'Fake', missing: 'Fake is not on PATH.', secrets: [] }, handlers);
}
const stopping: Array<() => Promise<void>> = [];
afterEach(async () => { await Promise.all(stopping.splice(0).map((stop) => stop())); });
const started = (handlers: AcpPeerHandlers, script: string) => { const a = agent(script, handlers); stopping.push(a.stop); return a; };
const failure = (script: string) => new Promise<Error>((resolve) => { started({ onFailure: resolve }, script); });

describe('the ACP peer’s line reading', () => {
  it('fails a peer that sends a line past the cap without ever sending a newline, while it is still arriving', async () => {
    const error = await failure(`const chunk = 'x'.repeat(1000000); let sent = 0; setInterval(() => { process.stdout.write(chunk); sent += 1; }, 2);`);
    expect(error.message).toBe(`Fake sent a message over the ${ACP_MAX_LINE / 1_000_000} MB limit.`);
  });

  it('fails a peer that sends one whole line past the cap', async () => {
    const error = await failure(`process.stdout.write('{"jsonrpc":"2.0","method":"x","params":"' + 'x'.repeat(${ACP_MAX_LINE + 10}) + '"}\\n'); setInterval(() => {}, 1000);`);
    expect(error.message).toContain('MB limit');
  });

  it('reads a reply whose multi-byte character and line end arrive in separate chunks, CRLF, blank lines and a last line with no newline', async () => {
    const script = `
      const reply = Buffer.from(JSON.stringify({ jsonrpc: '2.0', id: 1, result: { text: 'zażółć gęślą' } }));
      const cut = reply.indexOf(0xC5) + 1;
      process.stdin.once('data', () => {
        process.stdout.write('\\r\\n\\n');
        process.stdout.write(reply.subarray(0, cut));
        setTimeout(() => process.stdout.write(Buffer.concat([reply.subarray(cut), Buffer.from('\\r\\n{"jsonrpc":"2.0","method":"last","params":{"n":2}}')])), 30);
        setTimeout(() => process.exit(0), 120);
      });`;
    const notes: unknown[] = [];
    const { peer } = started({ onNotification: (method, params) => notes.push([method, params]) }, script);
    await expect(peer.request('go', {}, 5000)).resolves.toEqual({ text: 'zażółć gęślą' });
    // The stream ended with its last line unterminated; that line still counts.
    await vi.waitFor(() => expect(notes).toEqual([['last', { n: 2 }]]));
  });

  it('takes several lines in one chunk, in order', async () => {
    const script = `
      const line = (n) => JSON.stringify({ jsonrpc: '2.0', method: 'n', params: { n } });
      process.stdout.write([1, 2, 3].map(line).join('\\n') + '\\n');
      setInterval(() => {}, 1000);`;
    const seen: number[] = [];
    started({ onNotification: (_method, params) => seen.push(params.n) }, script);
    await vi.waitFor(() => expect(seen).toEqual([1, 2, 3]));
  });
});

describe('the ACP peer’s requests', () => {
  it('answers the agent’s request under the agent’s own string id, and an unsupported method with -32601', async () => {
    const script = `
      const out = (m) => process.stdout.write(JSON.stringify({ jsonrpc: '2.0', ...m }) + '\\n');
      out({ id: 'jetski-acp-front:2', method: 'session/request_permission', params: {} });
      out({ id: 'jetski-acp-front:3', method: 'fs/read_text_file', params: {} });
      require('node:readline').createInterface({ input: process.stdin }).on('line', (line) => out({ method: 'seen', params: JSON.parse(line) }));`;
    const seen: any[] = [];
    started({
      onNotification: (_method, params) => seen.push(params),
      onRequest: async (method) => { if (method === 'session/request_permission') return { outcome: { outcome: 'cancelled' } }; throw new AcpError(`Method not found: ${method}`, -32601); },
    }, script);
    await vi.waitFor(() => expect(seen).toHaveLength(2));
    expect(seen).toContainEqual({ jsonrpc: '2.0', id: 'jetski-acp-front:2', result: { outcome: { outcome: 'cancelled' } } });
    expect(seen).toContainEqual({ jsonrpc: '2.0', id: 'jetski-acp-front:3', error: { code: -32601, message: 'Method not found: fs/read_text_file' } });
  });

  it('keeps the agent’s error code, and gives a request with no handler -32601', async () => {
    const script = `
      const out = (m) => process.stdout.write(JSON.stringify({ jsonrpc: '2.0', ...m }) + '\\n');
      out({ id: 7, method: 'anything', params: {} });
      require('node:readline').createInterface({ input: process.stdin }).on('line', (line) => {
        const m = JSON.parse(line);
        if (m.method) out({ id: m.id, error: { code: -32000, message: 'Authentication required' } }); else out({ method: 'seen', params: m });
      });`;
    const seen: any[] = [];
    const { peer } = started({ onNotification: (_method, params) => seen.push(params) }, script);
    const error = await peer.request('session/new', {}, 5000).catch((e: unknown) => e);
    expect(error).toBeInstanceOf(AcpError);
    expect(error).toMatchObject({ code: -32000, message: 'Authentication required' });
    await vi.waitFor(() => expect(seen).toEqual([{ jsonrpc: '2.0', id: 7, error: { code: -32601, message: 'Method not found: anything' } }]));
  });

  it('fails what is waiting, once, when the child exits, naming its exit and what it wrote to stderr without a credential in it', async () => {
    const failures: Error[] = [];
    const { peer } = started({ onFailure: (error) => failures.push(error) }, `process.stderr.write('boom: Bearer abc123def456ghi\\n'); setTimeout(() => process.exit(3), 50);`);
    await expect(peer.request('slow', {}, 5000)).rejects.toThrow('Fake exited (3). boom: Bearer [hidden]');
    expect(failures).toHaveLength(1);
  });

  it('fails a request that gets no answer in time without failing the peer', async () => {
    const { peer } = started({}, `setInterval(() => {}, 1000);`);
    await expect(peer.request('quiet', {}, 100)).rejects.toThrow('Fake did not answer quiet within 0 s.');
    expect(peer.closed).toBe(false);
  });
});

describe('credential redaction', () => {
  it('masks a header value under the header’s own name, Bearer token included', () => {
    expect(redact('x-api-key: abc123secret')).toBe('x-api-key: [hidden]');
    expect(redact('authorization: sk-live-1234')).toBe('authorization: [hidden]');
    expect(redact('wat Authorization: Bearer abc123def456')).toBe('wat Authorization: [hidden] [hidden]');
    expect(redact('nothing here')).toBe('nothing here');
  });

  it('masks a secret we handed the child however it is written', () => {
    expect(redact('token was test-lease-token', ['test-lease-token'])).toBe('token was [hidden]');
  });
});
