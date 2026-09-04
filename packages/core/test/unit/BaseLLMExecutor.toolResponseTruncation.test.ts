import { promises as fs } from 'node:fs';
import os from 'node:os';
import path from 'node:path';

import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';

import BaseLLMExecutor from '../../src/classes/BaseLLMExecutor.js';
import { Tool, ToolCall, Response, StreamingChunk } from '../../src/classes/LLMExecutor.js';
import { Instrumentation, InstrumentationEvent, InstrumentationEventType } from '../../src/lib/instrumentation.js';
import { FileService } from '../../src/services/FileService.js';

/**
 * Mock executor with minimal implementation for testing truncation.
 */
class TestExecutor extends BaseLLMExecutor {
  async execute(_prompt: string): Promise<Response> {
    return { content: 'ok' };
  }

  async executePrompt(_prompt: string, _options?: { stream?: boolean }): Promise<Response> {
    return { content: 'ok' };
  }

  async estimateTokensForMessages(_messages: Array<{ role: string; content: string }>): Promise<number> {
    return 0;
  }

  async countTokens(_text: string): Promise<number> {
    return Math.ceil(_text.length / 4);
  }

  async executeStreaming(_prompt: string, _chunkHandler: (chunk: StreamingChunk) => void): Promise<Response> {
    return { content: 'ok' };
  }

  async registerToolResponse(_tool_call_id: string, _result: string): Promise<Response> {
    return { content: _result };
  }

  async toResponse(_response: unknown): Promise<Response> {
    return { content: 'ok' };
  }
}

