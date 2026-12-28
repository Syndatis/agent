import { randomUUID } from 'node:crypto';
import { EventEmitter } from 'node:events';
import { mkdir, readFile } from 'node:fs/promises';
import { homedir } from 'node:os';
import { dirname, join } from 'node:path';

import { writeFileAtomic } from '@syndatis-agent/core/lib/atomic-write';
import type { ToolPermissionVerdict } from '@syndatis-agent/core/lib/tool-permissions';
import {
  checkRules, defaultSettings, exceededRisks, PREDEFINED_PACKS, validateSettings,
  type ApprovalSnapshot, type PendingApproval, type PermissionRule, type PermissionSettings, type PublicPermissionSettings,
  type RiskScores, type ToolInvocation,
} from '@syndatis-agent/permissions';
import { reviewToolRisk } from '@syndatis-agent/permissions/decision';

const ruleKey = (rule: PermissionRule): string => JSON.stringify([rule.tool, rule.effect, Object.entries(rule.arguments ?? {}).sort()]);

/**
 * Saved settings with each predefined pack as this version ships it, so a
 * widened deny list reaches settings saved before it. A pack under a
 * predefined id that holds a rule the shipped one lacks is the user's own
 * edit and stays as saved, as do packs under ids of their own.
 */
export function withCurrentPredefinedPacks(settings: PermissionSettings): PermissionSettings {
  const shipped = new Map(PREDEFINED_PACKS.map((pack) => [pack.id, pack]));
  const packs = settings.packs.map((pack) => {
    const current = shipped.get(pack.id);
    if (!current) return pack;
    const known = new Set(current.rules.map(ruleKey));
    return pack.rules.every((rule) => known.has(ruleKey(rule))) ? structuredClone(current) : pack;
  });
  return { ...settings, packs };
}

/** The decision API's key: the saved one, else the protocol's environment variable. */
function decisionApiKey(decision: PermissionSettings['decision']): string | undefined {
  return decision.apiKey || (decision.protocol === 'openai-decisions' ? process.env.OPENAI_API_KEY : process.env.SYSTEM_ONE_API_KEY);
}

export class NativePermissions {
  private settings?: Promise<PermissionSettings>;
  private revision = 0;
  private saving: Promise<void> = Promise.resolve();
  private readonly events = new EventEmitter();
  private readonly pending = new Map<string, { view: PendingApproval; settle: (allowed: boolean) => void }>();

  constructor(
    private readonly file = process.env.SYNDATIS_PERMISSIONS_FILE || join(homedir(), '.synagent', 'permissions.json'),
    private readonly review = reviewToolRisk,
  ) { this.events.setMaxListeners(0); }

