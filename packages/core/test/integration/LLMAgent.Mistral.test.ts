import { LLMAgent } from '../../src/classes/LLMAgent';
import { NormalMessage, Response } from '../../src/classes/LLMExecutor';
import MistralLLMExecutor from '../../src/classes/MistralLLMExecutor';
import { ConsoleInstrumentation } from '../../src/lib/ConsoleInstrumentation';
import { getTestTimeout, hasMistralKey } from '../helpers/testConnectionHelper';

// Provider-specific: this test intentionally exercises MistralLLMExecutor
// rather than TEST_CONNECTION_ID, so it gates on the Mistral API key.
describe.runIf(hasMistralKey())('MistralLLMAgent', () => {
  let llmAgent: LLMAgent;

  beforeAll(() => {
    const executor = new MistralLLMExecutor();
    executor.setParams({
        model: "mistral-large-latest",
    });

    class MistralLLMAgent extends LLMAgent {
      async execute(input: Record<string, any>): Promise<Response> {
        const result = await this.performUntilTrue(messages => {
          if (messages.filter(m => m.role === 'assistant').length === 0) {
            return input.startingPrompt;
          }
          const lastGuess = parseInt((messages.filter(m => m.role === 'assistant').pop() as NormalMessage)?.content?.match(/<guess>(\d+)<\/guess>/)?.[1] ?? 'not provided in the correct format');
          if (lastGuess === input.number) {
            return 'You got it right!';
          }
          return `Your last guess was ${lastGuess}. It is ${lastGuess < input.number ? 'too low' : 'too high'}. Please guess again.`;
        }, input.test, 25);
        return { content: result ?? '' };
      }
      constructor(executor: MistralLLMExecutor, name: string) {
        super(executor, name);
      }
    }

    llmAgent = new MistralLLMAgent(executor, "MistralLLMAgent");
    llmAgent.setInstrumentation(new ConsoleInstrumentation());
    llmAgent.limits({
      perSecond: 1,
      perMinute: 100,
      perHour: 1000,
      gracePeriod: 500,
      repeatOnRateLimit: 5
    });
  });

  beforeEach(() => {
    llmAgent.reset();
  });

  it('returns a response containing "potato"', async () => {
    const prompt = 'Say potato';
    const test = (response: string) => response.toLocaleLowerCase().includes('potato');
    const result = await llmAgent.performUntilTrue(prompt, test);
    expect(result?.toLocaleLowerCase()).toContain('potato');
  }, getTestTimeout());

  it('guesses the number', async () => {
    llmAgent.reset();
    const startingPrompt = `I will think of a number between 1 and 100. You will guess it. I will tell you if your guess is too high or too low. 
          You will guess until you get it right. You can think out loud, but please provide your current best guess in a <guess></guess> pseudotag (only 
          use the <guess> tag ONCE in your response!), for example <guess>50</guess>. You will get feedback whether your previous guess was too high or too low. 
          Before you guess, look in the history of your answers and see if you haven't already guessed the same number. Under no circumstance repeat a guess you have already made.`;
    const number = Math.floor(Math.random() * 100) + 1;
    const test = (response: string) => response.toLocaleLowerCase().includes('<guess>' + number + '</guess>');
    const result = await llmAgent.execute({ startingPrompt, test, number });
    expect(typeof (result.content) === 'string').toBeTruthy();
    expect(result.content?.toLocaleLowerCase() ?? '').toContain('<guess>' + number + '</guess>');
  }, getTestTimeout());
});
