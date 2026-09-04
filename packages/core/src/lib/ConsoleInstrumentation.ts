import { Instrumentation, InstrumentationEvent, InstrumentationEventType } from "./instrumentation.js";

// ANSI color codes
const colors = {
  reset: '\x1b[0m',
  bright: '\x1b[1m',
  dim: '\x1b[2m',
  red: '\x1b[31m',
  green: '\x1b[32m',
  yellow: '\x1b[33m',
  blue: '\x1b[34m',
  magenta: '\x1b[35m',
  cyan: '\x1b[36m',
  gray: '\x1b[90m'
};

// Color mapping for different event types
const eventTypeColors = {
  [InstrumentationEventType.PromptExecutionStarted]: colors.cyan,
  [InstrumentationEventType.PromptExecutionFinished]: colors.green,
  [InstrumentationEventType.PromptExecutionError]: colors.red,
  [InstrumentationEventType.ToolCallRequested]: colors.blue,
  [InstrumentationEventType.ToolCallFinished]: colors.green,
  [InstrumentationEventType.ToolUseAllowed]: colors.green,
  [InstrumentationEventType.ToolUseFiltered]: colors.yellow,
  [InstrumentationEventType.AgentResponse]: colors.magenta,
  [InstrumentationEventType.AgentStart]: colors.cyan,
  [InstrumentationEventType.AgentProgress]: colors.blue,
  [InstrumentationEventType.AgentReset]: colors.yellow,
  [InstrumentationEventType.FileAdded]: colors.green,
  [InstrumentationEventType.FileRemoved]: colors.red,
  [InstrumentationEventType.FilesReplaced]: colors.yellow,
  // Token monitoring events
  [InstrumentationEventType.TokenUsageUpdated]: colors.magenta,
  [InstrumentationEventType.MaxContextSizeUpdated]: colors.cyan,
  [InstrumentationEventType.ContextLimitCheck]: colors.blue,
  [InstrumentationEventType.ContextCondensed]: colors.green,
  [InstrumentationEventType.ContextCondensingRequired]: colors.yellow,
  [InstrumentationEventType.TokenTrackingEnabled]: colors.green,
  // Tool response truncation
  [InstrumentationEventType.ToolResponseTruncated]: colors.yellow
};

export class ConsoleInstrumentation implements Instrumentation {
  emit(event: InstrumentationEvent): void {
    const timestamp = new Date().toISOString();
    const emitter = event.emitter ?? 'Unknown';
    const color = eventTypeColors[event.type] || colors.gray;
    
    // Format: [TIMESTAMP] [EMITTER] TYPE: DATA
    const message = `${colors.gray}[${timestamp}]${colors.reset} ${colors.bright}${color}[${emitter}]${colors.reset} ${colors.bright}${event.type}:${colors.reset} ${JSON.stringify(event.data)}`;
    
    console.log(message);
  }
}