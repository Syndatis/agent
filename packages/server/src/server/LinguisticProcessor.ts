import { LLMExecutor } from '@syndatis-agent/core/classes/LLMExecutor';
import { ConsoleInstrumentation, InstrumentationEventType , CompoundInstrumentation } from '@syndatis-agent/core/lib';

export class LinguisticProcessor {
    private llmExecutor: LLMExecutor;

    private instrumentation: CompoundInstrumentation;
    
    constructor(llmExecutor: LLMExecutor) {
        this.llmExecutor = llmExecutor;
        // Initialize instrumentation
        const consoleInstr = new ConsoleInstrumentation();
        this.instrumentation = new CompoundInstrumentation([consoleInstr]);
    }

    async identifyLanguage(text: string): Promise<string> {
        try {
            const prompt = `Identify the language of the following text. Return only the two-letter ISO 639-1 code (e.g., "en", "es", "pl"). Text: "${text}"`;
            this.instrumentation.emit({
                emitter: 'LinguisticProcessor',
                type: InstrumentationEventType.AgentStart,
                data: {
                    operation: 'language_identification',
                    inputText: text,
                    text: text
                }
            });
            
            const response = await this.llmExecutor.execute(prompt);
            
            this.instrumentation.emit({
                emitter: 'LinguisticProcessor',
                type: InstrumentationEventType.AgentResponse,
                data: {
                    operation: 'language_identification',
                    inputText: text,
                    identifiedLanguage: response.content,
                    text: text,
                    result: response.content
                }
            });
            // Assuming the response.content is the language code directly
            // Add more robust parsing if the LLM response is more verbose
            if (response && typeof response.content === 'string') {
                return response.content.trim().toLowerCase();
            }
            throw new Error('Failed to parse language identification response');
        } catch (error) {
            console.error('Error identifying language:', error);
            // Fallback or re-throw, depending on desired error handling
            // For now, let's assume English if identification fails, or re-throw
            // throw new Error(`Language identification failed: ${error.message}`);
            return 'en'; // Fallback to English
        }
    }

    async translate(text: string, targetLanguage: string): Promise<string> {
        try {
            const prompt = `Translate the following text to ${targetLanguage}. Return only the translated text. Text: "${text}"`;
            this.instrumentation.emit({
                emitter: 'LinguisticProcessor',
                type: InstrumentationEventType.PromptExecutionStarted,
                data: {
                    operation: 'translation',
                    sourceText: text,
                    targetLanguage: targetLanguage,
                    text: text
                }
            });
            
            const response = await this.llmExecutor.execute(prompt);
            
            this.instrumentation.emit({
                emitter: 'LinguisticProcessor',
                type: InstrumentationEventType.PromptExecutionFinished,
                data: {
                    operation: 'translation',
                    sourceText: text,
                    targetLanguage: targetLanguage,
                    translatedText: response.content,
                    sourceLanguage: targetLanguage,
                    text: text
                }
            });
            // Assuming the response.content is the translated text directly
            if (response && typeof response.content === 'string') {
                return response.content.trim();
            }
            throw new Error('Failed to parse translation response');
        } catch (error) {
             console.error(`Error translating text to ${targetLanguage}:`, error);
             // Fallback or re-throw
             // throw new Error(`Translation to ${targetLanguage} failed: ${error.message}`);
             return text; // Fallback to original text
         }
     }

    }