  private load(): Promise<PermissionSettings> {
    return this.settings ??= readFile(this.file, 'utf8').then(value => withCurrentPredefinedPacks(validateSettings(JSON.parse(value)))).catch(error => {
      if ((error as NodeJS.ErrnoException).code === 'ENOENT') return defaultSettings();
      this.settings = undefined;
      throw new Error('Permission settings could not be read. Fix them in Permission settings before running tools.');
    });
  }
  async getSettings(): Promise<PublicPermissionSettings> {
    const settings = structuredClone(await this.load());
    const { apiKey: _apiKey, ...decision } = settings.decision;
    return { ...settings, decision: { ...decision, hasApiKey: !!decisionApiKey(settings.decision) } };
  }
  saveSettings(input: unknown): Promise<PublicPermissionSettings> {
    const work = this.saving.then(async () => {
      const previous = await this.load().catch(() => defaultSettings());
      const next = validateSettings(input);
      if (next.decision.apiKey === undefined && previous.decision.apiKey && next.decision.baseUrl === previous.decision.baseUrl && next.decision.protocol === previous.decision.protocol) next.decision.apiKey = previous.decision.apiKey;
      await mkdir(dirname(this.file), { recursive: true });
      await writeFileAtomic(this.file, JSON.stringify(next, null, 2) + '\n', { mode: 0o600 });
      this.settings = Promise.resolve(next);
      this.revision++;
      // A permission change invalidates decisions made under the previous settings.
      for (const item of [...this.pending.values()]) item.settle(false);
    });
    this.saving = work.catch(() => {});
    return work.then(() => this.getSettings());
  }
  snapshot(): ApprovalSnapshot { return { pending: [...this.pending.values()].map(item => structuredClone(item.view)) }; }
  subscribe(listener: (snapshot: ApprovalSnapshot) => void): () => void {
    this.events.on('changed', listener);
    return () => { this.events.off('changed', listener); };
  }
  private changed(): void {
    const snapshot = this.snapshot();
    for (const listener of this.events.listeners('changed')) {
      try { listener(snapshot); } catch { /* A disconnected client cannot hold up a tool decision. */ }
    }
  }
  decide(id: string, allowed: boolean): boolean {
    const item = this.pending.get(id);
    if (!item) return false;
    item.settle(allowed);
    return true;
  }
  cancelSession(sessionId: string): void {
    for (const item of [...this.pending.values()]) if (item.view.sessionId === sessionId) item.settle(false);
  }
  private ask(view: Omit<PendingApproval, 'id' | 'createdAt'>, signal?: AbortSignal): Promise<boolean> {
    if (signal?.aborted) return Promise.resolve(false);
    return new Promise(resolve => {
      const id = randomUUID();
      const abort = () => settle(false);
      const settle = (allowed: boolean) => {
        if (!this.pending.delete(id)) return;
        signal?.removeEventListener('abort', abort);
        this.changed();
        resolve(allowed);
      };
      this.pending.set(id, { view: { ...structuredClone(view), id, createdAt: new Date().toISOString() }, settle });
      signal?.addEventListener('abort', abort, { once: true });
      this.changed();
    });
  }
  /**
   * Why the active pack denies a call, or null. Asks nobody and runs no review:
   * for a command that was authorized once and runs again unattended (a job's
   * check), so a rule the user adds later still stops it.
   */
  async denial(call: ToolInvocation): Promise<string | null> {
    let settings: PermissionSettings;
    try { settings = await this.load(); }
    catch (err) { return (err as Error).message; }
    const rule = checkRules(settings.packs.find(p => p.id === settings.activePackId)!, call);
    return rule.allowed ? null : rule.reason ?? 'The active permission pack denies it.';
  }
  async authorize(call: ToolInvocation, session: {
    id: string; title: string; userMessages: () => string[];
    notice?: (message: string) => void;
    waiting?: (waiting: boolean) => void;
    /** Ask the user whatever the rules allow, for this reason. A deny rule still wins. */
    ask?: string;
  }, signal?: AbortSignal): Promise<ToolPermissionVerdict> {
    signal?.throwIfAborted();
    let settings: PermissionSettings;
    try { settings = await this.load(); }
    catch (err) { return { allowed: false, reason: (err as Error).message }; }
    const revision = this.revision;
    const pack = settings.packs.find(p => p.id === settings.activePackId)!;
    const rule = checkRules(pack, call);
    if (!rule.allowed) {
      session.notice?.(`Denied ${call.name}: ${rule.reason}`);
      return rule;
    }
    let scores: RiskScores | undefined;
    let reason: string;
    // An ask rule goes to the user in either mode; the decision model has no say.
    if (rule.ask) reason = rule.reason ?? 'The active permission pack asks before this call.';
    else if (session.ask) reason = session.ask;
    else if (settings.mode === 'rules' || rule.skipReview) return { allowed: true };
    else try {
      // The review judges the call as it will run: the shortened copy is for the
      // person reading the question, not for the model grading the risk.
      const graded: ToolInvocation = { name: call.name, ...(call.description ? { description: call.description } : {}), arguments: call.arguments };
      if (JSON.stringify(graded).length > 24000) throw new Error('Tool arguments exceed the decision review limit.');
      const config = { ...settings.decision, apiKey: decisionApiKey(settings.decision) };
      scores = await this.review(config, graded, [], signal);
      if (scores.needsMoreContext > settings.thresholds.needsMoreContext) {
        const messages = session.userMessages();
        const recent: string[] = [];
        let remaining = 18000;
        for (const message of messages.slice(-12).reverse()) {
          if (message.length > remaining) break;
          recent.unshift(message);
          remaining -= message.length;
        }
        if (recent.length) scores = await this.review(config, graded, recent, signal);
      }
      const exceeded = exceededRisks(scores, settings.thresholds);
      if (scores.needsMoreContext > settings.thresholds.needsMoreContext) reason = 'The decision model needs more context after review.';
      else if (exceeded.length) reason = `Risk thresholds exceeded: ${exceeded.join(', ')}.`;
      else {
        if (revision !== this.revision) return { allowed: false, reason: 'Permission settings changed during review. Try the call again.' };
        return { allowed: true };
      }
    } catch {
      signal?.throwIfAborted();
      reason = 'Decision review could not complete. Review this call before allowing it.';
    }
    signal?.throwIfAborted();
    if (revision !== this.revision) return { allowed: false, reason: 'Permission settings changed during review. Try the call again.' };
    session.waiting?.(true);
    session.notice?.(`${call.name} needs approval: ${reason}`);
    try {
      const allowed = await this.ask({ sessionId: session.id, sessionTitle: session.title, tool: call, reason,
        ...(scores ? { scores } : {}), thresholds: settings.thresholds }, signal);
      signal?.throwIfAborted();
      if (revision !== this.revision) return { allowed: false, reason: 'Permission settings changed while this call was waiting.' };
      session.notice?.(`${allowed ? 'Allowed once' : 'Denied'}: ${call.name}.`);
      return { allowed, ...(!allowed ? { reason: 'The user denied this tool call or cancelled its approval.' } : {}) };
    } finally { session.waiting?.(false); }
  }
}

export const nativePermissions = new NativePermissions();
