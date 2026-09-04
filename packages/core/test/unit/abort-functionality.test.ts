import { afterEach, beforeEach, describe, expect, it } from 'vitest';

import AnthropicLLMExecutor from '../../src/classes/AnthropicLLMExecutor.js';
import GeminiLLMExecutor from '../../src/classes/GeminiLLMExecutor.js';
import type { LLMExecutor } from '../../src/classes/LLMExecutor.js';
import MistralLLMExecutor from '../../src/classes/MistralLLMExecutor.js';
import OpenAILLMExecutor from '../../src/classes/OpenAILLMExecutor.js';

/**
 * Unit test for interrupt/abort plumbing. Exercises the interrupt
 * flag handling on the base class across concrete executor subclasses
 * without hitting any network — we pass bogus api keys / urls and
 * either interrupt before execute or rely on the network call failing
 * fast.
 */
describe('LLMExecutor abort plumbing', () => {
  let executors: LLMExecutor[];

  beforeEach(() => {
    executors = [
      new OpenAILLMExecutor('http://127.0.0.1:1', 'test'),
      new MistralLLMExecutor('test'),
      new AnthropicLLMExecutor('test'),
      new GeminiLLMExecutor('test'),
    ];
  });

  afterEach(() => {
    executors.forEach(e => e.clearInterrupt());
  });

  describe('interrupt() and clearInterrupt()', () => {
    it('toggles flag and reason', () => {
      for (const executor of executors) {
        expect(executor.isExecutionInterrupted()).toBe(false);
        expect(executor.getInterruptReason()).toBeNull();

        executor.interrupt('Test interruption');
        expect(executor.isExecutionInterrupted()).toBe(true);
        expect(executor.getInterruptReason()).toBe('Test interruption');

        executor.clearInterrupt();
        expect(executor.isExecutionInterrupted()).toBe(false);
        expect(executor.getInterruptReason()).toBeNull();
      }
    });
  });

  describe('pre-execute abort', () => {
    it('throws the interrupt reason when interrupt was set before execute', async () => {
      for (const executor of executors) {
        const reason = 'Specific abort reason for testing';
        executor.interrupt(reason);
        await expect(executor.execute('Test prompt')).rejects.toThrow(reason);
      }
    });
  });

  describe('interrupt reason is preserved across executors', () => {
    it('throws Error whose message is the interrupt reason', async () => {
      for (const executor of executors) {
        const reason = `abort-reason-${executor.getName()}`;
        executor.interrupt(reason);
        await expect(executor.execute('Test prompt')).rejects.toThrow(reason);
      }
    });
  });
});
