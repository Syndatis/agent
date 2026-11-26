export enum InstrumentationEventType {
  PromptExecutionStarted = 'prompt_execution_started',
  PromptExecutionFinished = 'prompt_execution_finished',
  ToolCallRequested = 'tool_call_requested',
  ToolCallFinished = 'tool_call_finished',
  AgentStart = 'agent_start',
  AgentProgress = 'agent_progress',
  AgentResponse = 'agent_response',
  // Per-turn assistant message: the textual content a state's model
  // produced on a single LLM turn (before it calls a transition tool),
  // tagged with the acting agent/role in `emitter` + `data.source`. Lets
  // iterative-workflow chat views render each model's message with
  // attribution, rather than staying silent until the final answer.
  AgentMessage = 'agent_message',
  AgentReset = 'agent_reset',
  PromptExecutionError = 'prompt_execution_error',
  ToolUseAllowed = 'tool_use_allowed',
  ToolUseFiltered = 'tool_use_filtered',
  FileAdded = 'file_added',
  FileRemoved = 'file_removed',
  FilesReplaced = 'files_replaced',
  
  // Real-time token monitoring events
  TokenUsageUpdated = 'token_usage_updated',
  MaxContextSizeUpdated = 'max_context_size_updated',
  ContextLimitCheck = 'context_limit_check',
  ContextCondensed = 'context_condensed',
  ContextCondensingRequired = 'context_condensing_required',
  TokenTrackingEnabled = 'token_tracking_enabled',

  // Tool response truncation event
  ToolResponseTruncated = 'tool_response_truncated',

  // Liveness heartbeat for an in-flight streamed completion (emitted at
  // most every ~30s while chunks arrive), so a transcript can tell a model
  // generating a long response from a hung request.
  StreamingProgress = 'streaming_progress',

  // The executor stepped in on the agent's behalf: a loop guard refused or
  // flagged a repeated call, or the automatic tool-round limit stopped it.
  // `data: { kind, message }`, the message written for the user. These
  // change what the agent sees, so the user should see them too.
  ExecutorNotice = 'executor_notice'
}

export interface InstrumentationEvent<T = unknown> {
  type: InstrumentationEventType;
  data: T;
  emitter?: string;
}

export interface Instrumentation {
  emit(event: InstrumentationEvent): void;
}

export class CompoundInstrumentation implements Instrumentation {
  private instrumentations: Instrumentation[];

  constructor(instrumentations: Instrumentation[]) {
    this.instrumentations = instrumentations;
  }

  /** Every sink gets the event, whichever of them fails on it. */
  emit(event: InstrumentationEvent): void {
    for (const instrumentation of this.instrumentations) {
      try {
        instrumentation.emit(event);
      } catch (error) {
        console.warn('[instrumentation] a sink failed on an event:', error instanceof Error ? error.message : error);
      }
    }
  }
}