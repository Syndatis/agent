# Session Cancellation for LLM Executors

This document describes the session cancellation functionality implemented for all LLM executor classes in the core package.

## Overview

The session cancellation feature allows users to interrupt and cancel ongoing LLM operations, including both streaming and non-streaming executions. This is particularly useful for long-running operations or when users want to change their request midway through execution.

## Implementation Details

### BaseLLMExecutor Changes

The `BaseLLMExecutor` class has been enhanced with the following properties and methods:

#### Properties
- `abortController: AbortController | null` - Manages the abort signal for cancellation
- `isInterrupted: boolean` - Tracks whether execution has been interrupted
- `interruptReason: string | null` - Stores the reason for interruption

#### Methods
- `interrupt(reason?: string): void` - Triggers interruption of the current execution
- `clearInterrupt(): void` - Clears the interrupt state
- `isExecutionInterrupted(): boolean` - Checks if execution is interrupted
- `getInterruptReason(): string | null` - Gets the interrupt reason
- `checkForInterruption(): void` - Throws an error if execution is interrupted
- `checkInterruptionAtStart(): void` - Checks for interruption at the start of operations
- `getAbortSignal(): AbortSignal` - Gets the current abort signal
- `resetAbortController(): void` - Resets the abort controller after successful completion

### Executor-Specific Implementations

All LLM executor subclasses now support session cancellation:

#### OpenAILLMExecutor
- Supports abort for both `execute()` and `executeStreaming()` methods
- Abort signal is passed to OpenAI API calls via the `signal` parameter
- Properly handles `AbortError` exceptions

#### OllamaLLMExecutor
- Supports abort for both `execute()` and `executeStreaming()` methods
- Abort signal is passed to fetch() calls for Ollama API requests
- Includes interruption checks during streaming loops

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

const executor = new OpenAILLMExecutor();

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
executor.addTool({
  name: 'long_running_tool',
  description: 'A tool that takes a long time',
  parameters: []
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
2. Any ongoing API calls receive an abort signal
3. The executor throws an `Error` with the interrupt reason
4. The abort controller is reset for future operations

The error thrown during abort has the following characteristics:
- Type: `Error`
- Message: The interrupt reason provided to `interrupt()`
- Name: Varies by implementation (often 'AbortError' from the underlying API)

## Instrumentation Integration

The abort functionality integrates with the instrumentation system:

- `PromptExecutionStarted` events are emitted when operations begin
- `PromptExecutionFinished` events are emitted with abort errors when operations are cancelled
- `ToolUseFiltered` events are emitted when tool execution is interrupted

## Best Practices

1. **Always handle abort errors**: Check if errors are due to interruption and handle them appropriately
2. **Clear interrupt state**: Use `clearInterrupt()` when you want to reuse an executor after an abort
3. **Provide meaningful reasons**: Include descriptive reasons when calling `interrupt()` for better debugging
4. **Check interruption status**: Use `isExecutionInterrupted()` to check if an executor is in an interrupted state

## Testing

Comprehensive tests for the abort functionality are available in `packages/core/src/__tests__/abort-functionality.test.ts`. These tests verify:

- Basic interrupt and clear functionality
- Abort during non-streaming execution
- Abort during streaming execution
- Abort during tool execution
- Error handling and instrumentation integration

## Limitations

1. **API Support**: The abort functionality depends on the underlying LLM provider's support for abort signals
2. **Network Latency**: There may be a delay between calling `interrupt()` and the actual cancellation of network requests
3. **Partial Results**: For streaming operations, some content may be received before the abort takes effect

## Future Enhancements

Potential improvements to consider:

1. **Timeout Support**: Adding automatic abort after a specified timeout
2. **Graceful Degradation**: Implementing partial result preservation for better user experience
3. **Batch Operations**: Supporting abort for multiple concurrent operations
4. **Retry Logic**: Adding intelligent retry mechanisms for interrupted operations