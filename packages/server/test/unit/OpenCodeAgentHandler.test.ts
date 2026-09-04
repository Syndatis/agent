import { createOpencodeClient } from '@opencode-ai/sdk';
import type { Request, Response, NextFunction } from 'express';
import type { Mock, MockedFunction } from 'vitest';

import { OpenCodeAgentHandler } from '../../src/handlers/OpenCodeAgentHandler';

// Mock the OpenCode SDK. The handler imports both `createOpencode` (managed
// server spawn, used when no serverUrl is given) and `createOpencodeClient`
// (direct connection) from '@opencode-ai/sdk'. Default behaviour:
//   - createOpencode throws, forcing the handler to fall back to
//     createOpencodeClient against the default baseUrl
//   - createOpencodeClient returns a mock client built per-test
vi.mock('@opencode-ai/sdk', () => ({
  createOpencode: vi.fn().mockRejectedValue(new Error('no managed server in tests')),
  createOpencodeClient: vi.fn(),
}));

const mockedCreateClient = createOpencodeClient as unknown as MockedFunction<typeof createOpencodeClient>;

// Build a mock client with session/event/global methods
function createMockOpencodeClient() {
  return {
    session: {
      create: vi.fn().mockResolvedValue({
        data: { id: 'oc-session-123' },
        error: undefined,
      }),
      prompt: vi.fn().mockResolvedValue({
        data: {
          info: { id: 'msg-1', role: 'assistant', time: { completed: Date.now() } },
          parts: [{ type: 'text', text: 'Hello from OpenCode!' }],
        },
        error: undefined,
      }),
      list: vi.fn().mockResolvedValue({
        data: [],
        error: undefined,
      }),
    },
    event: {
      subscribe: vi.fn().mockResolvedValue({
        stream: (async function* () {
          // No events by default
        })(),
      }),
    },
    global: {},
  };
}

