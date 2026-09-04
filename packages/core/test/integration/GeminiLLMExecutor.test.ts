import "dotenv/config";
import process from "process";

import GeminiLLMExecutor from "../../src/classes/GeminiLLMExecutor";
import type { Response, StreamingChunk } from "../../src/classes/LLMExecutor";
import { hasGeminiKey } from "../helpers/testConnectionHelper";

// Provider-specific: exercises the Gemini SDK path directly. Gates on
// GEMINI_API_KEY being set in ~/.synagent/.env or the environment.
describe.runIf(hasGeminiKey())("GeminiLLMExecutor", () => {
  const prompt =
    "Use the testTool function with parameter 'hello'. Do not respond with any other text.";

  // Rate limiting helper - 3 second delay between tests
  const delay = (ms: number) => new Promise(resolve => setTimeout(resolve, ms));

  beforeEach(async () => {
    // Rate limiting delay between tests to avoid overwhelming the API
    await delay(5000); // 5 second delay
  });

  // Retry helper function for API failures
  const retryWithBackoff = async (fn: () => Promise<any>, maxRetries = 5, baseDelay = 2000) => {
    let lastError: Error;
    for (let attempt = 0; attempt < maxRetries; attempt++) {
      try {
        return await fn();
      } catch (error: any) {
        lastError = error;
        const isRateLimit = error?.message?.includes('429') || error?.message?.includes('Too Many Requests');
        const isServerError = error?.message?.includes('500') || error?.message?.includes('Internal Server Error');

        if (isRateLimit || isServerError) {
          const delayMs = baseDelay * Math.pow(2, attempt); // Exponential backoff
          console.log(`Attempt ${attempt + 1} failed, retrying in ${delayMs}ms...`);
          await delay(delayMs);
        } else {
          // Non-retryable error
          throw error;
        }
      }
    }
    throw lastError!;
  };

  it("handles tool calls in non-streaming mode", async () => {
    const executor = new GeminiLLMExecutor(process.env.GEMINI_API_KEY);
    executor.setModel("gemini-2.5-flash");
    executor.setAutoPerformTool(true);

    // Flag to track if tool was called
    let toolWasCalled = false;
    let toolCallParams: Record<string, unknown> | null = null;
    let capturedMessage: string = "";
    let callCount = 0;

    // Add a mock tool for testing
    executor.addTool({
      name: "testTool",
      description: "A test tool that processes messages",
      parameters: [
        {
          name: "message",
          type: "string",
          description: "The message to process",
          required: true,
        },
      ],
      executor: async (params: Record<string, unknown>) => {
        toolWasCalled = true;
        toolCallParams = params;
        capturedMessage = params.message as string;
        callCount++;

        // Add small delay to prevent rapid API calls during tool handling
        if (callCount > 1) {
          await delay(1000); // 1 second delay between multiple tool calls
        }

        return `Processed: ${params.message}`;
      },
    });

    const response: Response = await retryWithBackoff(() => executor.execute(prompt));

    // Debug logging
    console.log("=== NON-STREAMING TEST DEBUG ===");
    console.log("Response content:", response.content);
    console.log("Tool calls in response:", response.tool_calls);
    console.log("Tool was called:", toolWasCalled);
    console.log("Captured message:", capturedMessage);
    console.log("============================");


    // Verify the tool was actually called
    expect(toolWasCalled).toBe(true);
    expect(toolCallParams).not.toBeNull();
    expect(capturedMessage).toBe("hello");

    console.log(
      "Response content preview:",
      response.content.substring(0, 200)
    );

    console.log("Non-streaming test completed successfully");
    console.log("Response:", response.content);
    console.log("Tool was called:", toolWasCalled);
    console.log("Tool params:", toolCallParams);
  }, 200000);

  it("handles tool calls in streaming mode", async () => {
    const executor = new GeminiLLMExecutor(process.env.GEMINI_API_KEY);
    executor.setModel("gemini-2.5-flash");
    executor.setAutoPerformTool(true);

    // Flag to track if tool was called
    let toolWasCalled = false;
    let capturedMessage: string = "";
    let callCount = 0;

    // Add a mock tool for testing
    executor.addTool({
      name: "testTool",
      description: "A test tool that processes messages",
      parameters: [
        {
          name: "message",
          type: "string",
          description: "The message to process",
          required: true,
        },
      ],
      executor: async (params: Record<string, unknown>) => {
        toolWasCalled = true;
        capturedMessage = params.message as string;
        callCount++;

        // Add small delay to prevent rapid API calls during tool handling
        if (callCount > 1) {
          await delay(1000); // 1 second delay between multiple tool calls
        }

        return `Processed: ${params.message}`;
      },
    });

    const chunks: StreamingChunk[] = [];
    let response: Response;

    response = await retryWithBackoff(() => executor.executeStreaming(prompt, (chunk) => {
      chunks.push(chunk);
    }));

    // Debug logging
    console.log("=== STREAMING TEST DEBUG ===");
    console.log("Response content:", response.content);
    console.log("Tool calls in response:", response.tool_calls);
    console.log("Chunks received:", chunks.length);
    console.log("Tool was called:", toolWasCalled);
    console.log("Captured message:", capturedMessage);
    console.log("============================");

    // Verify the tool was actually called
    expect(toolWasCalled).toBe(true);
    expect(capturedMessage).toBe("hello");

    console.log(
      "Streaming response content preview:",
      response.content.substring(0, 200)
    );

    // Verify we got some chunks
    expect(chunks.length).toBeGreaterThan(0);

    console.log("Streaming test completed successfully");
    console.log("Response:", response.content);
    console.log("Chunks received:", chunks.length);
    console.log("Tool was called:", toolWasCalled);
    console.log("Captured message:", capturedMessage);
  }, 200000);

  it("processes text from multiple parts correctly in streaming", async () => {
    const executor = new GeminiLLMExecutor(process.env.GEMINI_API_KEY);

    const chunks: StreamingChunk[] = [];
    let response: Response;

    response = await retryWithBackoff(() => executor.executeStreaming(
      "Say 'Hello World' and then say 'This is a test'.",
      (chunk) => {
        chunks.push(chunk);
      }
    ));

    // Verify response structure
    expect(typeof response.content).toBe("string");
    expect(response.content.length).toBeGreaterThan(0);

    // The response should contain both parts (normalize whitespace for comparison)
    const normalizedContent = response.content.replace(/\s+/g, ' ').trim().toLowerCase();
    expect(normalizedContent).toMatch(/hello.*world.*test/);

    console.log("Multi-part text test completed successfully");
    console.log("Response:", response.content);
  }, 60000);
});
