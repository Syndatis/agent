import { LangfuseClient } from '@langfuse/client';
import { readFileSync } from 'fs';
import path from 'path';

// Configuration
const sessionId = 'exec_1773830837708_epek5dp';

// Load Langfuse config
const configPath = path.join(process.env.HOME || '/root', '.synagent', 'langfuse.json');
const configContent = readFileSync(configPath, 'utf-8');
const config = JSON.parse(configContent);

// Initialize Langfuse client
const langfuse = new LangfuseClient({
  publicKey: config.local.publicKey,
  secretKey: config.local.secretKey,
  baseUrl: config.local.baseUrl || 'https://cloud.langfuse.com',
});

async function queryTraces() {
  try {
    console.log(`Querying traces with sessionId: ${sessionId}\n`);

    // Fetch traces with the given sessionId
    const tracesResponse = await langfuse.api.trace.list({
      sessionId,
      limit: 100, // Adjust as needed
    });

    const traces = tracesResponse.data;

    if (traces.length === 0) {
      console.log('No traces found with that sessionId.');
      return;
    }

    console.log(`Found ${traces.length} trace(s)\n`);

    // For each trace, fetch detailed information
    for (const trace of traces) {
      console.log('='.repeat(80));
      console.log(`TRACE ID: ${trace.id}`);
      console.log(`Name: ${trace.name || 'N/A'}`);
      console.log(`Session ID: ${trace.sessionId || 'N/A'}`);
      console.log(`Timestamp: ${new Date(trace.timestamp).toISOString()}`);
      console.log(`User: ${trace.userId || 'N/A'}`);
      console.log(`Metadata: ${JSON.stringify(trace.metadata, null, 2)}`);
      console.log(`Input: ${JSON.stringify(trace.input, null, 2)}`);
      console.log(`Output: ${JSON.stringify(trace.output, null, 2)}`);
      console.log('-'.repeat(80));

      // Fetch observations for this trace
      const observationsResponse = await langfuse.api.observations.getMany({
        traceId: trace.id,
        limit: 100,
      });

      const observations = observationsResponse.data;
      console.log(`\nOBSERVATIONS (${observations.length}):\n`);

      for (const obs of observations) {
        console.log(`  [${obs.type.toUpperCase()}] ${obs.name}`);
        console.log(`    ID: ${obs.id}`);
        console.log(`    Start: ${new Date(obs.startTime).toISOString()}`);
        console.log(`    End: ${obs.endTime ? new Date(obs.endTime).toISOString() : 'N/A'}`);
        console.log(`    Input: ${JSON.stringify(obs.input, null, 2)}`);
        console.log(`    Output: ${JSON.stringify(obs.output, null, 2)}`);
        console.log(`    Metadata: ${JSON.stringify(obs.metadata, null, 2)}`);
        console.log(`    Model: ${obs.modelParameters ? `model=${obs.modelParameters.model}` : 'N/A'}`);
        console.log(`    Usage: ${obs.usage ? `input=${obs.usage.input}, output=${obs.usage.output}, total=${obs.usage.total}` : 'N/A'}`);
        console.log(`    Cost: ${obs.cost ? `input=${obs.cost.input}, output=${obs.cost.output}` : 'N/A'}`);
        if (obs.error) {
          console.log(`    ERROR: ${obs.error}`);
        }
        console.log('');
      }

      // Fetch generations (they're a type of observation, but let's show them separately if needed)
      const generations = observations.filter(obs => obs.type === 'generation');
      if (generations.length > 0) {
        console.log(`GENERATIONS (${generations.length}):\n`);
        for (const gen of generations) {
          console.log(`  Generation ID: ${gen.id}`);
          console.log(`  Name: ${gen.name}`);
          console.log(`  Model: ${gen.modelParameters?.model || 'N/A'}`);
          console.log(`  Prompt: ${JSON.stringify(gen.input, null, 2).substring(0, 500)}${JSON.stringify(gen.input, null, 2).length > 500 ? '...' : ''}`);
          console.log(`  Completion: ${JSON.stringify(gen.output, null, 2).substring(0, 500)}${JSON.stringify(gen.output, null, 2).length > 500 ? '...' : ''}`);
          console.log(`  Usage: ${JSON.stringify(gen.usage, null, 2)}`);
          console.log('');
        }
      }

      // Fetch tool calls (they're also observations)
      const toolCalls = observations.filter(obs => obs.type === 'tool');
      if (toolCalls.length > 0) {
        console.log(`TOOL CALLS (${toolCalls.length}):\n`);
        for (const tool of toolCalls) {
          console.log(`  Tool: ${tool.name}`);
          console.log(`  Input: ${JSON.stringify(tool.input, null, 2)}`);
          console.log(`  Output: ${JSON.stringify(tool.output, null, 2)}`);
          console.log(`  Error: ${tool.error || 'none'}`);
          console.log('');
        }
      }

      console.log('='.repeat(80));
      console.log('\n\n');
    }

  } catch (error) {
    console.error('Error querying Langfuse:', error);
  } finally {
    await langfuse.shutdown();
  }
}

queryTraces();
