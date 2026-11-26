/**
 * OpenCode SDK runner with streaming via parallel event subscription.
 * 
 * The event stream runs in parallel to prompt() to provide real-time updates.
 * prompt() blocks and returns the actual response; events provide streaming display.
 */

import { createOpencode, createOpencodeClient } from '@opencode-ai/sdk';
import type { OpencodeClient } from '@opencode-ai/sdk/client';
import chalk from 'chalk';

import type { ChatOptions, ChatResult } from '../types/index.js';

import { terminalSafe } from './terminal-safe.js';

/** The session an OpenCode event belongs to, when it names one. */
export function eventSessionId(props: any): string | undefined {
  return props?.sessionID ?? props?.part?.sessionID ?? props?.info?.sessionID;
}

/** The text an event adds to the answer: a delta of a text part (newer and older servers). */
export function textDelta(type: string, props: any): string | undefined {
  if (type === 'message.part.delta' && props?.field === 'text' && typeof props.delta === 'string') return props.delta;
  if (type === 'message.part.updated' && props?.part?.type === 'text' && typeof props.delta === 'string') return props.delta;
  return undefined;
}

interface ProviderInfo {
  id: string;
  models: Record<string, { id: string; providerID: string; name: string }>;
}

interface ModelMatch { providerID: string; modelID: string; }

function resolveModelFuzzy(modelStr: string, providers: ProviderInfo[]): ModelMatch | undefined {
  if (!modelStr || !providers.length) return undefined;
  const slashIdx = modelStr.indexOf('/');
  if (slashIdx < 0) return undefined;
  const inputProvider = modelStr.substring(0, slashIdx);
  const inputModel = modelStr.substring(slashIdx + 1);
  const inputProviderLower = inputProvider.toLowerCase();
  const inputModelLower = inputModel.toLowerCase();

  const providerMatches = (pId: string): boolean => {
    const pLower = pId.toLowerCase();
    if (pLower === inputProviderLower || pLower.startsWith(inputProviderLower)) return true;
    if (pLower.includes(inputProviderLower) && inputProviderLower.length >= 2) return true;
    return pLower.replace(/[.\-_]/g, '').includes(inputProviderLower.replace(/[.\-_]/g, ''));
  };

  for (const p of providers) {
    if (p.id === inputProvider && p.models[inputModel]) return { providerID: p.id, modelID: inputModel };
  }
  for (const p of providers) {
    if (p.id.toLowerCase() === inputProviderLower) {
      for (const [id] of Object.entries(p.models)) {
        if (id.toLowerCase() === inputModelLower) return { providerID: p.id, modelID: id };
      }
    }
  }
  const matchingProviders = providers.filter(p => providerMatches(p.id));
  if (matchingProviders.length === 1) {
    const provider = matchingProviders[0];
    for (const [id] of Object.entries(provider.models)) {
      if (id.toLowerCase() === inputModelLower) return { providerID: provider.id, modelID: id };
    }
    const words = inputModelLower.split(/[\s\-_.]+/).filter(w => w.length > 0);
    if (words.length > 0) {
      const matches = Object.entries(provider.models).filter(([id, m]) => {
        const n = (id + ' ' + (m.name || '')).toLowerCase();
        return words.every(w => n.includes(w));
      });
      if (matches.length === 1) return { providerID: provider.id, modelID: matches[0][0] };
    }
  }
  return undefined;
}

const TREE = { tee: '├── ', last: '└── ', pipe: '│   ' };

export class OpenCodeRunner {
  private client: OpencodeClient | undefined;
  private server: any | undefined;
  private ocSessionId: string | undefined;
  private providers: ProviderInfo[] | undefined;

  get sessionId(): string | undefined { return this.ocSessionId; }

  private async ensureClient(options: ChatOptions): Promise<OpencodeClient> {
    if (this.client) return this.client;
    const out = options.onOutput ?? ((l: string) => process.stdout.write(l + '\n'));

    if (options.serverUrl) {
      this.client = createOpencodeClient({ baseUrl: options.serverUrl });
    } else {
      out((`  Starting OpenCode server…`));
      try {
        const result = await createOpencode({ hostname: '127.0.0.1', port: 0, timeout: 8000 });
        this.client = result.client;
        this.server = result.server;
        out(chalk.green(`  ✓ Server at ${result.server.url}`));
      } catch (e: any) {
        throw new Error(`OpenCode server failed: ${e.message}`);
      }
    }
    if (!this.client) throw new Error('OpenCode client not available');

    try {
      const r = await this.client.config.providers();
      if (r.data?.providers) this.providers = r.data.providers.map((p: any) => ({ id: p.id, models: p.models || {} }));
    } catch { /* ignore */ }
    return this.client;
  }

  private resolveModel(options: ChatOptions): ModelMatch | undefined {
    if (options.providerId && options.modelId) return { providerID: options.providerId, modelID: options.modelId };
    if (!options.model?.includes('/')) return undefined;
    const slashIdx = options.model.indexOf('/');
    const providerPart = options.model.substring(0, slashIdx);
    const modelPart = options.model.substring(slashIdx + 1);
    if (this.providers) {
      for (const p of this.providers) {
        if (p.id === providerPart && p.models[modelPart]) return { providerID: providerPart, modelID: modelPart };
      }
      const fuzzy = resolveModelFuzzy(options.model, this.providers);
      if (fuzzy) return fuzzy;
    }
    return { providerID: providerPart, modelID: modelPart };
  }

