import type { StreamingChunk } from '@syndatis-agent/core/classes/LLMExecutor';

import { isEphemeralEvent, type SessionWireEvent } from '../../src/instrumentation/event-log.js';
import { SSEStreamInstrumentation } from '../../src/instrumentation/SSEStreamInstrumentation.js';
import { WorkflowManager } from '../../src/services/WorkflowManager.js';

/**
 * A run's streamed text reaches its viewers tagged with the executor that
 * produced it. A request sent again after part of its reply streamed is
 * announced with the same tag, so a viewer drops that attempt from the
 * right bubble; the announcement is never stored.
 */
describe('a workflow run streaming to its viewers', () => {
  test('a retried request is announced as an ephemeral stream_reset carrying the stream\'s source', () => {
    let handler: ((chunk: StreamingChunk) => void) | undefined;
    const agent = {
      setChunkHandler: (h: (chunk: StreamingChunk) => void) => { handler = h; },
      getExecutor: () => ({ getName: () => 'reviewer' }),
    };
    const sse = new SSEStreamInstrumentation();
    const seen: SessionWireEvent[] = [];
    sse.setOnEventCallback((event) => seen.push(event as SessionWireEvent));
    const manager = new WorkflowManager({ provider: 'openai' });
    (manager as unknown as { streamChunks: (a: unknown, s: SSEStreamInstrumentation) => void }).streamChunks(agent, sse);

    handler!({ delta: 'half an answer', reasoning_delta: 'thinking' });
    handler!({ delta: '', reset: true });
    handler!({ delta: 'the answer' });

    expect(seen.map((e) => [e.type, e.data])).toEqual([
      ['reasoning_token', { delta: 'thinking', source: 'reviewer' }],
      ['token', { delta: 'half an answer', source: 'reviewer' }],
      ['stream_reset', { ephemeral: true, source: 'reviewer' }],
      ['token', { delta: 'the answer', source: 'reviewer' }],
    ]);
    expect(isEphemeralEvent(seen[2])).toBe(true);
  });
});
