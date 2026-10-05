import type { LLMExecutor, Tool } from '@syndatis-agent/core/classes/LLMExecutor';
import {
  EDIT_FUNCTIONS,
  TOOL_DESCRIPTORS,
  VIEW_FUNCTIONS,
  VIEW_TOOL_DESCRIPTORS,
  WorkflowService,
  buildReachabilityNote,
  buildWorkflowEditorSystemPrompt,
  emptyWorkflow,
  findDanglingStates,
  formatAbilityCatalogue,
  formatHarnessCatalogue,
  type EditResult,
} from '@syndatis-agent/core/services';
import type { StateGraphConfig } from '@syndatis-agent/core/types';
import { getHarnessCatalogue } from '@syndatis-agent/harness';

import type { SSEStreamInstrumentation } from '../instrumentation/SSEStreamInstrumentation.js';

import type { SessionAttachment, SessionEvent, SessionMessage } from './types.js';

export interface WorkflowEditorSnapshot {
  id: string;
  status: 'idle' | 'running' | 'error';
  createdAt: string;
  updatedAt: string;
  draft: StateGraphConfig;
  /** When the draft is loaded from a registry workflow this is its id. */
  baseWorkflowId?: string;
  connectionId: string;
  messages: SessionMessage[];
  validation: { isValid: boolean; issues: string[] };
}

/**
 * Server-side session for the LLM-driven workflow editor.
 *
 * Owns:
 *   - a draft StateGraphConfig (the document the LLM is editing)
 *   - an LLMExecutor primed with structured edit tools
 *   - an SSE stream that emits chat events plus graph_updated events
 *
 * Edit tools mutate `this.draft` directly and emit graph_updated so the
 * desktop can refresh the visualisation in real time.
 */
export class WorkflowEditorSession {
  public readonly id: string;
  public readonly createdAt: Date;
  public readonly sseInstrumentation: SSEStreamInstrumentation;

  private readonly executor: LLMExecutor;
  private readonly connectionId: string;
  private readonly baseWorkflowId?: string;
  private readonly messages: SessionMessage[] = [];
  private draft: StateGraphConfig;
  private status: 'idle' | 'running' | 'error' = 'idle';
  private updatedAt: Date;

  constructor(
    id: string,
    executor: LLMExecutor,
    sseInstrumentation: SSEStreamInstrumentation,
    options: { connectionId: string; draft: StateGraphConfig; baseWorkflowId?: string },
  ) {
    this.id = id;
    this.createdAt = new Date();
    this.updatedAt = new Date();
    this.executor = executor;
    this.connectionId = options.connectionId;
    this.draft = options.draft;
    this.baseWorkflowId = options.baseWorkflowId;
    this.sseInstrumentation = sseInstrumentation;
    this.registerEditTools();
    this.executor.setAutoPerformTool(true);
  }

  private registerEditTools(): void {
    for (const descriptor of TOOL_DESCRIPTORS) {
      const fn = EDIT_FUNCTIONS[descriptor.name];
      if (!fn) continue;
      const tool: Tool = {
        name: descriptor.name,
        description: descriptor.description,
        parameters: descriptor.parameters,
        executor: async (args: Record<string, unknown>) => {
          const result = fn(this.draft, args);
          this.applyEditResult(descriptor.name, result);
          if (!result.success) {
            return JSON.stringify({ ok: false, error: result.error, validation: result.validation });
          }
          return JSON.stringify({
            ok: true,
            message: result.message,
            validation: result.validation,
          });
        },
      };
      this.executor.addTool(tool);
    }
    // Read-only view tools — no draft mutation, no graph_updated emit.
    // Lets the LLM refresh its understanding of the graph between edits
    // without rebuilding it from memory.
    for (const descriptor of VIEW_TOOL_DESCRIPTORS) {
      const fn = VIEW_FUNCTIONS[descriptor.name];
      if (!fn) continue;
      this.executor.addTool({
        name: descriptor.name,
        description: descriptor.description,
        parameters: descriptor.parameters,
        executor: async (args: Record<string, unknown>) => fn(this.draft, args ?? {}),
      });
    }
  }

