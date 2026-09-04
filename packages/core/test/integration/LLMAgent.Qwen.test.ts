import { LLMAgent } from '../../src/classes/LLMAgent';
import { Response, ToolCallMessage } from '../../src/classes/LLMExecutor';
import { ConsoleInstrumentation } from '../../src/lib/ConsoleInstrumentation';
import { getWikiSummaryTool, searchWikiTool } from '../../src/tools/scrape';
import {
  getTestTimeout,
  requireTestExecutor,
  shouldRunIntegrationTests,
} from '../helpers/testConnectionHelper';

/**
 * Exercises the agent's tool-use loop against whatever model is
 * configured via TEST_CONNECTION_ID. Historically this was Qwen on
 * LMStudio — the test is now provider-agnostic and the file name is
 * kept only to keep git history legible.
 */
describe.runIf(shouldRunIntegrationTests())('LLMAgent tool-use loop', () => {
  it(
    'uses Wikipedia tools to answer a knowledge-cutoff question',
    async () => {
      const executor = await requireTestExecutor();

      executor.addTool(searchWikiTool);
      executor.addTool(getWikiSummaryTool);
      executor.setSystemPrompt(
        (executor.getSystemPrompt() ?? '') +
          ' You will use the tools provided to you to perform your tasks. **IMPORTANT**: Your knowledge cutoff date is 2023. If the user asks about anything after your cutoff date, you MUST use the provided tools to seek information. Do not answer purely based on your knowledge without consulting tools first.',
      );
      executor.setAutoPerformTool(true);

      class ToolLoopAgent extends LLMAgent {
        async execute(input: Record<string, unknown>): Promise<Response> {
          const result = await this.performUntilTrue(
            messages => {
              const toolMessages = messages.filter(
                m => m.role === 'assistant' && (m as ToolCallMessage).tool_calls,
              );
              const assistantMessages = messages.filter(m => m.role === 'assistant');
              if (assistantMessages.length === 0) return input.startingPrompt as string;
              return toolMessages.length === 0
                ? 'Keep using information-retrieval tools until you can provide an answer'
                : 'You have information-retrieval tools at your disposal. Please use them.';
            },
            (response: string) =>
              response.toLocaleLowerCase().includes('<answer>mikey madison</answer>'),
            25,
          );
          return { content: result ?? '' };
        }
      }

      const agent = new ToolLoopAgent(executor, 'ToolLoopAgent');
      agent.setInstrumentation(new ConsoleInstrumentation());

      const startingPrompt = `I need you to answer the following question: what actress won the Academy Award for Best Actress in a Leading Role in 2025? (we specifically mean the 2025 awards awarded for 2024 films). Among your available tools are a Wikipedia search tool and a Wikipedia page summary retrieval tool. Use these tools to find the answer. Do not stop using the tools until you have enough data to provide an answer. Do not repeat searches, ask for more summaries instead. When you know the answer, respond with it wrapped in the <answer></answer> tag, eg. <answer>Jane Doe</answer>.`;
      const result = await agent.execute({ startingPrompt });

      expect(typeof result.content === 'string').toBeTruthy();
      expect(result.content?.toLocaleLowerCase() ?? '').toContain('<answer>mikey madison</answer>');
    },
    // The loop runs up to 25 agentic rounds, each a model call plus a
    // Wikipedia fetch, so the default 60s ceiling trips before the agent
    // can converge. Floor it while still honouring a larger TEST_TIMEOUT.
    Math.max(getTestTimeout(), 300_000),
  );
});