describe('OpenCodeAgentHandler', () => {
  let handler: OpenCodeAgentHandler;
  let mockReq: Partial<Request>;
  let mockRes: Partial<Response>;
  let mockNext: NextFunction;

  beforeEach(() => {
    handler = new OpenCodeAgentHandler();
    mockReq = {
      session: {} as Request['session'],
      body: {},
      accepts: vi.fn().mockReturnValue(false),
    };
    mockRes = {
      status: vi.fn().mockReturnThis(),
      json: vi.fn(),
      write: vi.fn(),
      end: vi.fn(),
      setHeader: vi.fn(),
      flushHeaders: vi.fn(),
      headersSent: false,
    };
    mockNext = vi.fn() as unknown as NextFunction;
    vi.clearAllMocks();

    // Default mock client
    mockedCreateClient.mockReturnValue(createMockOpencodeClient() as any);
  });

  describe('properties', () => {
    test('should have correct static properties', () => {
      expect(handler.agentId).toBe('openCodeAgent');
      expect(handler.name).toBe('OpenCode Agent');
      expect(handler.agentType).toBe('opencode');
      expect(handler.description).toContain('OpenCode');
    });
  });

  describe('initialize', () => {
    test('should initialize and create client', async () => {
      const config = { provider: 'anthropic', selectedServerNames: [], systemPrompt: '' };
      const extras = {
        serverUrl: 'http://localhost:4096',
        providerId: 'anthropic',
        modelId: 'claude-3-5-sonnet-20241022',
      };

      await handler.initialize(config, extras);

      expect(mockedCreateClient).toHaveBeenCalledWith(
        expect.objectContaining({
          baseUrl: 'http://localhost:4096',
        }),
      );
    });

    test('should default to localhost:4096', async () => {
      const config = { provider: 'anthropic', selectedServerNames: [], systemPrompt: '' };

      await handler.initialize(config, undefined);

      expect(mockedCreateClient).toHaveBeenCalledWith(
        expect.objectContaining({
          baseUrl: 'http://127.0.0.1:4096',
        }),
      );
    });
  });

  describe('createAgent', () => {
    test('should create agent instance and OpenCode session', async () => {
      await handler.initialize(
        { provider: 'anthropic', selectedServerNames: [], systemPrompt: '' },
        { serverUrl: 'http://localhost:4096' },
      );

      await handler.createAgent(mockReq as Request, mockRes as Response, mockNext);

      expect(mockRes.status).toHaveBeenCalledWith(201);
      const response = (mockRes.json as Mock).mock.calls[0][0];
      expect(response.agentInstanceId).toBeDefined();
      expect(response.agentId).toBe('openCodeAgent');
      expect(response.agentType).toBe('opencode');
      expect(response.openCodeSessionId).toBe('oc-session-123');
      expect(mockReq.session!.activeAgent).toBeDefined();
    });

    test('should store the session internally', async () => {
      await handler.initialize(
        { provider: 'anthropic', selectedServerNames: [], systemPrompt: '' },
        {},
      );
      await handler.createAgent(mockReq as Request, mockRes as Response, mockNext);

      const response = (mockRes.json as Mock).mock.calls[0][0];
      const session = handler.getSession(response.agentInstanceId);
      expect(session).toBeDefined();
      expect(session!.sdkSessionId).toBe('oc-session-123');
    });

    test('should handle OpenCode session creation failure', async () => {
      const mockClient = createMockOpencodeClient();
      mockClient.session.create.mockResolvedValueOnce({
        data: undefined,
        error: 'Server error',
      });
      mockedCreateClient.mockReturnValue(mockClient as any);

      await handler.initialize(
        { provider: 'anthropic', selectedServerNames: [], systemPrompt: '' },
        {},
      );

      await handler.createAgent(mockReq as Request, mockRes as Response, mockNext);

      expect(mockNext).toHaveBeenCalledWith(expect.any(Error));
    });
  });

  describe('executeCommand (non-streaming)', () => {
    test('should return 404 for unknown instance', async () => {
      mockReq.params = { agentInstanceId: 'nonexistent' };
      mockReq.body = { parameters: { instruction: 'test' } };

      await handler.executeCommand(mockReq as Request, mockRes as Response, mockNext);

      expect(mockRes.status).toHaveBeenCalledWith(404);
    });

    test('should return 400 when no prompt provided', async () => {
      await handler.initialize(
        { provider: 'anthropic', selectedServerNames: [], systemPrompt: '' },
        {},
      );
      await handler.createAgent(mockReq as Request, mockRes as Response, mockNext);

      const instanceId = (mockRes.json as Mock).mock.calls[0][0].agentInstanceId;
      mockReq.params = { agentInstanceId: instanceId };
      mockReq.body = { parameters: {} };

      await handler.executeCommand(mockReq as Request, mockRes as Response, mockNext);

      expect(mockRes.status).toHaveBeenCalledWith(400);
    });

    test('should send prompt and return result', async () => {
      await handler.initialize(
        { provider: 'anthropic', selectedServerNames: [], systemPrompt: '' },
        { providerId: 'anthropic', modelId: 'claude-3-5-sonnet-20241022' },
      );
      await handler.createAgent(mockReq as Request, mockRes as Response, mockNext);

      const instanceId = (mockRes.json as Mock).mock.calls[0][0].agentInstanceId;
      mockReq.params = { agentInstanceId: instanceId };
      mockReq.body = { parameters: { instruction: 'Hello!' }, stream: false };

      await handler.executeCommand(mockReq as Request, mockRes as Response, mockNext);

      expect(mockRes.status).toHaveBeenCalledWith(200);
      const response = (mockRes.json as Mock).mock.calls[1][0];
      expect(response.resultText).toBe('Hello from OpenCode!');
      expect(response.sessionId).toBe('oc-session-123');

      // Verify the client was called with the right params
      const mockClient = mockedCreateClient.mock.results[0].value as any;
      expect(mockClient.session.prompt).toHaveBeenCalledWith(
        expect.objectContaining({
          path: { id: 'oc-session-123' },
          body: expect.objectContaining({
            parts: [{ type: 'text', text: 'Hello!' }],
            model: { providerID: 'anthropic', modelID: 'claude-3-5-sonnet-20241022' },
          }),
        }),
      );
    });
  });

  describe('getAgentInstance', () => {
    test('should always return undefined for external agents', () => {
      expect(handler.getAgentInstance('any-id')).toBeUndefined();
    });
  });

  describe('shutdown', () => {
    test('should clear all sessions', async () => {
      await handler.initialize(
        { provider: 'anthropic', selectedServerNames: [], systemPrompt: '' },
        {},
      );
      await handler.createAgent(mockReq as Request, mockRes as Response, mockNext);

      const instanceId = (mockRes.json as Mock).mock.calls[0][0].agentInstanceId;
      expect(handler.getSession(instanceId)).toBeDefined();

      await handler.shutdown();

      expect(handler.getSession(instanceId)).toBeUndefined();
    });
  });

  describe('setLinguisticProcessor', () => {
    test('should set and get linguistic processor', () => {
      const mockProc = {} as any;
      handler.setLinguisticProcessor(mockProc);
      expect(handler.getLinguisticProcessor()).toBe(mockProc);
    });
  });
});
