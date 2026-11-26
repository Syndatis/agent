import { Router, type Request } from 'express';

import type { AgentHandler } from '../core/AgentHandler.js';
import type { AgentHandlerLoader } from '../core/AgentHandlerLoader.js';
import type { LinguisticProcessor } from '../server/LinguisticProcessor.js';
import type { SummaryResult } from '../types/external-agent.js';

import { requireAuth } from './auth.js';

function loaderOf(req: Request): AgentHandlerLoader {
  return req.agentHandlerLoader!;
}

/** The handler of the agent this cookie session created (`POST /api/agents`). */
function activeHandler(req: Request): { handler?: AgentHandler; agentId?: string } {
  const agentId = req.session?.activeAgent?.agentId;
  return { agentId, handler: agentId ? loaderOf(req).getHandler(agentId) : undefined };
}

/** The handoff summary of `instanceId` from whichever handler owns it. */
async function summaryOf(loader: AgentHandlerLoader, instanceId: string): Promise<SummaryResult | null> {
  for (const agent of loader.listAvailableAgents()) {
    const handler = loader.getHandler(agent.agentId);
    if (!handler?.getSummary) continue;
    const summary = await handler.getSummary(instanceId);
    if (summary) return summary;
  }
  return null;
}

/**
 * The agent-handler API, mounted at /api/agents: list the configured
 * handlers, create an agent (it becomes the cookie session's active agent),
 * run a command on it, plain or streamed, and hand one agent's work over to
 * another. The handlers are configured in agent-handlers.json and attached
 * to each request as `req.agentHandlerLoader`.
 */
export function createAgentsRouter(linguisticProcessor: LinguisticProcessor | undefined): Router {
  const router = Router();
  router.use(requireAuth);

  router.get('/', (req, res) => {
    res.status(200).json(loaderOf(req).listAvailableAgents());
  });

  router.post('/', async (req, res, next) => {
    const { agentId } = req.body ?? {};
    if (!agentId) {
      res.status(400).json({ error: 'agentId is required.' });
      return;
    }
    const handler = loaderOf(req).getHandler(agentId);
    if (!handler) {
      res.status(400).json({ error: `Invalid agentId: ${agentId}.` });
      return;
    }
    if (linguisticProcessor) handler.setLinguisticProcessor(linguisticProcessor);
    await handler.createAgent(req, res, next);
  });

  // Streams when the client asks for SSE and the handler can.
  router.post('/execute', async (req, res, next) => {
    if (!req.session?.activeAgent) {
      res.status(403).json({ error: 'No active agent.' });
      return;
    }
    const { agentId, handler } = activeHandler(req);
    if (!handler) {
      res.status(404).json({ error: `Handler for agentId '${agentId}' not found.` });
      return;
    }
    const wantsSSE = req.body?.stream === true || req.accepts('text/event-stream');
    if (wantsSSE && handler.executeCommandStreaming) await handler.executeCommandStreaming(req, res, next);
    else await handler.executeCommand(req, res, next);
  });

  /**
   * Always streams, whatever the Accept header; a handler without streaming
   * answers as `/execute` does. Body: `{ parameters: { instruction } }`.
   */
  router.post('/execute/stream', async (req, res, next) => {
    if (!req.session?.activeAgent) {
      res.status(403).json({ error: 'No active agent.' });
      return;
    }
    const { agentId, handler } = activeHandler(req);
    if (!handler) {
      res.status(404).json({ error: `Handler for agentId '${agentId}' not found.` });
      return;
    }
    if (handler.executeCommandStreaming) await handler.executeCommandStreaming(req, res, next);
    else await handler.executeCommand(req, res, next);
  });

  /**
   * A short handoff summary of `instanceId` from the handler that owns it,
   * to feed `/handoff` or a later `POST /api/agents` as `handoffContext`.
   */
  router.get('/:instanceId/summary', async (req, res) => {
    const { instanceId } = req.params;
    const summary = await summaryOf(loaderOf(req), instanceId);
    if (summary) res.status(200).json(summary);
    else res.status(404).json({ error: `No handler owns instance ${instanceId}.` });
  });

  /**
   * One-shot handoff: the summary of `sourceInstanceId`, then a new agent of
   * `targetAgentId` created with it as `handoffContext`. Answers what that
   * creation answers. Body: `{ sourceInstanceId, targetAgentId, extraParams? }`.
   */
  router.post('/handoff', async (req, res, next) => {
    const { sourceInstanceId, targetAgentId, extraParams } = req.body ?? {};
    if (!sourceInstanceId || !targetAgentId) {
      res.status(400).json({ error: 'sourceInstanceId and targetAgentId are required.' });
      return;
    }
    const loader = loaderOf(req);
    const summary = await summaryOf(loader, sourceInstanceId);
    if (!summary) {
      res.status(404).json({ error: `No source agent owns instance ${sourceInstanceId}.` });
      return;
    }
    const target = loader.getHandler(targetAgentId);
    if (!target) {
      res.status(400).json({ error: `Invalid targetAgentId: ${targetAgentId}.` });
      return;
    }
    if (linguisticProcessor) target.setLinguisticProcessor(linguisticProcessor);
    // The target handler reads the handoff from the body.
    const originalBody = req.body;
    req.body = {
      ...(extraParams ?? {}),
      agentId: targetAgentId,
      handoffContext: {
        summary: summary.summary,
        sourceAgentId: summary.agentId,
        sourceAgentType: summary.agentType,
        sourceInstanceId: summary.instanceId,
        result: summary.result,
      },
    };
    try {
      await target.createAgent(req, res, next);
    } finally {
      req.body = originalBody;
    }
  });

  return router;
}
