# Session Cancellation for LLM Executors

This document describes how to interrupt a running LLM executor call, for every executor class in the core package.

## Overview

An interrupt stops a running LLM operation, streaming or not, and any tool call the turn is running. Use it for long operations, or when the user wants to change the request midway.

## Implementation Details

### BaseLLMExecutor

`BaseLLMExecutor` holds the interrupt state and the methods that act on it.

#### Properties (protected)
- `abortController: AbortController | null` - Holds the abort signal for the current request
- `isInterrupted: boolean` - Whether execution has been interrupted
- `interruptReason: string | null` - The reason given for the interruption

#### Public methods
- `interrupt(reason?: string): void` - Interrupts the current execution: aborts the request in flight and every tool call still running. Until `clearInterrupt()`, new requests get an already-aborted signal
- `clearInterrupt(): void` - Clears the interrupt state
- `isExecutionInterrupted(): boolean` - Whether execution is interrupted
- `getInterruptReason(): string | null` - The interrupt reason
- `checkForInterruption(): void` - Throws an error if execution is interrupted

#### Protected methods (for executor subclasses)
- `getAbortSignal(): AbortSignal` - The signal to pass to the current request
- `resetAbortController(): void` - Drops the abort controller after a request completes

### Tool calls

Each tool call runs under its own abort signal, which `interrupt()` aborts. A tool reads it with `getToolAbortSignal()` (`lib/tool-abort.ts`): `shell_exec` kills the command's process group, and an MCP tool call is cancelled.

### Executor-Specific Implementations

Every LLM executor class supports interruption:

#### OpenAILLMExecutor
- Supports abort in both `execute()` and `executeStreaming()`
- Passes the abort signal to OpenAI API calls in the `signal` parameter
- Handles `AbortError` exceptions
- Also serves `openai-compatible` connections (LM Studio, Ollama, OpenRouter, Chutes and any other server that speaks the OpenAI API)

#### OpenAIResponsesLLMExecutor
- The OpenAI executor for connections whose `wireApi` is `responses`; interrupts work the same way

#### MistralLLMExecutor
- Supports abort in both `execute()` and `executeStreaming()`
- Passes the abort signal to Mistral client API calls
- Checks for interruption while streaming

#### AnthropicLLMExecutor
- Supports abort in both `execute()` and `executeStreaming()`
- Passes the abort signal to Anthropic client API calls
- Checks for interruption while streaming

#### GeminiLLMExecutor
- Supports abort in both `execute()` and `executeStreaming()`
- Passes the abort signal to Google GenAI client API calls
- Checks for interruption while streaming

## Usage Examples

### Basic Usage

```typescript
import OpenAILLMExecutor from './classes/OpenAILLMExecutor.js';

const executor = new OpenAILLMExecutor(baseUrl, apiKey);

// Start a long-running operation
const executionPromise = executor.execute('Generate a detailed report...');

// Interrupt the operation if needed
setTimeout(() => {
  executor.interrupt('User requested cancellation');
}, 5000);

try {
  const response = await executionPromise;
  console.log('Response:', response.content);
} catch (error) {
  if (error.message === 'User requested cancellation') {
    console.log('Execution was cancelled by user');
  } else {
    console.error('Error:', error);
  }
}
```

### Streaming Usage

```typescript
// Start a streaming operation
const chunks: string[] = [];
const executionPromise = executor.executeStreaming(
  'Generate a long story...',
  (chunk) => {
    chunks.push(chunk.delta);
    console.log('Received chunk:', chunk.delta);
  }
);

// Interrupt if needed
setTimeout(() => {
  executor.interrupt('User cancelled the story generation');
}, 3000);

try {
  const response = await executionPromise;
  console.log('Complete response:', response.content);
} catch (error) {
  if (error.message === 'User cancelled the story generation') {
    console.log('Streaming was cancelled');
    console.log('Partial content:', chunks.join(''));
  }
}
```

### Tool Execution Interruption

```typescript
import { getToolAbortSignal } from './lib/tool-abort.js';

executor.addTool({
  name: 'long_running_tool',
  description: 'A tool that takes a long time',
  parameters: [],
  executor: async () => {
    const signal = getToolAbortSignal();
    // ... long work that checks signal?.aborted or passes signal on ...
    return 'done';
  }
});

executor.setAutoPerformTool(true);

const executionPromise = executor.execute('Use the long_running_tool');

// Interrupt during tool execution
setTimeout(() => {
  executor.interrupt('Cancelled during tool execution');
}, 2000);

try {
  await executionPromise;
} catch (error) {
  console.log('Tool execution was interrupted');
}
```

## Error Handling

When an execution is aborted:

1. `interrupt()` sets the interrupt flag and reason
2. API calls in flight and running tool calls receive an abort signal
3. The executor throws an `Error` with the interrupt reason
4. `clearInterrupt()` makes the executor usable again

The error thrown on an abort has:
- Type: `Error`
- Message: The reason passed to `interrupt()`
- Name: Varies by implementation (often 'AbortError' from the underlying API)

## Instrumentation Integration

`interrupt()` emits a `PromptExecutionError` event carrying the interrupt reason.

## Best Practices

1. **Handle abort errors**: Check whether an error comes from an interrupt and handle it
2. **Clear interrupt state**: Call `clearInterrupt()` before reusing an executor after an abort
3. **Give reasons**: Pass a descriptive reason to `interrupt()`; it becomes the error message
4. **Check interruption status**: `isExecutionInterrupted()` says whether an executor is interrupted

## Testing

`packages/core/test/unit/abort-functionality.test.ts` covers the interrupt plumbing:

- `interrupt()` and `clearInterrupt()` toggle the flag and reason
- An interrupt set before `execute()` makes it throw the interrupt reason
- The thrown `Error` carries the interrupt reason as its message

`shell-exec.interrupt.test.ts` covers an interrupt reaching a running `shell_exec` command.

## Limitations

1. **API Support**: Abort works only as far as the LLM provider supports abort signals
2. **Network Latency**: Network requests may stop some time after `interrupt()` is called
3. **Partial Results**: A stream may deliver some content before the abort takes effect

## Related

The streaming stall watchdog in `BaseLLMExecutor` aborts and retries a stream that goes quiet. It is separate from a user interrupt.