describe('BaseLLMExecutor.truncateToolResponseIfNeeded', () => {
  let executor: TestExecutor;
  let emittedEvents: InstrumentationEvent[];
  let testDataDir: string;

  beforeEach(async () => {
    testDataDir = await fs.mkdtemp(path.join(os.tmpdir(), 'executor-truncation-'));
    vi.spyOn(FileService, 'getSynagentDir').mockReturnValue(testDataDir);
    executor = new TestExecutor();
    executor.setToolResponseLimit(15000); // 15K tokens default = ~45K chars

    // Capture instrumentation events
    emittedEvents = [];
    const capture: Instrumentation = {
      emit: (event: InstrumentationEvent) => emittedEvents.push(event),
    };
    executor.setInstrumentation(capture);
  });

  afterEach(async () => {
    vi.restoreAllMocks();
    await fs.rm(testDataDir, { recursive: true, force: true });
  });

  describe('token budget checks', () => {
    it('returns result unchanged when under the limit', () => {
      // 40K chars = ~10K tokens, well under 15K budget
      const result = 'x'.repeat(40000);
      const truncated = executor.truncateToolResponseIfNeeded(result, 'test_tool');

      expect(truncated).toBe(result);
      expect(emittedEvents).toHaveLength(0);
    });

    it('returns result unchanged when exactly at the limit', () => {
      // 60K chars = 15K tokens exactly, at the boundary
      const result = 'x'.repeat(60000);
      const truncated = executor.truncateToolResponseIfNeeded(result, 'test_tool');

      expect(truncated).toBe(result);
      expect(emittedEvents).toHaveLength(0);
    });

    it('truncates result when over the limit', () => {
      // 100K chars = ~25K tokens, exceeds 15K budget
      const result = 'x'.repeat(100000);
      const truncated = executor.truncateToolResponseIfNeeded(result, 'test_tool');

      expect(truncated).not.toBe(result);
      // Truncated portion: 15000 * 3 = 45000 chars of original content
      expect(truncated.startsWith('x'.repeat(44999))).toBe(true);
      expect(truncated).toContain('[Response truncated:');
      expect(truncated).toContain('estimated tokens exceeded limit of 15,000');
      expect(truncated).toContain("for tool 'test_tool'");

      // Should have emitted instrumentation event
      expect(emittedEvents).toHaveLength(1);
      expect(emittedEvents[0].type).toBe(InstrumentationEventType.ToolResponseTruncated);
      expect(emittedEvents[0].data as any).toMatchObject({
        toolName: 'test_tool',
        originalEstimatedTokens: 25000,
        originalLength: 100000,
        maxTokens: 15000,
      });
    });

    it('truncates massively oversized responses', () => {
      // Simulate getModelData: 300K chars = ~75K tokens
      const result = JSON.stringify({ records: Array(500).fill({ id: 'x'.repeat(600) }) });
      const truncated = executor.truncateToolResponseIfNeeded(result, 'getModelData');

      expect(truncated.length).toBeLessThan(result.length);
      expect(truncated).toContain('[Response truncated:');
      expect(emittedEvents).toHaveLength(1);
      expect((emittedEvents[0].data as any).toolName).toBe('getModelData');
    });
  });

  describe('disabled truncation', () => {
    it('returns result unchanged when limit is 0 (disabled)', () => {
      executor.setToolResponseLimit(0);
      const result = 'x'.repeat(200000);
      const truncated = executor.truncateToolResponseIfNeeded(result, 'test_tool');

      expect(truncated).toBe(result);
      expect(emittedEvents).toHaveLength(0);
    });
  });

  describe('edge cases', () => {
    it('handles empty string', () => {
      const truncated = executor.truncateToolResponseIfNeeded('', 'test_tool');
      expect(truncated).toBe('');
      expect(emittedEvents).toHaveLength(0);
    });

    it('handles very short string', () => {
      const truncated = executor.truncateToolResponseIfNeeded('ok', 'test_tool');
      expect(truncated).toBe('ok');
      expect(emittedEvents).toHaveLength(0);
    });

    it('preserves JSON structure prefix when truncating JSON', () => {
      const bigJson = JSON.stringify({ data: Array(1000).fill({ key: 'value'.repeat(10) }) });
      const truncated = executor.truncateToolResponseIfNeeded(bigJson, 'api_call');

      // Should start with the opening of the JSON object
      expect(truncated.startsWith('{"data":[')).toBe(true);
      expect(truncated).toContain('[Response truncated:');
    });

    it('handles multiline string responses', () => {
      const multiline = Array(2000).fill('Line of output that is approximately 50 characters long\n').join('');
      const truncated = executor.truncateToolResponseIfNeeded(multiline, 'build_tool');

      expect(truncated).not.toBe(multiline);
      expect(truncated).toContain('[Response truncated:');
      expect(truncated).toContain("for tool 'build_tool'");
    });

    it('handles special characters and unicode', () => {
      const result = '你好世界\n'.repeat(15000); // ~60K chars of Unicode
      const truncated = executor.truncateToolResponseIfNeeded(result, 'unicode_tool');

      // Unicode chars are 3 bytes each, so 8 chars per line * 15000 = 120K chars = 30K tokens
      expect(truncated.length).toBeLessThan(result.length);
      expect(truncated).toContain('[Response truncated:');
    });
  });

  describe('custom limits', () => {
    it('respects a smaller limit', () => {
      executor.setToolResponseLimit(1000); // ~4000 chars
      const result = 'x'.repeat(20000);
      const truncated = executor.truncateToolResponseIfNeeded(result, 'test_tool');

      expect(truncated).not.toBe(result);
      // 1000 * 3 = 3000 chars of content + truncation note
      expect(truncated.startsWith('x'.repeat(2999))).toBe(true);
    });

    it('respects a larger limit', () => {
      executor.setToolResponseLimit(50000); // ~150K chars
      const result = 'x'.repeat(60000); // ~15K tokens
      const truncated = executor.truncateToolResponseIfNeeded(result, 'test_tool');

      expect(truncated).toBe(result);
    });
  });

  describe('integration with executeTool', () => {
    it('truncates tool response during executeTool pipeline', async () => {
      executor.setToolResponseLimit(1000); // Small limit for testing

      const bigTool: Tool = {
        name: 'bigTool',
        description: 'Returns a huge response',
        parameters: [],
        executor: async () => 'x'.repeat(50000),
      };
      executor.addTool(bigTool);

      const toolCall: ToolCall = {
        name: 'bigTool',
        arguments: {},
        id: 'call_1',
      };

      const result = await executor.executeTool(toolCall);
      const resultText = typeof result === 'string' ? result : result.content;

      expect(resultText.length).toBeLessThan(50000);
      // The full pipeline routes through `persistOrTruncateToolResponse`,
      // which uses `LongOutputStore.captureIfTooLong` and emits a
      // head + tail + marker block (`[--- TRUNCATED: N chars omitted
      // from the middle. Full output saved to: ... ---]`). The legacy
      // single-marker form (`[Response truncated:`) is the fallback
      // when the LongOutputStore write fails. Accept either so the
      // test stays useful regardless of which path actually fired.
      expect(resultText).toMatch(/\[(?:Response truncated:|--- TRUNCATED:)/);
      expect(emittedEvents).toHaveLength(3); // ToolCallRequested + ToolResponseTruncated + ToolCallFinished
      const truncationEvent = emittedEvents.find(e => e.type === InstrumentationEventType.ToolResponseTruncated);
      expect(truncationEvent).toBeDefined();
      expect((truncationEvent!.data as any).toolName).toBe('bigTool');
    });

    it('does not truncate when tool response is within limit', async () => {
      executor.setToolResponseLimit(15000);

      const smallTool: Tool = {
        name: 'smallTool',
        description: 'Returns a small response',
        parameters: [],
        executor: async () => 'ok',
      };
      executor.addTool(smallTool);

      const toolCall: ToolCall = {
        name: 'smallTool',
        arguments: {},
        id: 'call_2',
      };

      const result = await executor.executeTool(toolCall);

      expect(result).toBe('ok');
      // Only ToolCallRequested and ToolCallFinished, no truncation event
      const truncationEvent = emittedEvents.find(e => e.type === InstrumentationEventType.ToolResponseTruncated);
      expect(truncationEvent).toBeUndefined();
    });
  });
});
