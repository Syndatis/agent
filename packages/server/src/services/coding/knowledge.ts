import type { Options } from '@anthropic-ai/claude-agent-sdk';

import { KNOWLEDGE_MCP_NAME, type KnowledgeMcpLease } from '../KnowledgeMcpBridge.js';

export function withClaudeKnowledge(options: Options, lease: KnowledgeMcpLease): Options {
  const base = options.systemPrompt;
  return {
    ...options,
    systemPrompt: typeof base === 'string' ? `${base}\n\n${lease.instructions}`
      : Array.isArray(base) ? [...base, lease.instructions]
        : { ...base, type: 'preset', preset: 'claude_code', append: `${base?.append ?? ''}\n\n${lease.instructions}` },
    mcpServers: { ...options.mcpServers, [KNOWLEDGE_MCP_NAME]: {
      type: 'http', url: lease.url, headers: { Authorization: `Bearer ${lease.token}` },
    } },
    allowedTools: [...(options.allowedTools ?? []), `mcp__${KNOWLEDGE_MCP_NAME}__*`],
  };
}
