# Session Cancellation for LLM Executors

This document describes how a running LLM executor call is interrupted, for every executor class in the core package.

## Overview

An interrupt stops a running LLM operation, streaming or not, together with any tool call the turn is running. Use it for long operations, or when the user wants to change the request midway.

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

Each tool call runs under an abort signal of its own, which `interrupt()` aborts. A tool reads it with `getToolAbortSignal()` (`lib/tool-abort.ts`): `shell_exec` kills the command's process group, and an MCP tool call is cancelled.

### Executor-Specific Implementations

Every LLM executor class supports interruption:

#### OpenAILLMExecutor
- Supports abort for both `execute()` and `executeStreaming()` methods
- Abort signal is passed to OpenAI API calls via the `signal` parameter
- Handles `AbortError` exceptions
- Also serves the `ollama`, `lmstudio`, `openai-compatible`, `openrouter` and `chutes` providers, which speak the OpenAI-compatible API

#### OpenAIResponsesLLMExecutor
- The OpenAI executor for connections whose `wireApi` is `responses`; interrupts work the same way

#### MistralLLMExecutor
- Supports abort for both `execute()` and `executeStreaming()` methods
- Abort signal is passed to Mistral client API calls
- Includes interruption checks during streaming operations

#### AnthropicLLMExecutor
- Supports abort for both `execute()` and `executeStreaming()` methods
- Abort signal is passed to Anthropic client API calls
- Includes interruption checks during streaming operations

#### GeminiLLMExecutor
- Supports abort for both `execute()` and `executeStreaming()` methods
- Abort signal is passed to Google GenAI client API calls
- Includes interruption checks during streaming operations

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

1. The `interrupt()` method sets the interrupt flag and reason
2. Any ongoing API calls and running tool calls receive an abort signal
3. The executor throws an `Error` with the interrupt reason
4. `clearInterrupt()` makes the executor usable again

The error thrown during abort has the following characteristics:
- Type: `Error`
- Message: The interrupt reason provided to `interrupt()`
- Name: Varies by implementation (often 'AbortError' from the underlying API)

## Instrumentation Integration

`interrupt()` emits a `PromptExecutionError` event carrying the interrupt reason.

## Best Practices

1. **Handle abort errors**: Check whether an error comes from an interruption and handle it
2. **Clear interrupt state**: Call `clearInterrupt()` before reusing an executor after an abort
3. **Give reasons**: Pass a descriptive reason to `interrupt()`; it becomes the error message
4. **Check interruption status**: `isExecutionInterrupted()` says whether an executor is in an interrupted state

## Testing

`packages/core/test/unit/abort-functionality.test.ts` covers the interrupt plumbing:

- `interrupt()` and `clearInterrupt()` toggle the flag and reason
- An interrupt set before `execute()` makes it throw the interrupt reason
- The thrown `Error` carries the interrupt reason as its message

`shell-exec.interrupt.test.ts` covers an interrupt reaching a running `shell_exec` command.

## Limitations

1. **API Support**: The abort functionality depends on the underlying LLM provider's support for abort signals
2. **Network Latency**: There may be a delay between calling `interrupt()` and the actual cancellation of network requests
3. **Partial Results**: For streaming operations, some content may be received before the abort takes effect

## Related

The streaming stall watchdog in `BaseLLMExecutor` aborts and retries a stream that goes quiet. It is separate from a user interrupt.
