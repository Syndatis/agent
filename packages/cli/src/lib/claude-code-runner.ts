/**
 * Claude Code SDK runner with streaming and fine-grained event support.
 */

import { query } from '@anthropic-ai/claude-agent-sdk';
import type { Options, SDKMessage, SDKAssistantMessage, SDKResultMessage } from '@anthropic-ai/claude-agent-sdk';
import chalk from 'chalk';

import type { ChatOptions, ChatResult } from '../types/index.js';

import { terminalSafe } from './terminal-safe.js';

/**
 * Tools that run without asking when `--allowed-tools` names none: reading
 * and searching only. A shell (`Bash`) or edits must be named.
 */
export const DEFAULT_ALLOWED_TOOLS = ['Read', 'Glob', 'Grep'];

interface TreeItem {
  kind: 'tool' | 'subagent' | 'summary' | 'error';
  icon: string;
  label: string;
  detail?: string;
  children?: string[];
}

const TREE = { tee: '├── ', last: '└── ', pipe: '│   ' };

export class ClaudeCodeRunner {
  private sdkSessionId: string | undefined;
  private accumulatedCost: number = 0;

  get sessionId(): string | undefined { return this.sdkSessionId; }
  get totalCostUsd(): number { return this.accumulatedCost; }

  async run(options: ChatOptions): Promise<ChatResult> {
    const startTime = Date.now();
    const prompt = options.prompt;
    if (!prompt) return { success: false, resultText: '', error: 'No prompt', duration: 0 };

    const quiet = options.quiet ?? false;
    const verbose = options.verbose ?? false;
    const out = options.onOutput ?? ((line: string) => process.stdout.write(line + '\n'));

    const sdkOptions: Options = {
      cwd: options.cwd,
      model: options.model,
      permissionMode: (options.permissionMode as Options['permissionMode']) ?? 'default',
      allowedTools: options.allowedTools ?? DEFAULT_ALLOWED_TOOLS,
      maxTurns: options.maxTurns,
      maxBudgetUsd: options.maxBudgetUsd,
    };
    if (options.resumeSession) sdkOptions.resume = options.resumeSession;
    if (options.continueSession) sdkOptions.continue = true;
    if (options.systemPrompt) sdkOptions.systemPrompt = options.systemPrompt;

    if (this.sdkSessionId && !options.resumeSession && !options.continueSession) {
      sdkOptions.resume = this.sdkSessionId;
    }

    const items: TreeItem[] = [];
    let resultText = '';
    let sdkSessionId: string | undefined;
    let totalCost = 0;
    let numTurns = 0;
    // Without partial messages each assistant message carries its text whole,
    // and one message may be delivered more than once: each block is printed
    // once, keyed by its message and place.
    const printedBlocks = new Set<string>();
    let streamedText = '';

    try {
      const q = query({ prompt, options: sdkOptions });

      if (!quiet) {
        if (verbose) out(chalk.cyan('🤖 claude-code'));
        else out(('Thinking…'));
      }

      for await (const message of q) {
        const msg = message as SDKMessage;

        // System/init
        if (msg.type === 'system' && (msg as any).subtype === 'init') {
          if ((msg as any).session_id) sdkSessionId = (msg as any).session_id;
          if (verbose) {
            const sys = msg as any;
            if (sys.cwd) out(`${TREE.tee}📁 cwd: ${sys.cwd}`);
            if (sys.model) out(`${TREE.tee}🔧 model: ${sys.model}`);
            if (sys.tools?.length) out(`${TREE.tee}🧰 tools: ${sys.tools.slice(0, 5).join(', ')}${sys.tools.length > 5 ? '…' : ''}`);
          }
        }

        // Assistant message with content
        if (msg.type === 'assistant') {
          const assistant = msg as SDKAssistantMessage;
          if (!sdkSessionId) sdkSessionId = assistant.session_id;

          const messageKey = assistant.message?.id ?? assistant.uuid;
          for (const [index, block] of (assistant.message?.content ?? []).entries()) {
            const b = block as any;

            // Text blocks
            if (b.type === 'text' && b.text) {
              const key = `${messageKey}#${index}`;
              if (!printedBlocks.has(key)) {
                printedBlocks.add(key);
                const text = terminalSafe(b.text);
                streamedText += `${streamedText ? '\n' : ''}${b.text}`;
                if (verbose) {
                  if (text.trim()) out(`${TREE.pipe}📝 ` + text.replace(/\n/g, '\n' + TREE.pipe));
                } else if (!quiet) {
                  process.stdout.write(`${text}${text.endsWith('\n') ? '' : '\n'}`);
                }
              }
            }

            // Tool use blocks
            if (b.type === 'tool_use') {
              const detail = terminalSafe(String(b.input?.file_path || b.input?.command || b.input?.pattern || ''));
              items.push({ kind: 'tool', icon: toolIcon(b.name), label: b.name, detail: detail.substring(0, 60) });
              if (verbose) out(`${TREE.tee}${toolIcon(b.name)} ${chalk.bold(b.name)}${detail ? (' ' + detail) : ''}`);
            }
            if (b.type === 'server_tool_use') {
              const detail = terminalSafe(String(b.input?.command || b.input?.url || ''));
              items.push({ kind: 'tool', icon: toolIcon(b.name), label: b.name, detail: detail.substring(0, 60) });
              if (verbose) out(`${TREE.tee}${toolIcon(b.name)} ${chalk.bold(b.name)}${detail ? (' ' + detail) : ''}`);
            }
            if (b.type === 'mcp_tool_use') {
              const detail = b.server_name ? `[${b.server_name}]` : '';
              items.push({ kind: 'tool', icon: '🔌', label: b.name, detail });
              if (verbose) out(`${TREE.tee}🔌 ${chalk.bold(b.name)}${detail ? (' ' + detail) : ''}`);
            }
          }
        }

        // Tool progress
        if ((msg as any).type === 'tool_progress') {
          const tp = msg as any;
          if (verbose) out(`${TREE.pipe}${(`⏳ ${tp.tool_name}: ${tp.elapsed_time_seconds}s`)}`);
        }

        // Task started (subagent)
        if ((msg as any).type === 'task_started' && !(msg as any).skip_transcript) {
          const ts = msg as any;
          items.push({ kind: 'subagent', icon: '📋', label: trunc(ts.description || 'Subagent task', 60) });
          if (verbose) out(`${TREE.tee}📋 ${chalk.blue(trunc(ts.description || 'working…', 60))}`);
        }

        // Task notification (subagent completed)
        if ((msg as any).type === 'task_notification') {
          const tn = msg as any;
          const statusIcon = tn.status === 'completed' ? '✓' : tn.status === 'failed' ? '✗' : '⏹';
          const dur = tn.usage ? `${tn.usage.duration_ms}ms` : '';
          if (verbose) out(`${TREE.pipe}${statusIcon} ${(trunc(tn.summary || tn.status, 60))}${dur ? (` (${dur})`) : ''}`);
        }

        // Result
        if (msg.type === 'result') {
          const result = msg as SDKResultMessage;
          if (result.session_id) sdkSessionId = result.session_id;
          totalCost = result.total_cost_usd;
          numTurns = result.num_turns;

          if (result.subtype === 'success') {
            resultText = result.result;
          } else {
            resultText = (result as any).errors?.join('\n') ?? 'Agent error';
            items.push({ kind: 'error', icon: '✗', label: trunc(resultText, 80) });
          }
        }
      }

      // Persist state
      if (sdkSessionId) this.sdkSessionId = sdkSessionId;
      this.accumulatedCost += totalCost;

      // Final output
      if (!quiet) {
        if (verbose) {
          if (resultText && !streamedText.includes(resultText)) {
            out('');
            out(terminalSafe(resultText));
          }
          out(`${TREE.last}✅ done`);
          const parts: string[] = [];
          if (numTurns > 0) parts.push(`${numTurns} turn${numTurns !== 1 ? 's' : ''}`);
          if (totalCost > 0) parts.push(`$${totalCost.toFixed(4)}`);
          parts.push(`${Date.now() - startTime}ms`);
          out((`  ${parts.join(', ')}`));
          if (this.sdkSessionId) out((`  session: ${this.sdkSessionId}`));
        } else if (resultText && !streamedText.includes(resultText)) {
          // Nothing streamed carried the answer (an error result, say): print it.
          process.stdout.write(`${terminalSafe(resultText)}\n`);
        }
        out('');
      }

      return { success: true, resultText, sessionId: this.sdkSessionId, totalCostUsd: totalCost, numTurns, duration: Date.now() - startTime };
    } catch (error: any) {
      if (!quiet && verbose) out(`${TREE.last}${chalk.red('✗ ')}${error?.message ?? String(error)}`);
      return { success: false, resultText: '', sessionId: this.sdkSessionId, totalCostUsd: totalCost, error: error?.message ?? String(error), duration: Date.now() - startTime };
    }
  }
}

function toolIcon(name: string): string {
  const n = (name || '').toLowerCase();
  if (n === 'read') return '📖';
  if (n === 'edit' || n === 'write' || n === 'multiedit') return '✏️';
  if (n === 'bash') return '⚡';
  if (n === 'glob') return '📁';
  if (n === 'grep') return '🔎';
  if (n.includes('web_search')) return '🔍';
  if (n.includes('web_fetch')) return '🌐';
  if (n.startsWith('mcp')) return '🔌';
  return '🔧';
}

function trunc(s: string, max: number): string {
  if (!s) return '';
  return s.length <= max ? s : s.substring(0, max - 1) + '…';
}