  private applyEditResult(toolName: string, result: EditResult): void {
    if (result.success) {
      this.draft = result.config;
      this.emit({
        type: 'graph_updated',
        data: {
          tool: toolName,
          message: result.message,
          draft: this.draft,
          validation: result.validation,
        },
      });
    } else {
      this.emit({
        type: 'editor_error',
        data: {
          tool: toolName,
          error: result.error,
          validation: result.validation,
        },
      });
    }
    this.touch();
  }

  /**
   * Apply an edit directly (e.g. when the desktop property editor saves
   * a state without going through the LLM). The result is broadcast on
   * SSE so other connected clients stay in sync.
   */
  applyDirectEdit(toolName: string, args: Record<string, unknown>): EditResult {
    const fn = EDIT_FUNCTIONS[toolName];
    if (!fn) {
      throw new Error(`Unknown edit tool '${toolName}'`);
    }
    const result = fn(this.draft, args);
    this.applyEditResult(toolName, result);
    return result;
  }

  getDraft(): StateGraphConfig {
    return this.draft;
  }

  setDraft(draft: StateGraphConfig): void {
    this.draft = draft;
    this.emit({
      type: 'graph_updated',
      data: {
        tool: 'replace_draft',
        draft: this.draft,
        validation: WorkflowService.validate(this.draft),
      },
    });
    this.touch();
  }

  getSnapshot(): WorkflowEditorSnapshot {
    return {
      id: this.id,
      status: this.status,
      createdAt: this.createdAt.toISOString(),
      updatedAt: this.updatedAt.toISOString(),
      draft: this.draft,
      baseWorkflowId: this.baseWorkflowId,
      connectionId: this.connectionId,
      messages: [...this.messages],
      validation: WorkflowService.validate(this.draft),
    };
  }

  async sendMessage(content: string, _attachments?: SessionAttachment[]): Promise<void> {
    if (!content?.trim()) throw new Error('Message content must be a non-empty string.');
    if (this.status === 'running') throw new Error('Editor is already processing a message.');

    const userMsg: SessionMessage = {
      role: 'user',
      content,
      timestamp: new Date().toISOString(),
    };
    this.messages.push(userMsg);
    this.emit({ type: 'message_user', data: userMsg });
    this.status = 'running';
    this.touch();

    // Re-render the system prompt with the current draft so the LLM
    // always sees the latest state before responding.
    this.executor.setSystemPrompt(this.buildSystemPrompt());

    try {
      let prompt = content;
      let lastDangling: string[] = [];
      // Auto-validation loop: after each turn we check for unreachable
      // states. If any exist, we feed the LLM a correction prompt and
      // let it edit again. Capped at 3 rounds — the LLM either fixes the
      // graph or surfaces a final note, but we never spin forever.
      const MAX_AUTO_VALIDATION_ROUNDS = 3;
      for (let round = 0; round < MAX_AUTO_VALIDATION_ROUNDS; round++) {
        const response = await this.executor.executeStreaming(prompt, (chunk) => {
          if (chunk.reasoning_delta) {
            this.emit({ type: 'reasoning_token', data: { delta: chunk.reasoning_delta } });
          }
          if (chunk.delta) {
            this.emit({ type: 'token', data: { delta: chunk.delta } });
          }
        });
        const assistantMsg: SessionMessage = {
          role: 'assistant',
          content: response.content ?? '',
          timestamp: new Date().toISOString(),
        };
        this.messages.push(assistantMsg);
        this.emit({
          type: 'message_assistant',
          data: {
            content: assistantMsg.content,
            thinking: response.thinking,
            tool_calls: response.tool_calls,
          },
        });

        const dangling = findDanglingStates(this.draft);
        if (dangling.length === 0) {
          break;
        }
        const noProgress =
          lastDangling.length === dangling.length &&
          lastDangling.every((n, i) => n === dangling[i]);
        lastDangling = dangling;
        const isFinalRound = round === MAX_AUTO_VALIDATION_ROUNDS - 1;
        if (isFinalRound || noProgress) {
          // Surface as a progress note and stop looping. Don't pester the
          // LLM further — either it's stuck or it intentionally left the
          // states unwired (e.g. work in progress mid-edit).
          this.emit({
            type: 'progress',
            data: {
              message: `Auto-validation: ${dangling.length} state(s) still unreachable from initialState (${dangling.join(', ')}). Stopping after ${round + 1} round(s); ask the model to address them in your next message if the workflow is meant to be complete.`,
            },
          });
          break;
        }
        // Refresh the system prompt with the current draft so the LLM
        // sees the latest validation state before its next turn.
        this.executor.setSystemPrompt(this.buildSystemPrompt());
        const correction =
          `Auto-validation: after your last response the workflow has the following states unreachable from '${this.draft.initialState}': ${dangling.join(', ')}. ` +
          `Either wire them up with appropriate transitions (use add_transition / update_state / view_graph_outline as needed) or remove them with delete_state if they were left over. ` +
          `If they are intentionally orphaned mid-edit, just say so explicitly and I will stop pinging you about it.`;
        this.emit({
          type: 'progress',
          data: {
            message: `Auto-validation: ${dangling.length} dangling state(s) detected (${dangling.join(', ')}). Asking the model to fix.`,
          },
        });
        prompt = correction;
      }
      this.status = 'idle';
      this.touch();
      this.emit({ type: 'done', data: { status: this.status } });
    } catch (err) {
      this.status = 'error';
      this.touch();
      const message = err instanceof Error ? err.message : String(err);
      this.emit({ type: 'error', data: { error: message } });
      throw err;
    }
  }

