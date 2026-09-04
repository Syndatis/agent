import { LLMAgent } from '../../src/classes/LLMAgent';
import { Response } from '../../src/classes/LLMExecutor';
import { XMLAlternateToolProvider } from '../../src/classes/XMLAlternateToolProvider';
import { ConsoleInstrumentation } from '../../src/lib/ConsoleInstrumentation';
import { getWikiPageTool, getWikiSummaryTool, scrapeTool, searchWikiTool } from '../../src/tools/scrape';
import {
  getTestTimeout,
  requireTestExecutor,
  shouldRunIntegrationTests,
} from '../helpers/testConnectionHelper';

describe.runIf(shouldRunIntegrationTests())('XMLToolProvider LLMAgent', () => {
  let llmAgent: LLMAgent;

  beforeAll(async () => {
    const executor = await requireTestExecutor();

    executor.addTool(scrapeTool);
    executor.addTool(getWikiSummaryTool);
    executor.addTool(getWikiPageTool);
    executor.addTool(searchWikiTool);
    executor.setAlternateToolProvider(new XMLAlternateToolProvider());
    executor.setSystemPrompt('You are a helpful assistant.');

    class XMLToolProviderLLMAgent extends LLMAgent {
      async execute(input: Record<string, unknown>): Promise<Response> {
        this.getExecutor().setAutoPerformTool(false);
        return await this.getExecutor().execute(input.prompt as string);
      }
    }
    llmAgent = new XMLToolProviderLLMAgent(executor, 'XMLToolProviderLLMAgent');
    llmAgent.setInstrumentation(new ConsoleInstrumentation());
  });

  beforeEach(() => {
    llmAgent.reset();
  });

  it(
    'produces valid XML tool calls for each scrape tool',
    async () => {
      const prompts = [
        'Please scrape the contents of https://example.com',
        'Get a summary of the Wikipedia page with pageid 12345, focusing on Physics',
        'Get the raw text of the Wikipedia page with pageid 67890',
        "Search Wikipedia for 'artificial intelligence' and return the top results",
      ];
      const tools = ['scrape', 'getWikiSummary', 'getWikiPage', 'searchWiki'];
      for (let i = 0; i < prompts.length; ++i) {
        const result = await llmAgent.execute({ prompt: prompts[i] });
        expect(result.tool_calls).toBeDefined();
        expect(result.tool_calls?.length).toBeGreaterThan(0);
        expect(result.tool_calls![0]!.name).toBe(tools[i]);
      }
    },
    getTestTimeout(),
  );
});
