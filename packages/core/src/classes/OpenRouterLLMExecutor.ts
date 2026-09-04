import OpenAILLMExecutor from "./OpenAILLMExecutor.js";

export class OpenRouterLLMExecutor extends OpenAILLMExecutor {
    constructor(apiKey?: string) {
        super("https://openrouter.ai/api/v1", apiKey ?? process.env.OPENROUTER_API_KEY ?? 'no-key-provided');
    }
}