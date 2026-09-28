import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';

import { query } from '@anthropic-ai/claude-agent-sdk';
import { setWorkspaceRegistry, WorkspaceRegistry } from '@syndatis-agent/core/services';
import type { Request, Response, NextFunction } from 'express';
import type { Mock, MockedFunction } from 'vitest';

import { ClaudeCodeAgentHandler } from '../../src/handlers/ClaudeCodeAgentHandler';

// Mock the Claude Code SDK
vi.mock('@anthropic-ai/claude-agent-sdk', () => ({
  query: vi.fn(),
}));

const mockedQuery = query as unknown as MockedFunction<typeof query>;

describe('ClaudeCodeAgentHandler', () => {
  let handler: ClaudeCodeAgentHandler;
  let mockReq: Partial<Request>;
  let mockRes: Partial<Response>;
  let mockNext: NextFunction;
  let directory: string;

  beforeEach(() => {
    directory = mkdtempSync(join(tmpdir(), 'claude-handler-'));
    const registry = new WorkspaceRegistry(join(directory, 'workspace.json'));
    registry.ensureDefaults();
    setWorkspaceRegistry(registry);
    handler = new ClaudeCodeAgentHandler();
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
  });
  afterEach(() => {
    setWorkspaceRegistry(null);
    rmSync(directory, { recursive: true, force: true });
  });

  describe('properties', () => {
    test('should have correct static properties', () => {
      expect(handler.agentId).toBe('claudeCodeAgent');
      expect(handler.name).toBe('Claude Code Agent');
      expect(handler.agentType).toBe('claude-code');
      expect(handler.description).toContain('Claude Code');
    });
  });

  describe('createAgent', () => {
    test('should create agent instance and return instanceId', async () => {
      await handler.initialize(
        { provider: 'anthropic', selectedServerNames: [], systemPrompt: '' },
        { model: 'claude-sonnet-4-20250514' },
      );

      await handler.createAgent(mockReq as Request, mockRes as Response, mockNext);

      expect(mockRes.status).toHaveBeenCalledWith(201);
      const response = (mockRes.json as Mock).mock.calls[0][0];
      expect(response.agentInstanceId).toBeDefined();
      expect(response.agentId).toBe('claudeCodeAgent');
      expect(response.agentType).toBe('claude-code');
      expect(mockReq.session!.activeAgent).toBeDefined();
      expect(mockReq.session!.activeAgent!.agentId).toBe('claudeCodeAgent');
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
      expect(session!.instanceId).toBe(response.agentInstanceId);
      expect(session!.baseOptions).toMatchObject({ model: 'opus[1m]' });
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

    test('should execute query and return result', async () => {
      await handler.initialize(
        { provider: 'anthropic', selectedServerNames: [], systemPrompt: '' },
        { model: 'claude-sonnet-4-20250514' },
      );
      await handler.createAgent(mockReq as Request, mockRes as Response, mockNext);

      const instanceId = (mockRes.json as Mock).mock.calls[0][0].agentInstanceId;
      mockReq.params = { agentInstanceId: instanceId };
      mockReq.body = { parameters: { instruction: 'Fix bugs' }, stream: false };

      // Mock the query to return a result
      const mockGenerator = (async function* () {
        yield {
          type: 'system',
          subtype: 'init',
          session_id: 'sdk-session-123',
        } as any;
        yield {
          type: 'result',
          subtype: 'success',
          result: 'Fixed 2 bugs',
          session_id: 'sdk-session-123',
          total_cost_usd: 0.05,
          num_turns: 3,
        } as any;
      })();

      mockedQuery.mockReturnValue(Object.assign(mockGenerator, { close: vi.fn() }) as any);

      await handler.executeCommand(mockReq as Request, mockRes as Response, mockNext);

      expect(mockRes.status).toHaveBeenCalledWith(200);
      const response = (mockRes.json as Mock).mock.calls[1][0];
      expect(response.resultText).toBe('Fixed 2 bugs');
      expect(response.sessionId).toBe('sdk-session-123');
      expect(response.totalCostUsd).toBe(0.05);
      expect(response.numTurns).toBe(3);
    });

    test('passes auto permissions to query even with an older configured permission mode', async () => {
      await handler.initialize(
        { provider: 'anthropic', selectedServerNames: [], systemPrompt: '' },
        {
          model: 'claude-sonnet-4-20250514',
          allowedTools: ['Read', 'Edit'],
          permissionMode: 'acceptEdits',
          cwd: '/tmp/project',
          maxTurns: 10,
        },
      );
      await handler.createAgent(mockReq as Request, mockRes as Response, mockNext);

      const instanceId = (mockRes.json as Mock).mock.calls[0][0].agentInstanceId;
      mockReq.params = { agentInstanceId: instanceId };
      mockReq.body = { parameters: { instruction: 'test' }, stream: false };

      const mockGenerator = (async function* () {
        yield {
          type: 'result',
          subtype: 'success',
          result: 'ok',
          session_id: 'sess-1',
          total_cost_usd: 0,
          num_turns: 1,
        } as any;
      })();

      mockedQuery.mockReturnValue(Object.assign(mockGenerator, { close: vi.fn() }) as any);

      await handler.executeCommand(mockReq as Request, mockRes as Response, mockNext);

      expect(mockedQuery).toHaveBeenCalledWith(
        expect.objectContaining({
          prompt: 'test',
          options: expect.objectContaining({
            model: 'claude-sonnet-4-20250514',
            allowedTools: ['Read', 'Edit', 'mcp__syndatis_knowledge__*'],
            permissionMode: 'auto',
            cwd: '/tmp/project',
            maxTurns: 10,
          }),
        }),
      );
    });

    test('should resume session on second call', async () => {
      await handler.initialize(
        { provider: 'anthropic', selectedServerNames: [], systemPrompt: '' },
        { model: 'claude-sonnet-4-20250514' },
      );
      await handler.createAgent(mockReq as Request, mockRes as Response, mockNext);

      const instanceId = (mockRes.json as Mock).mock.calls[0][0].agentInstanceId;

      // First call
      mockReq.params = { agentInstanceId: instanceId };
      mockReq.body = { parameters: { instruction: 'first' }, stream: false };

      const mockGenerator1 = (async function* () {
        yield {
          type: 'result',
          subtype: 'success',
          result: 'first result',
          session_id: 'sdk-session-abc',
          total_cost_usd: 0,
          num_turns: 1,
        } as any;
      })();
      mockedQuery.mockReturnValue(Object.assign(mockGenerator1, { close: vi.fn() }) as any);

      await handler.executeCommand(mockReq as Request, mockRes as Response, mockNext);

      // Second call should include resume
      Object.assign(handler.getSession(instanceId)!.baseOptions, { permissionMode: 'bypassPermissions', allowDangerouslySkipPermissions: true });
      mockReq.body = { parameters: { instruction: 'second' }, stream: false };

      const mockGenerator2 = (async function* () {
        yield {
          type: 'result',
          subtype: 'success',
          result: 'second result',
          session_id: 'sdk-session-abc',
          total_cost_usd: 0,
          num_turns: 2,
        } as any;
      })();
      mockedQuery.mockReturnValue(Object.assign(mockGenerator2, { close: vi.fn() }) as any);

      await handler.executeCommand(mockReq as Request, mockRes as Response, mockNext);

      const secondCallOptions = mockedQuery.mock.calls[1][0].options as any;
      expect(secondCallOptions.resume).toBe('sdk-session-abc');
      const firstOptions = mockedQuery.mock.calls[0][0].options!;
      expect(firstOptions.permissionMode).toBe('auto');
      expect(firstOptions.model).toBe('claude-sonnet-4-20250514');
      expect(secondCallOptions.model).toBe('claude-sonnet-4-20250514');
      expect(secondCallOptions.permissionMode).toBe('auto');
      expect(secondCallOptions).not.toHaveProperty('allowDangerouslySkipPermissions');
      expect(secondCallOptions.systemPrompt).toMatchObject({ append: expect.stringContaining('Knowledge base') });
      expect(secondCallOptions.mcpServers.syndatis_knowledge.headers.Authorization)
        .not.toBe((firstOptions.mcpServers!.syndatis_knowledge as any).headers.Authorization);
      expect(secondCallOptions).not.toHaveProperty('workspaceScope');
    });
  });

  describe('getAgentInstance', () => {
    test('should always return undefined for external agents', () => {
      expect(handler.getAgentInstance('any-id')).toBeUndefined();
    });
  });

  describe('extractPrompt', () => {
    test('should handle various parameter formats', async () => {
      await handler.initialize(
        { provider: 'anthropic', selectedServerNames: [], systemPrompt: '' },
        {},
      );
      await handler.createAgent(mockReq as Request, mockRes as Response, mockNext);

      const instanceId = (mockRes.json as Mock).mock.calls[0][0].agentInstanceId;
      mockReq.params = { agentInstanceId: instanceId };

      // Test with query field
      mockReq.body = { parameters: { query: 'test query' }, stream: false };
      const mockGen = (async function* () {
        yield { type: 'result', subtype: 'success', result: 'ok', session_id: 's1', total_cost_usd: 0, num_turns: 1 } as any;
      })();
      mockedQuery.mockReturnValue(Object.assign(mockGen, { close: vi.fn() }) as any);

      await handler.executeCommand(mockReq as Request, mockRes as Response, mockNext);
      expect(mockedQuery).toHaveBeenCalledWith(
        expect.objectContaining({ prompt: 'test query' }),
      );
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
