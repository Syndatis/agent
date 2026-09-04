import type { HitlCachedResponse, HumanInputHandler } from '@syndatis-agent/core/agents/StateBasedAgentFactory';

export interface PendingHumanInput {
  executionId: string;
  prompt: string;
  options: Array<{
    name: string;
    label: string;
    description?: string;
    requiredParams?: Array<{ name: string; type: string; label: string; required?: boolean }>;
  }>;
  timeout?: number;
  defaultOption?: string;
  cachedResponses?: HitlCachedResponse[];
  resolve: (result: { option: string; params?: Record<string, unknown> }) => void;
  reject: (error: Error) => void;
  timer?: NodeJS.Timeout;
}

/**
 * HumanInputHandler implementation for server-side workflow execution.
 * Pauses workflow execution and waits for human input via HTTP endpoint.
 */
export class WorkflowHumanInputHandler implements HumanInputHandler {
  private pendingInput: Map<string, PendingHumanInput> = new Map();
  private workflowManager: any; // Reference to WorkflowManager for sending SSE events

  constructor(workflowManager: any) {
    this.workflowManager = workflowManager;
  }

  /**
   * Request input from human. This method blocks until the human responds
   * via the POST /api/workflows/input endpoint or until timeout.
   */
  async requestInput(
    prompt: string,
    options: Array<{
      name: string;
      label: string;
      description?: string;
      requiredParams?: Array<{ name: string; type: string; label: string; required?: boolean }>;
    }>,
    timeout?: number,
    defaultOption?: string,
    cachedResponses?: HitlCachedResponse[],
  ): Promise<{ option: string; params?: Record<string, unknown> }> {
    return new Promise((resolve, reject) => {
      const executionId = this.workflowManager.getCurrentExecutionId();

      // Set up timeout if specified
      let timer: NodeJS.Timeout | undefined;
      if (timeout) {
        timer = setTimeout(() => {
          this.pendingInput.delete(executionId);
          if (defaultOption) {
            resolve({ option: defaultOption });
          } else {
            reject(new Error('Human input timeout'));
          }
        }, timeout * 1000); // Convert seconds to milliseconds
      }

      // Store pending request
      const pending: PendingHumanInput = {
        executionId,
        prompt,
        options,
        timeout,
        defaultOption,
        cachedResponses,
        resolve,
        reject,
        timer,
      };
      this.pendingInput.set(executionId, pending);

      // Emit SSE event requesting human input. `cachedResponses` is a
      // hint for the UI: each entry carries the option name, the params
      // the user submitted last time, and a short preview line. The
      // client can render them as a "recent responses" picker that
      // pre-fills the form; submitting still goes through the regular
      // `/input` endpoint with the chosen option + params.
      this.workflowManager.emitToClient(executionId, {
        type: 'human_input_required',
        data: {
          prompt,
          options,
          executionId,
          cachedResponses: cachedResponses ?? [],
        },
      } as any);
    });
  }

   /**
    * Resolve a pending human input request (called by WorkflowManager when HTTP response arrives).
    */
  resolveInput(executionId: string, result: { option: string; params?: Record<string, unknown> }): boolean {
    const pending = this.pendingInput.get(executionId);
    if (pending) {
      // Clear timeout if set
      if (pending.timer) {
        clearTimeout(pending.timer);
      }
      this.pendingInput.delete(executionId);
      pending.resolve(result);
      return true;
    }
    return false;
  }

  /**
   * Reject a pending human input request (e.g., on error or cancellation).
   */
  rejectInput(executionId: string, error: Error): boolean {
    const pending = this.pendingInput.get(executionId);
    if (pending) {
      if (pending.timer) {
        clearTimeout(pending.timer);
      }
      this.pendingInput.delete(executionId);
      pending.reject(error);
      return true;
    }
    return false;
  }

  /**
   * Check if there is a pending input request for the given executionId.
   */
  hasPendingInput(executionId: string): boolean {
    return this.pendingInput.has(executionId);
  }

  /**
   * Get the pending input request for the given executionId.
   */
  getPendingInput(executionId: string): PendingHumanInput | undefined {
    return this.pendingInput.get(executionId);
  }

  /**
    * Cancel all pending inputs for a workflow execution (e.g., when workflow completes or is aborted).
    */
   cancelAllForExecution(executionId: string): void {
     const pending = this.pendingInput.get(executionId);
     if (pending) {
       if (pending.timer) {
         clearTimeout(pending.timer);
       }
       pending.reject(new Error('Workflow execution ended'));
       this.pendingInput.delete(executionId);
     }
   }

   /**
    * Send a notification to the human via SSE.
    */
   async notify(channel: string, message: string): Promise<void> {
     const executionId = this.workflowManager.getCurrentExecutionId();
     this.workflowManager.emitToClient(executionId, {
       type: 'notification',
       data: { channel, message },
     } as any);
   }
 }
