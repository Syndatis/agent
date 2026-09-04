/**
 * Debug script to capture and log OpenCode events
 */

import { createOpencode } from '@opencode-ai/sdk';

async function main() {
  console.log('Starting OpenCode debug session...\n');
  
  const { client, server } = await createOpencode({ 
    hostname: '127.0.0.1', 
    port: 0, 
    timeout: 8000 
  });
  
  console.log(`Server running at: ${server.url}\n`);
  
  // Create a session
  const sessionResult = await client.session.create({
    body: { title: 'Debug session' }
  });
  
  const sessionId = (sessionResult.data as any).id;
  console.log(`Session created: ${sessionId}\n`);
  
  // Subscribe to events FIRST before sending prompt
  console.log('Subscribing to events...\n');
  const eventResult = await client.event.subscribe();
  
  // Start event listener in background
  const eventPromise = (async () => {
    console.log('=== EVENT STREAM STARTED ===\n');
    const startTime = Date.now();
    let eventCount = 0;
    
    try {
      for await (const event of eventResult.stream) {
        eventCount++;
        const elapsed = Date.now() - startTime;
        console.log(`[${elapsed}ms] Event #${eventCount}:`);
        console.log(JSON.stringify(event, null, 2).substring(0, 1000));
        console.log('---\n');
        
        // Stop after 30 seconds or 100 events
        if (elapsed > 30000 || eventCount > 100) {
          console.log('Stopping event capture...\n');
          break;
        }
      }
    } catch (e: any) {
      console.log(`Event stream error: ${e.message}\n`);
    }
    console.log('=== EVENT STREAM ENDED ===\n');
  })();
  
  // Give event subscription a moment to establish
  await new Promise(resolve => setTimeout(resolve, 500));
  
  // Send a prompt
  console.log('Sending prompt: "Say hello in one sentence"\n');
  const promptResult = await client.session.prompt({
    path: { id: sessionId },
    body: {
      parts: [{ type: 'text', text: 'Say hello in one sentence' }]
    }
  });
  
  console.log('=== PROMPT RESULT ===');
  console.log(JSON.stringify(promptResult, null, 2).substring(0, 2000));
  console.log('\n');
  
  // Wait for events to finish
  await eventPromise;
  
  // Close server
  server.close();
  console.log('Done.\n');
  process.exit(0);
}

main().catch(e => {
  console.error('Error:', e);
  process.exit(1);
});
