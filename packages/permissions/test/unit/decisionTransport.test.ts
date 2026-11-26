import { createServer } from 'node:http';

import { expect, test } from 'vitest';

import { reviewToolRisk } from '../../src/decision.js';
import { defaultSettings, RISK_DIMENSIONS } from '../../src/index.js';

const keys = [...RISK_DIMENSIONS, 'needsMoreContext'];

test.each(['openai-decisions', 'systemone'] as const)('the real OpenAI SDK sends the %s contract and accepts an unauthenticated local endpoint', async protocol => {
  let received: { path?: string; auth?: string; body?: any } = {};
  const server = createServer((req, res) => {
    let text = '';
    req.on('data', chunk => { text += chunk; });
    req.on('end', () => {
      received = { path: req.url, auth: req.headers.authorization, body: JSON.parse(text) };
      const answers = protocol === 'openai-decisions'
        ? keys.map(name => ({ name, type: 'score', score: 1 }))
        : Object.fromEntries(keys.map(key => [key, { type: 'score', score: 1 }]));
      res.setHeader('Content-Type', 'application/json'); res.end(JSON.stringify({ model: 'test', answers }));
    });
  });
  await new Promise<void>(resolve => server.listen(0, '127.0.0.1', resolve));
  try {
    const address = server.address() as { port: number };
    const result = await reviewToolRisk({ ...defaultSettings().decision, protocol, baseUrl: `http://127.0.0.1:${address.port}/v1` }, { name: 'read', arguments: { path: 'a' } }, []);
    expect(result.credentialLeak).toBe(0.25);
    expect(received.path).toBe(protocol === 'openai-decisions' ? '/v1/decisions' : '/v1/systemone');
    expect(received.auth).toBeUndefined();
    if (protocol === 'openai-decisions') expect(received.body.questions[0].levels).toHaveLength(5);
    else expect(received.body.questions.malicious.criteria).toHaveLength(5);
  } finally {
    server.closeAllConnections(); await new Promise<void>((resolve, reject) => server.close(error => error ? reject(error) : resolve()));
  }
});
