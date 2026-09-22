import { promises as fs } from 'node:fs';
import os from 'node:os';
import path from 'node:path';

import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';

import BaseLLMExecutor from '../../src/classes/BaseLLMExecutor.js';
import { Tool, ToolCall, Response, StreamingChunk } from '../../src/classes/LLMExecutor.js';
import { Instrumentation, InstrumentationEvent, InstrumentationEventType } from '../../src/lib/instrumentation.js';
import { runWithWorkingDirectory } from '../../src/lib/working-directory.js';
import { createFileSystemPlugin } from '../../src/plugins/builtin/file-system/index.js';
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

      // The spill lands inside the effective working directory (the fs tools
      // refuse anything outside it), so publish one — otherwise this test
      // writes into the repo's own .synagent/logs.
      const result = await runWithWorkingDirectory(testDataDir, () => executor.executeTool(toolCall));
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

  describe('spill location', () => {
    it('spills into the effective working directory, so the fs tools can read it with no working dir published', async () => {
      // With no working directory published, the spill used to fall back to
      // ~/.synagent/logs, which resolvePath rejects as outside the tool root —
      // so the recovery hint named a file the reader could not open.
      // getEffectiveWorkingDirectory() falls back to process.cwd(), the same
      // root the tools resolve against, so the spill is always reachable.
      // (chdir is unavailable in vitest workers, so stand in process.cwd.)
      vi.spyOn(process, 'cwd').mockReturnValue(testDataDir);
      executor.setToolResponseLimit(1000);
      const bigTool: Tool = {
        name: 'bigTool',
        description: 'Returns a huge JSON response',
        parameters: [],
        executor: async () =>
          JSON.stringify({ items: Array.from({ length: 2000 }, (_, i) => ({ i })) }),
      };
      executor.addTool(bigTool);
      const toolCall: ToolCall = { name: 'bigTool', arguments: {}, id: 'call_spill' };

      const result = await executor.executeTool(toolCall);
      const resultText = typeof result === 'string' ? result : result.content;
      const envelope = JSON.parse(resultText) as { _fullOutputPath?: string };
      expect(typeof envelope._fullOutputPath).toBe('string');
      expect(envelope._fullOutputPath!.startsWith(path.join(testDataDir, '.synagent', 'logs'))).toBe(true);

      // The REAL read tool, with no working directory published, opens it.
      const readTool = createFileSystemPlugin().tools.find((t) => t.name === 'fs_read')!;
      const raw = await readTool.executor({
        path: envelope._fullOutputPath!,
        start_line: 1,
        end_line: 1,
      });
      const parsed = JSON.parse(typeof raw === 'string' ? raw : raw.content) as { ok: boolean };
      expect(parsed.ok).toBe(true);
    });

    it('falls back to the default log directory when the tool root is not writable, instead of losing the payload', async () => {
      // N1 regression: the executor always passes <wd>/.synagent/logs, so an
      // unwritable tool root (read-only install tree, packaged app, or
      // <wd>/.synagent existing as a FILE) used to lose the payload entirely —
      // the envelope came back with no _fullOutputPath and no _readHint, and the
      // executor returned it without ever reaching the legacy trimmer.
      vi.spyOn(process, 'cwd').mockReturnValue(testDataDir);
      // <wd>/.synagent is a file, so <wd>/.synagent/logs cannot be created.
      await fs.writeFile(path.join(testDataDir, '.synagent'), 'not a directory');
      executor.setToolResponseLimit(1000);
      const bigTool: Tool = {
        name: 'bigTool',
        description: 'Returns a huge JSON response',
        parameters: [],
        executor: async () =>
          JSON.stringify({ items: Array.from({ length: 2000 }, (_, i) => ({ i })) }),
      };
      executor.addTool(bigTool);
      const toolCall: ToolCall = { name: 'bigTool', arguments: {}, id: 'call_spill_fallback' };

      const result = await executor.executeTool(toolCall);
      const resultText = typeof result === 'string' ? result : result.content;
      const envelope = JSON.parse(resultText) as { _fullOutputPath?: string; _readHint?: string };

      // FileService.getSynagentDir is mocked to testDataDir, so the fallback is
      // <testDataDir>/logs — inside the tool root, hence readable by fs_read.
      expect(typeof envelope._fullOutputPath).toBe('string');
      expect(envelope._fullOutputPath!.startsWith(path.join(testDataDir, 'logs'))).toBe(true);
      expect(typeof envelope._readHint).toBe('string');

      const readTool = createFileSystemPlugin().tools.find((t) => t.name === 'fs_read')!;
      const raw = await readTool.executor({
        path: envelope._fullOutputPath!,
        start_line: 1,
        end_line: 1,
      });
      const parsed = JSON.parse(typeof raw === 'string' ? raw : raw.content) as { ok: boolean };
      expect(parsed.ok).toBe(true);
    });
  });
});
