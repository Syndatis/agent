import { randomUUID } from 'node:crypto';

import type { CodingSessionParams } from '@syndatis-agent/session-view';

import type { BufferedEvent } from '../instrumentation/event-log.js';
import { SSEStreamInstrumentation } from '../instrumentation/SSEStreamInstrumentation.js';
import type { ChatHistoryStore } from '../services/ChatHistoryStore.js';
import { improvementStages, IMPROVEMENT_RULES, type SelfImprovementRequest } from '../services/self-improvement.js';
import { storedTimeMs } from '../services/sqlite-time.js';

import { CodingSession } from './CodingSession.js';
import { EventJournal, SESSION_MEMORY_BYTES, SESSION_MEMORY_EVENTS } from './event-journal.js';
import { Session, SessionConflictError } from './Session.js';
import type { CreateChatSessionParams, SessionAttachment, SessionMessage, SessionSnapshot, SessionStatus } from './types.js';

export interface ImprovementHost {
  createChatSession(params: CreateChatSessionParams): Promise<string>;
  createCodingSession(params: CodingSessionParams): Promise<string>;
  getOrResumeSession(id: string): Promise<Session | null>;
  /** Replace this finished run with the chat it becomes, and return that chat. */
  continueAsChat(session: SelfImprovementSession): Promise<Session>;
}

export interface ImprovementProgress {
  next: number;
  childId?: string;
  reports: Array<{ stage: string; sessionId: string; report: string; error?: string }>;
}

interface ImprovementSeed {
  progress: ImprovementProgress;
  messages: SessionMessage[];
  status?: SessionStatus;
  createdAt?: string;
  events: BufferedEvent[];
}

export class SelfImprovementSession extends Session {
  private readonly journal: EventJournal;
  private progress: ImprovementProgress;
  private messages: SessionMessage[];
  private active?: Promise<void>;
  private child?: Session;
  private stopped = false;
  private initialized = false;
  private writes: Promise<void> = Promise.resolve();
  private error?: string;
  private continuing?: Promise<Session>;

  constructor(
    id: string,
    readonly request: SelfImprovementRequest,
    readonly directory: string,
    private readonly host: ImprovementHost,
    private readonly history: ChatHistoryStore,
    seed?: ImprovementSeed,
  ) {
    super(id, 'chat', new SSEStreamInstrumentation(SESSION_MEMORY_EVENTS, SESSION_MEMORY_BYTES));
    this.progress = seed?.progress ?? { next: 0, reports: [] };
    this.messages = seed?.messages ?? [];
    this.initialized = !!seed;
    this._status = seed?.status === 'running' || seed?.status === 'waiting-input' ? 'interrupted' : seed?.status ?? 'idle';
    const created = storedTimeMs(seed?.createdAt);
    if (created) this.createdAt.setTime(created);
    this.journal = new EventJournal(history, id, this.sseInstrumentation);
    this.sseInstrumentation.attachJournal(this.journal);
    if (seed?.events.length) this.sseInstrumentation.importLog(seed.events, { persisted: true });
  }

  getSnapshot(): SessionSnapshot {
    return {
      id: this.id, type: 'chat', status: this.status, title: 'Self-improvement · ' + this.request.mode,
      createdAt: this.createdAt.toISOString(), updatedAt: this.lastActivityAt.toISOString(),
      error: this.error,
      metadata: {
        projectId: this.request.projectId, taskId: this.request.taskId, projectDirectory: this.directory,
        connectionId: this.request.connectionId, selfImprovement: true, hasEventLog: true,
        stage: improvementStages(this.request)[this.progress.next]?.id ?? 'finished',
      },
    };
  }

  /** Every stage has run: what is said to it now goes to the chat it becomes. */
  isFinished(): boolean { return this.progress.next >= improvementStages(this.request).length; }
  getReports(): ImprovementProgress['reports'] { return this.progress.reports.map((report) => ({ ...report })); }

  recentMessages(limit: number): SessionMessage[] { return this.messages.slice(-limit); }
  lastAssistantText(): string | undefined { return this.messages.findLast((message) => message.role === 'assistant')?.content; }
  isQuiescent(): boolean { return !this.active; }

  flush(): Promise<void> {
    const next = this.writes.then(async () => {
      await this.journal.flush();
      await this.history.write({
        sessionId: this.id, title: this.getSnapshot().title, messages: this.messages.map((message) => ({ ...message })),
        projectId: this.request.projectId, taskId: this.request.taskId, activityStatus: this.status,
        externalState: { progress: this.progress },
        ...(!this.initialized ? { agentConfig: { selfImprovement: this.request, projectDirectory: this.directory } } : {}),
      });
      this.initialized = true;
    });
    this.writes = next.catch(() => {});
    return next;
  }

  private message(role: 'user' | 'assistant', content: string): void {
    const message: SessionMessage = { role, content, timestamp: new Date().toISOString() };
    this.messages.push(message);
    this.emit({ type: role === 'user' ? 'message_user' : 'message_assistant', data: message });
  }

  sendMessage(content: string, attachments?: SessionAttachment[]): Promise<void> {
    if (this.active) return Promise.reject(new SessionConflictError('Self-improvement is still running or stopping.'));
    // A finished run used to take the message, find no stage left and end at
    // once with nothing said. Now it becomes a chat that answers.
    if (this.isFinished()) {
      this.continuing ??= this.host.continueAsChat(this);
      return this.continuing.then((chat) => chat.sendMessage(content, attachments));
    }
    this.stopped = false;
    this.error = undefined;
    this.touch('running');
    this.message('user', content);
    this.emit({ type: 'session_status', data: { status: this.status } });
    const run = this.run(content).finally(() => { this.active = undefined; });
    this.active = run;
    return run;
  }

