import fs from 'fs';
import path from 'path';

import StructurizingAgent from '@syndatis-agent/core/agents/StructurizingAgent';
import OpenAILLMExecutor from '@syndatis-agent/core/classes/OpenAILLMExecutor';
import type { Request, Response, NextFunction } from 'express';
import type { Mock, MockedClass } from 'vitest';

import { StructurizingAgentHandler } from '../../src/handlers/StructurizingAgentHandler';

// Mock the two classes the handler touches. Default exports, so mock the
// whole module and provide a factory for the default slot.
vi.mock('@syndatis-agent/core/classes/OpenAILLMExecutor', () => ({
  default: vi.fn(),
}));
vi.mock('@syndatis-agent/core/agents/StructurizingAgent', () => ({
  default: vi.fn(),
}));

const MockedOpenAILLMExecutor = OpenAILLMExecutor as unknown as MockedClass<typeof OpenAILLMExecutor>;
const MockedStructurizingAgent = StructurizingAgent as unknown as MockedClass<typeof StructurizingAgent>;

const SCHEMA = { name: 'noop', schema: { type: 'object' } };

/**
 * Build a handler instance with `executor`, `config`, and `extras`
 * already populated — the BaseAgentHandler `initialize()` would do
 * this, but its real implementation calls PersonaExecutorFactory /
 * MCP wiring that isn't viable in a unit test.
 */
function buildHandler(): StructurizingAgentHandler {
  const handler = new StructurizingAgentHandler();
  (handler as any).executor = { getMessages: vi.fn(() => []), clearMessages: vi.fn(), addMessage: vi.fn() };
  (handler as any).config = { provider: 'local', selectedServerNames: [], systemPrompt: '' };
  (handler as any).extras = { schema: SCHEMA, prompt: 'extract' };
  return handler;
}