  async run(options: ChatOptions): Promise<ChatResult> {
    const startTime = Date.now();
    const prompt = options.prompt;
    if (!prompt) return { success: false, resultText: '', error: 'No prompt', duration: 0 };

    const quiet = options.quiet ?? false;
    const verbose = options.verbose ?? false;
    const out = options.onOutput ?? ((line: string) => process.stdout.write(line + '\n'));

    try {
      const client = await this.ensureClient(options);

      // Create session
      if (!this.ocSessionId) {
        if (!quiet) out(chalk.cyan('🤖 opencode'));
        const sr = await client.session.create({ body: { title: 'CLI session' } });
        if (!sr.data) return { success: false, resultText: '', error: 'Session creation failed', duration: Date.now() - startTime };
        this.ocSessionId = (sr.data as any).id;
        if (verbose) out(`${TREE.tee}📋 session: ${this.ocSessionId!.substring(0, 8)}…`);
      }

      // Resolve model
      const modelSpec = this.resolveModel(options);
      if (modelSpec && verbose) out(`${TREE.tee}🔧 model: ${modelSpec.providerID}/${modelSpec.modelID}`);

      // Build prompt body
      const promptBody: Record<string, unknown> = {
        parts: [{ type: 'text' as const, text: prompt }],
      };
      if (modelSpec) promptBody.model = modelSpec;

      // Subscribe to events FIRST (before sending prompt). The subscription
      // is aborted once the answer is in, so the loop below ends.
      const events = new AbortController();
      const eventResult = await client.event.subscribe({ signal: events.signal });
      const ours = (props: any) => {
        const id = eventSessionId(props);
        return id === undefined || id === this.ocSessionId;
      };
      let seenThinking = false;
      let seenResponse = false;
      let seenCompletion = false;
      let accumulatedText = '';

      // Start event listener in background - it updates display but doesn't block
      const eventPromise = (async () => {
        try {
          for await (const evt of eventResult.stream) {
            const evtType = (evt as any).type;
            const props = (evt as any).properties;
            // A server given with --server-url is shared: only this session's events count.
            if (!ours(props)) continue;

            // Track text for streaming
            const delta = textDelta(evtType, props);
            if (delta) {
              accumulatedText += delta;
              if (!quiet && !verbose) {
                process.stdout.write(terminalSafe(delta));
              }
            }

            // Verbose event display (deduplicated)
            if (verbose) {
              // Thinking/reasoning started
              if (evtType === 'message.part.updated' && props?.part?.type === 'reasoning' && !seenThinking) {
                seenThinking = true;
                out(`${TREE.pipe}${('💭 thinking…')}`);
              }
              // Response generation started
              if (evtType === 'message.updated' && props?.info?.role === 'assistant' && !seenResponse) {
                seenResponse = true;
                out(`${TREE.pipe}${('📝 generating response…')}`);
              }
              // Message completed
              if (evtType === 'message.updated' && props?.info?.time?.completed && !seenCompletion) {
                seenCompletion = true;
                const info = props.info;
                if (info.tokens?.total) out(`${TREE.pipe}📊 tokens: ${info.tokens.total} (in: ${info.tokens.input}, out: ${info.tokens.output})`);
                if (info.cost > 0) out(`${TREE.pipe}💰 cost: $${info.cost.toFixed(4)}`);
              }
              // Session idle (all done)
              if (evtType === 'session.idle' || (evtType === 'session.status' && props?.status?.type === 'idle')) {
                break;
              }
              // Server heartbeat (ignore)
              if (evtType === 'server.heartbeat') continue;
            }

            if (evtType === 'session.idle') break;
          }
        } catch { /* stream may close */ }
      })();

      // Send prompt (this blocks until response is complete)
      if (verbose) out(`${TREE.tee}💬 sending…`);

      const promptResult = await client.session.prompt({
        path: { id: this.ocSessionId! },
        body: promptBody as any,
      });

      // Let the last events arrive (2 s at most), then end the subscription.
      await Promise.race([eventPromise, new Promise(resolve => setTimeout(resolve, 2000))]);
      events.abort();

      if (promptResult.error) {
        return { success: false, resultText: '', sessionId: this.ocSessionId, error: String(promptResult.error), duration: Date.now() - startTime };
      }

      // Extract text from response
      const response = promptResult.data as any;
      let resultText = '';
      
      // Try parts array first
      if (response?.parts?.length) {
        for (const p of response.parts) {
          if (p.type === 'text' && p.text) resultText += p.text;
        }
      }
      
      // Fall back to accumulated text from events
      if (!resultText && accumulatedText) {
        resultText = accumulatedText;
      }
      
      // Try info.content
      if (!resultText && response?.info?.content) {
        const c = response.info.content;
        if (typeof c === 'string') resultText = c;
        else if (Array.isArray(c)) for (const b of c) { if (b.type === 'text' && b.text) resultText += b.text; }
      }

      // Final output
      if (!quiet) {
        if (resultText && (verbose || !accumulatedText)) {
          // Verbose mode streams events, not text; and a run may stream nothing.
          out('');
          out(terminalSafe(resultText));
        }
        if (verbose) {
          out(`${TREE.last}✅ done`);
          if (response?.info?.tokens?.total) out((`  tokens: ${response.info.tokens.total}`));
          if (response?.info?.cost > 0) out((`  cost: $${response.info.cost.toFixed(4)}`));
          out((`  duration: ${Date.now() - startTime}ms`));
        }
        if (!verbose && accumulatedText) out('');
      }

      return { success: true, resultText, sessionId: this.ocSessionId, duration: Date.now() - startTime };
    } catch (error: any) {
      return { success: false, resultText: '', error: error?.message ?? String(error), duration: Date.now() - startTime };
    }
  }

  async shutdown(): Promise<void> {
    if (this.server) { try { this.server.close(); } catch { /* ignore */ } this.server = undefined; }
  }
}
