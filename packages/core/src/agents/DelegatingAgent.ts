import BaseLLMExecutor from '../../src/classes/BaseLLMExecutor.js';
import { LLMAgent } from '../../src/classes/LLMAgent.js';
import type { LLMExecutor } from '../../src/classes/LLMExecutor.js';
import { Instrumentation, InstrumentationEventType } from '../../src/lib/instrumentation.js';

export default class DelegatingAgent extends LLMAgent {
  private innerExecutor: BaseLLMExecutor;
  private guidelines: string | undefined;
  private maxAttempts = 10;
  private terminated = false;
  private terminationResult: { success: boolean; content: string } | null = null;

  constructor(
    executor: LLMExecutor,
    innerExecutor: LLMExecutor,
    guidelines?: string
  ) {
    super(executor, "DelegatingAgent");
    this.innerExecutor = innerExecutor as BaseLLMExecutor;
    this.innerExecutor.setName("AgentDelegate");
    this.innerExecutor.setAutoPerformTool(true);
    this.getExecutor().setName("AgentSupervisor");
    this.guidelines = guidelines;

    // Register tools
    this.getExecutor().addTool({
      name: 'finish',
      description: 'Return the final answer from the assistant, reformatted for clarity. Strip out any mentions of review steps, decision processes, or internal evaluation. Only return the clean, final result that addresses the user\'s original request.',
      parameters: [{
        name: 'result',
        type: 'string',
        description: 'The clean, reformatted final response with all review/process language removed',
        required: true
      }],
      executor: async (params) => {
        this.terminated = true;
        this.terminationResult = {
          success: true,
          content: params.result as string
        };
        return `✅ Task completed successfully: ${params.result}`;
      }
    });

    this.getExecutor().addTool({
      name: 'fail',
      description: 'Return with a failure message describing why the assistant was unable to complete the task and what information is needed from the client',
      parameters: [{
        name: 'reason',
        type: 'string',
        description: 'Failure reason and the question for the client',
        required: true
      }],
      executor: async (params) => {
        this.terminated = true;
        this.terminationResult = {
          success: false,
          content: params.reason as string
        };
        return `❌ Task failed: ${params.reason}`;
      }
    });
  }

  async execute(input: Record<string, any>): Promise<{
    success: boolean;
    content: string;
  }> {
    // Make sure we're in a clean state, although we retain the message history
    this.terminated = false;
    this.terminationResult = null;
    
    const query = input.instruction || input.query || input.question;
    if (!query) {
      return {
        success: false,
        content: "No query provided in the input."
      };
    }

    // Set system prompt for supervisory control and final message reformatting
    let evaluatorSystemPrompt = `
You are the supervisor for a task delegation system. Your responsibilities:
1. Monitor the assistant's progress on the given task
2. Control the assistant's work flow without unnecessary user intervention
3. When the assistant has completed the task, COMPLETELY STRIP OUT all review language
4. CRITICAL: Remove ALL mentions of internal processes - no "I reviewed", "I verified", "Decision complete", etc.
5. Return ONLY the useful final content that addresses the user's request
6. Only interrupt the client when absolutely necessary

CRITICAL INSTRUCTIONS for using 'finish' tool:
- MUST remove ALL review/process language
- NO "I reviewed the response"
- NO "I verified the information"
- NO "Decision task complete"
- NO mention of evaluation or review steps
- Return ONLY the clean, useful final result

Your actions based on the assistant's progress:
✅ Task complete: Strip ALL review language and use 'finish' with clean content
❌ Stuck and need client input: Use the 'fail' tool with specific feedback needed
🔄 Continue working: Provide guidance to help the assistant complete the task

Client interruption should ONLY occur when:
- Essential information is missing
- The assistant can't proceed without clarification
- There are conflicting requirements
- Security or privacy concerns arise`;
    if (this.guidelines) {
      evaluatorSystemPrompt += `
Additional guidelines:
${this.guidelines}`;
    }
    
    this.getExecutor().setSystemPrompt(evaluatorSystemPrompt);
    this.instrumentation?.emit({
      emitter: this.name, 
      type: InstrumentationEventType.AgentStart,
      data: {
        "query": query
      }
    });

    // Start with initial task delegation
    let innerResponse = await this.innerExecutor.execute(query);
    let attempt = 0;

    while (attempt < this.maxAttempts && !this.terminated) {
      // Supervise the assistant's progress and determine next steps
      this.instrumentation?.emit({
        type: InstrumentationEventType.AgentProgress, 
        emitter: this.name, 
        data: { 
          "attempt": attempt,
          "response": innerResponse.content
        }
      })
      const evaluatorResponse = await this.getExecutor().execute(
        `Evaluate the assistant's progress on: "${query}"
        
Assistant's response:
${innerResponse.content}

Decision: Has the assistant completed the task successfully? If yes, STRIP OUT all review language and process mentions, reformat the final useful content, and use the 'finish' tool. If the assistant needs guidance to complete the task, provide that guidance. If the task cannot be completed without client input, use the 'fail' tool.`
      );

      if (this.terminated) {
        this.instrumentation?.emit({
          type: InstrumentationEventType.AgentResponse,
          emitter: this.name,
          data: {
            "result": this.terminationResult
          }
        });
        return this.terminationResult!;
      }

      // Continue task with supervisor guidance
      innerResponse = await this.innerExecutor.execute(
        `Continue working on the task with this guidance: ${evaluatorResponse.content}`
      );

      attempt++;
    }

    if (this.terminated) {
      this.instrumentation?.emit({
          type: InstrumentationEventType.AgentResponse,
          emitter: this.name,
          data: {
            "result": this.terminationResult
          }
        });
      return this.terminationResult!;
    }

    this.instrumentation?.emit({
          type: InstrumentationEventType.AgentResponse,
          emitter: this.name,
          data: {
            "result": "Maximum attempts exceeded without completion"
          }
        });
    return {
      success: false,
      content: `❌ Maximum attempts (${this.maxAttempts}) exceeded without completion`
    };
  }

  setInstrumentation(instrumentation: Instrumentation | null): void {
    super.setInstrumentation(instrumentation);
    this.innerExecutor.setInstrumentation(instrumentation);
  }
}
