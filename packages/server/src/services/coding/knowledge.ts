import type { Options } from '@anthropic-ai/claude-agent-sdk';

import { KNOWLEDGE_MCP_NAME, type KnowledgeMcpLease } from '../KnowledgeMcpBridge.js';

import { CODING_AGENT_CALL_TIMEOUT_MS } from './delegation.js';

/** `extra` after whatever system prompt the options carry, in each shape the SDK takes. */
function appended(base: Options['systemPrompt'], extra: string): Options['systemPrompt'] {
  if (typeof base === 'string') return `${base}\n\n${extra}`;
  if (Array.isArray(base)) return [...base, extra];
  if (base?.type === 'custom') {
    return { ...base, prompt: Array.isArray(base.prompt) ? [...base.prompt, extra] : `${base.prompt}\n\n${extra}` };
  }
  return { ...base, type: 'preset', preset: 'claude_code', append: `${base?.append ?? ''}\n\n${extra}` };
}

/**
 * The knowledge server, and the protocol in the system prompt. This append is
 * the one copy: Claude Code also renders an MCP server's `instructions`, but
 * cuts them at 2,048 characters (CLI 2.1.294), so the bridge declares none.
 */
export function withClaudeKnowledge(options: Options, lease: KnowledgeMcpLease): Options {
  return {
    ...options,
    systemPrompt: appended(options.systemPrompt, lease.instructions),
    mcpServers: { ...options.mcpServers, [KNOWLEDGE_MCP_NAME]: {
      type: 'http', url: lease.url, headers: { Authorization: `Bearer ${lease.token}` },
      // coding_agent_wait blocks for minutes; without a timeout an HTTP call is held to a shorter request budget.
      timeout: CODING_AGENT_CALL_TIMEOUT_MS,
    } },
    allowedTools: [...(options.allowedTools ?? []), `mcp__${KNOWLEDGE_MCP_NAME}__*`],
  };
}