  /**
   * Persist the draft via WorkflowService. If `id` is provided the
   * existing workflow is overwritten; otherwise a new id is minted from
   * the workflow name. Returns the id used and the absolute path on disk
   * (the registry lives under ~/.synagent/workflows/, which is NOT the
   * same as the bundled packages/cli/workflows/ source files — those are
   * only read once for the initial seed migration).
   *
   * NOTE: Does NOT emit an SSE confirmation. The HTTP response carries
   * the id + path; the desktop client renders its own success message.
   * Emitting both produced a duplicated 'Saved as ...' bubble in the chat.
   */
  async save(id?: string): Promise<{ id: string; path: string }> {
    const validation = WorkflowService.validate(this.draft);
    if (!validation.isValid) {
      throw new Error(`Cannot save invalid workflow: ${validation.issues.join('; ')}`);
    }
    const finalId = await WorkflowService.saveWorkflow(id ?? this.baseWorkflowId ?? '', this.draft);
    const filePath = WorkflowService.getWorkflowFilePath(finalId);
    return { id: finalId, path: filePath };
  }

  /**
   * Stash the current draft under a deterministic registry id so the
   * workflow runner can spin it up. Returns the temp id; deletion is
   * the caller's responsibility (see `cleanupTestRunArtifact`).
   */
  async stashTestDraft(): Promise<string> {
    const tempId = `__editor_test_${this.id}`;
    await WorkflowService.saveWorkflow(tempId, this.draft);
    return tempId;
  }

  static async cleanupTestRunArtifact(editorSessionId: string): Promise<void> {
    try {
      await WorkflowService.deleteWorkflow(`__editor_test_${editorSessionId}`);
    } catch {
      // best-effort
    }
  }

  shutdown(): void {
    this.sseInstrumentation.closeAll();
  }

  private buildSystemPrompt(): string {
    return buildWorkflowEditorSystemPrompt({
      draft: this.draft,
      validation: WorkflowService.validate(this.draft),
      harnessCatalogue: formatHarnessCatalogue(getHarnessCatalogue()),
      abilityCatalogue: formatAbilityCatalogue(),
      reachabilityNote: buildReachabilityNote(this.draft, findDanglingStates(this.draft)),
    });
  }

  private emit(event: SessionEvent): void {
    const stamped: SessionEvent = {
      ...event,
      timestamp: event.timestamp ?? new Date().toISOString(),
    };
    this.sseInstrumentation.emitToClient(this.id, stamped as unknown as never);
  }

  private touch(): void {
    this.updatedAt = new Date();
  }

  static initialDraft(name?: string): StateGraphConfig {
    return emptyWorkflow(name ?? 'Untitled Workflow');
  }
}