describe('StructurizingAgentHandler', () => {
  let handler: StructurizingAgentHandler;
  let mockReq: Partial<Request>;
  let mockRes: Partial<Response>;
  let mockNext: NextFunction;
  const testPdfPath = path.join(__dirname, '../../../core/test/docs/test.pdf');

  beforeEach(() => {
    MockedOpenAILLMExecutor.mockClear();
    MockedStructurizingAgent.mockClear();

    // StructurizingAgent constructor returns an object with setExecutionPrompt.
    // Vitest 4 requires `function`/class form so the mock is callable as a constructor.
    MockedStructurizingAgent.mockImplementation(function () {
      return {
        setExecutionPrompt: vi.fn(),
        setInstrumentation: vi.fn(),
        execute: vi.fn(),
      } as any;
    });

    handler = buildHandler();
    mockReq = {
      session: {} as any,
      body: {},
    };
    mockRes = {
      status: vi.fn().mockReturnThis(),
      json: vi.fn(),
    };
    mockNext = vi.fn() as unknown as NextFunction;
  });

  test('createAgent instantiates a StructurizingAgent and returns 201', async () => {
    await handler.createAgent(mockReq as Request, mockRes as Response, mockNext);

    expect(MockedStructurizingAgent).toHaveBeenCalledTimes(1);
    expect(mockRes.status).toHaveBeenCalledWith(201);
    const body = (mockRes.json as Mock).mock.calls[0][0];
    expect(body.agentInstanceId).toBeDefined();
    expect(handler.getAgentInstance(body.agentInstanceId)).toBeDefined();
  });

  test('createAgent yields a fresh instance on each call', async () => {
    await handler.createAgent(mockReq as Request, mockRes as Response, mockNext);
    const firstId = (mockRes.json as Mock).mock.calls[0][0].agentInstanceId;

    // Reset res capture for the second call
    (mockRes.json as Mock).mockClear();
    (mockRes.status as Mock).mockClear();

    await handler.createAgent(mockReq as Request, mockRes as Response, mockNext);
    const secondId = (mockRes.json as Mock).mock.calls[0][0].agentInstanceId;

    expect(firstId).not.toBe(secondId);
    expect(MockedStructurizingAgent).toHaveBeenCalledTimes(2);
  });

  test('executeCommand dispatches URL input to the agent', async () => {
    await handler.createAgent(mockReq as Request, mockRes as Response, mockNext);
    const instanceId = (mockRes.json as Mock).mock.calls[0][0].agentInstanceId;

    // Replace the registered agent with one whose execute we can inspect.
    const mockAgent = {
      execute: vi.fn().mockResolvedValue({ content: JSON.stringify({ title: 'LLM', summary: 'about llms' }) }),
    };
    (handler as any).agentInstances.set(instanceId, mockAgent);

    mockReq.params = { agentInstanceId: instanceId };
    mockReq.body = { url: 'https://example.com/page' };

    await handler.executeCommand(mockReq as Request, mockRes as Response, mockNext);

    expect(mockAgent.execute).toHaveBeenCalledWith({ url: 'https://example.com/page' });
    expect(mockRes.status).toHaveBeenCalledWith(200);
  });

  test('executeCommand dispatches PDF input to the agent', async () => {
    await handler.createAgent(mockReq as Request, mockRes as Response, mockNext);
    const instanceId = (mockRes.json as Mock).mock.calls[0][0].agentInstanceId;

    const pdfContent = fs.readFileSync(testPdfPath, 'base64');
    const mockAgent = {
      execute: vi.fn().mockResolvedValue({ content: JSON.stringify({ title: 'T', summary: 'S' }) }),
    };
    (handler as any).agentInstances.set(instanceId, mockAgent);

    mockReq.params = { agentInstanceId: instanceId };
    mockReq.body = { filename: 'test.pdf', file: pdfContent };

    await handler.executeCommand(mockReq as Request, mockRes as Response, mockNext);

    expect(mockAgent.execute).toHaveBeenCalledWith({ filename: 'test.pdf', file: pdfContent });
    expect(mockRes.status).toHaveBeenCalledWith(200);
  });

  test('executeCommand returns 404 for an unknown instance id', async () => {
    mockReq.params = { agentInstanceId: 'does-not-exist' };
    mockReq.body = { url: 'https://example.com' };

    await handler.executeCommand(mockReq as Request, mockRes as Response, mockNext);

    expect(mockRes.status).toHaveBeenCalledWith(404);
  });

  test('executeCommand rejects input missing both url and file', async () => {
    await handler.createAgent(mockReq as Request, mockRes as Response, mockNext);
    const instanceId = (mockRes.json as Mock).mock.calls[0][0].agentInstanceId;

    // Replace with an agent so the 404 branch isn't hit first.
    (handler as any).agentInstances.set(instanceId, { execute: vi.fn() });

    mockReq.params = { agentInstanceId: instanceId };
    mockReq.body = {};

    await handler.executeCommand(mockReq as Request, mockRes as Response, mockNext);

    expect(mockRes.status).toHaveBeenCalledWith(400);
    expect(mockRes.json).toHaveBeenCalledWith({
      error: 'Invalid input: must provide either "url" or both "filename" and "file"',
    });
  });

  test('executeCommand rejects input with filename but no file content', async () => {
    await handler.createAgent(mockReq as Request, mockRes as Response, mockNext);
    const instanceId = (mockRes.json as Mock).mock.calls[0][0].agentInstanceId;
    (handler as any).agentInstances.set(instanceId, { execute: vi.fn() });

    mockReq.params = { agentInstanceId: instanceId };
    mockReq.body = { filename: 'test.pdf' };

    await handler.executeCommand(mockReq as Request, mockRes as Response, mockNext);

    expect(mockRes.status).toHaveBeenCalledWith(400);
  });

  test('executeCommand surfaces agent execution errors via next()', async () => {
    await handler.createAgent(mockReq as Request, mockRes as Response, mockNext);
    const instanceId = (mockRes.json as Mock).mock.calls[0][0].agentInstanceId;

    const mockAgent = { execute: vi.fn().mockRejectedValue(new Error('Processing failed')) };
    (handler as any).agentInstances.set(instanceId, mockAgent);

    mockReq.params = { agentInstanceId: instanceId };
    mockReq.body = { url: 'https://example.com' };

    await handler.executeCommand(mockReq as Request, mockRes as Response, mockNext);

    expect(mockNext).toHaveBeenCalledWith(expect.any(Error));
  });

  test('createAgent errors without a schema', async () => {
    (handler as any).extras = {};

    await handler.createAgent(mockReq as Request, mockRes as Response, mockNext);

    expect(mockNext).toHaveBeenCalledWith(expect.any(Error));
  });
});
