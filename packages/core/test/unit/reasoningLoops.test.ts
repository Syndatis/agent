/**
 * Looping reasoning sent back with the history makes the next steps loop
 * (see lib/reasoning-loops). What goes back is each step's trace minus the
 * sentences it repeats.
 */
import { describe, expect, it } from 'vitest';

import type { Message } from '../../src/classes/LLMExecutor.js';
import OpenAILLMExecutor from '../../src/classes/OpenAILLMExecutor.js';
import { collapseRepeatedSentences, reasoningToSend } from '../../src/lib/reasoning-loops.js';

const loop =
  'The G3 gate passes on all three models. Hmm. Let me write the response.\n\n' +
  'OK. Writing.\n\nHmm. Let me write the response.\n\nOK. Writing.\n\n' +
  'Let me write the response. The G3 gate passes on all three models. Then poll again.';

describe('collapseRepeatedSentences', () => {
  it('keeps each sentence once, in order, with its layout', () => {
    expect(collapseRepeatedSentences(loop)).toBe(
      'The G3 gate passes on all three models. Hmm. Let me write the response.\n\n' +
      'OK. Writing.\n\nHmm. OK. Writing.\n\nThen poll again.',
    );
  });

  it('matches repeats regardless of case and surrounding space, and keeps short ones', () => {
    // A dropped repeat takes its own trailing space with it; the space before it stays.
    expect(collapseRepeatedSentences('Let me check the log.\n  let me check the LOG.\nOK. OK. OK.')).toBe('Let me check the log.\n  OK. OK. OK.');
  });

  it('leaves reasoning without repeats as it was, and is idempotent', () => {
    const clean = 'Read the bench log first.\nThen compare the two folds, and report the faster one.';
    expect(collapseRepeatedSentences(clean)).toBe(clean);
    const once = collapseRepeatedSentences(loop);
    expect(collapseRepeatedSentences(once)).toBe(once);
  });

  it('is remembered per message, and recomputed when the reasoning changes', () => {
    const message = {};
    expect(reasoningToSend(message, loop)).toBe(collapseRepeatedSentences(loop));
    expect(reasoningToSend(message, 'A new trace entirely. A new trace entirely.')).toBe('A new trace entirely. ');
  });
});

describe('the OpenAI converter sends reasoning back without its loops', () => {
  it('keeps every step a trace, minus the repeats', () => {
    const exec = new OpenAILLMExecutor('test-key');
    const out: any[] = (exec as any).convertMessagesToOpenAIFormat([
      { role: 'user', content: 'Poll the delegate.' },
      { role: 'assistant', content: 'G3 passes.', thinking: loop },
      { role: 'assistant', content: 'Done.', thinking: 'Nothing to repeat here.' },
    ] as Message[]);
    const [first, second] = out.filter((m) => m.role === 'assistant');
    expect(first.reasoning_content).toBe(collapseRepeatedSentences(loop));
    expect(first.reasoning_content.match(/Let me write the response\./g)).toHaveLength(1);
    expect(second.reasoning_content).toBe('Nothing to repeat here.');
  });
});