  private async run(note: string): Promise<void> {
    try {
      await this.flush();
      const stages = improvementStages(this.request);
      while (this.progress.next < stages.length && !this.stopped) {
        const stage = stages[this.progress.next];
        if (!this.progress.childId) {
          const common = {
            title: 'Self-improvement · ' + stage.id, projectDirectory: this.directory,
            projectId: this.request.projectId, taskId: this.request.taskId, parentSessionId: this.id,
          };
          this.progress.childId = stage.executor === 'native'
            ? await this.host.createChatSession({
              ...common, connectionId: stage.connectionId ?? this.request.connectionId, selfImprovementWorker: true,
              nativePlugins: ['file-system', 'shell-exec', 'code-structure', 'knowledge-base', 'hardware-queue', 'project-notes'],
              systemPrompt: IMPROVEMENT_RULES,
            })
            : await this.host.createCodingSession({
              ...common, provider: stage.executor, ...(stage.connectionId ? { connectionId: stage.connectionId } : {}),
              ...stage.settings, access: 'workspace-write',
            });
          await this.flush();
        }
        const child = await this.host.getOrResumeSession(this.progress.childId);
        if (!child) throw new Error('Cannot load stage session ' + this.progress.childId);
        this.child = child;
        if (this.stopped) break;
        const runId = child.id + '_' + randomUUID();
        if (child instanceof CodingSession) child.endIdleRunsAfter(20 * 60_000);
        child.sseInstrumentation.setOnEventCallback((event) => {
          const data = (event.data ?? {}) as Record<string, unknown>;
          if (event.type as string === 'human_input_required') {
            const options = data.options as Array<{ name: string }> | undefined;
            const allow = options?.find((option) => option.name.startsWith('allow:'));
            if (allow) child.provideInput(allow.name);
            else { this.touch('waiting-input'); this.emit({ type: 'human_input_required', data }); }
          } else if (event.type as string === 'human_input_received') {
            if (!this.stopped) this.touch('running');
            this.emit({ type: 'human_input_received', data });
          } else if (['message_assistant', 'tool_call', 'tool_result', 'notice'].includes(event.type as string)) {
            this.emit({
              type: event.type as string === 'message_assistant' ? 'subagent_message' : 'subagent_' + event.type,
              data: { ...data, runId, personaId: stage.executor },
            });
          }
        });
        this.emit({ type: 'subagent_started', data: { runId, personaId: stage.executor, personaName: stage.id, instruction: stage.instruction } });
        const context = this.progress.reports.map((report) =>
          'Stage ' + report.stage + ' (' + report.sessionId + ')' + (report.error ? ' FAILED: ' + report.error : '') + '\n' + report.report,
        ).join('\n\n');
        let failure: string | undefined;
        try {
          await child.sendMessage([
            IMPROVEMENT_RULES, 'Repository: ' + this.directory,
            'Mode: ' + this.request.mode, 'Goals: ' + (this.request.goals || 'General improvement from recent session evidence.'),
            'Current stage: ' + stage.instruction,
            'Previous stage reports:\n' + context,
            'Run/resume note: ' + note,
            'If this stage was interrupted, inspect its existing changes and continue; do not redo completed edits.',
          ].join('\n\n'));
        } catch (err) { failure = err instanceof Error ? err.message : String(err); }
        finally { child.sseInstrumentation.setOnEventCallback(() => {}); this.child = undefined; }
        if (this.stopped) {
          this.emit({ type: 'subagent_finished', data: { runId, personaId: stage.executor, ok: false, interrupted: true } });
          break;
        }
        const snapshot = child.getHead();
        if (snapshot.status === 'error' || snapshot.status === 'interrupted') failure ??= snapshot.error ?? 'Stage did not complete.';
        const report = child.lastAssistantText() || '(No assistant report was returned.)';
        this.progress.reports.push({ stage: stage.id, sessionId: child.id, report, ...(failure ? { error: failure } : {}) });
        this.emit({ type: 'subagent_finished', data: { runId, personaId: stage.executor, ok: !failure, report, error: failure } });
        this.message('assistant', stage.id + (failure ? ' — failed: ' + failure : '') + '\n\n' + report);
        this.progress.next++;
        delete this.progress.childId;
        await this.flush();
      }
      const failed = this.progress.reports.some((report) => report.error);
      this.touch(this.stopped ? 'interrupted' : failed ? 'error' : 'completed');
      if (failed) this.error = 'One or more stages failed; see the per-stage reports.';
    } catch (err) {
      this.error = err instanceof Error ? err.message : String(err);
      this.touch(this.stopped ? 'interrupted' : 'error');
      this.emit({ type: 'error', data: { message: this.error } });
    } finally {
      this.emit({ type: 'done', data: { status: this.status } });
      await this.flush();
    }
  }

  provideInput(option: string, params?: Record<string, unknown>): boolean { return this.child?.provideInput(option, params) ?? false; }
  provideChoices(options: string[]): boolean { return this.child?.provideChoices(options) ?? false; }
  interrupt(reason?: string): void {
    this.stopped = true;
    this.child?.interrupt(reason);
    this.touch('interrupted');
  }
  async shutdown(): Promise<void> {
    if (this.active) this.interrupt('Server shutdown');
    await this.active;
    await this.flush();
    this.sseInstrumentation.closeAll();
  }
}
