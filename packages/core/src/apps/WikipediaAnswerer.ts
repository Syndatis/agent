import * as readline from 'readline';

import { LLMAgent } from '../classes/LLMAgent.js';
import { NormalMessage, Response, Message } from '../classes/LLMExecutor.js';
import { ConsoleInstrumentation } from '../lib/ConsoleInstrumentation.js';
import { CompoundInstrumentation } from '../lib/instrumentation.js';
import { initializeOpenTelemetry, LangfuseInstrumentation } from '../lib/LangfuseInstrumentation.js';
import { ConnectionService } from '../services/ConnectionService.js';
import { getWikiSummaryTool, searchWikiTool } from '../tools/scrape.js';

async function main() {
  initializeOpenTelemetry();

  const rl = readline.createInterface({
    input: process.stdin,
    output: process.stdout
  });

  // Use the connection the user has configured (DEFAULT_CONNECTION_ID)
  // rather than pinning a provider and model here.
  const executor = await ConnectionService.createDefaultExecutor();
  executor.addTool(searchWikiTool);
  executor.addTool(getWikiSummaryTool);
  executor.setInstrumentation(new LangfuseInstrumentation());
  executor.setSystemPrompt(executor.getSystemPrompt() + `
  You will use the tools provided to you to perform your tasks. Your knowledge cutoff date is 2023. The current date is {new Date()}. 
  
  Do not assume that the state of the world is the same as your knowledge cutoff date. Events might have happened since then that you are not aware of.
  You are a Wikipedia search agent. Your job is to answer questions by searching Wikipedia and summarizing the results. Do not answer questions directly.
  Do not use your world knowledge to answer questions. If the search term contains any temporal references, such as "today", "now", "current", "recent", "yesterday", "tomorrow", etc., 
  you should use the Wikipedia search tool to find the most recent information. Only provide answers based on the information you find in Wikipedia, not based on your own knowledge.`);
  
  executor.setAutoPerformTool(true);
  const llmAgent = new (class extends LLMAgent {
    constructor() {
      super(executor, "WikiAgent");
    }
    execute(_input: Record<string, unknown>): Promise<Response> {
        throw new Error("Method not implemented.");
    }
    perform(_messages: NormalMessage[]): Promise<NormalMessage> {
        throw new Error("Method not implemented.");
    }
  })();
  llmAgent.setInstrumentation(new CompoundInstrumentation([
    new ConsoleInstrumentation(), new LangfuseInstrumentation()
  ]));

  rl.question('Please enter your question: ', async (question) => {
    const startingPrompt = `I need you to answer the following question: ${question}
      Among your available tools are a Wikipedia search tool and a Wikipedia page summary retrieval tool. Use these tools to find the answer. Do not stop
      using the tools until you have enough data to provide an answer. Do not repeat searches, ask for more summaries instead. When you know the answer,
      respond with it wrapped in the <answer></answer> tag, eg. <answer>Jane Doe</answer>.`;
    const test = (response: string) => response.includes('<answer>');
    llmAgent.reset();
    const result = await llmAgent.performUntilTrue((messages: Message[]) => {
      if (messages.filter(m => m.role === 'assistant').length === 0) {
        return startingPrompt;
      }
      const lastGuess: string | undefined = (messages.filter(m => m.role === 'assistant').pop() as NormalMessage)?.content?.match(/<answer>(\s+)<\/answer>/)?.[1]
      if (lastGuess?.includes('<answer>')) {
        return 'Thank you!';
      }
      return `Please use the tool data you just received to perform further tool calls or to provide the answer in <answer></answer> tags.`;
    }, test, 25);
    if (result) {
        console.log('The answer provided by the LLM is:', result);
    } else {
        console.log('The LLM was unable to provide an answer. Please try to rephrase the question.');
    }
    rl.close();
  });
}

main().catch(console.error);
