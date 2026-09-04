import { readFileSync } from 'fs';
import path from 'path';
import { fileURLToPath } from 'url';

const __filename = fileURLToPath(import.meta.url);
const __dirname = path.dirname(__filename);

async function main() {
  // Import from built core package
  const { initializeOpenTelemetry } = await import('@syndatis-agent/core/lib/LangfuseInstrumentation.js');
  const { LangfuseInstrumentation } = await import('@syndatis-agent/core/lib/LangfuseInstrumentation.js');
  const { InstrumentationEventType } = await import('@syndatis-agent/core/lib/instrumentation.js');

  console.log('Initializing OpenTelemetry...');
  const success = initializeOpenTelemetry();
  if (!success) {
    console.error('Failed to initialize OpenTelemetry');
    process.exit(1);
  }
  console.log('OpenTelemetry initialized');

  const instrumentation = new LangfuseInstrumentation();
  instrumentation.setSessionId('test-session-' + Date.now());

  console.log('Emitting AgentStart...');
  instrumentation.emit({
    type: InstrumentationEventType.AgentStart,
    data: { test: 'input' },
    emitter: 'TestAgent',
    timestamp: new Date().toISOString()
  });

  // Simulate some work
  await new Promise(resolve => setTimeout(resolve, 100));

  console.log('Emitting AgentResponse...');
  instrumentation.emit({
    type: InstrumentationEventType.AgentResponse,
    data: { output: { result: 'success' } },
    emitter: 'TestAgent',
    timestamp: new Date().toISOString()
  });

  console.log('Done. Check Langfuse for trace named "agent-TestAgent" with session ID.');
}

main().catch(err => {
  console.error('Error:', err);
  process.exit(1);
});
