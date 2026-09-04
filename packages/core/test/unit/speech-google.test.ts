import { GoogleSpeechToText } from '../../src/classes/providers/GoogleProvider';
import { STTConfig } from '../../src/classes/SpeechInterfaces';

describe('GoogleSpeechToText', () => {
    let googleSTT: GoogleSpeechToText;
    let mockConfig: STTConfig;

    beforeAll(() => {
        // Mock configuration for testing
        mockConfig = {
            provider: 'google-stt',
            apiKey: 'test-api-key',
            baseUrl: 'https://speech.googleapis.com/v1',
            defaultLanguage: 'en-US',
            timeout: 30000,
            retryPolicy: {
                maxRetries: 3,
                initialDelay: 1000,
                maxDelay: 10000,
                backoffMultiplier: 2,
                useJitter: true
            },
            metadata: {
                enableWordTimeOffsets: true,
                enableAutomaticPunctuation: true,
                profanityFilter: false
            }
        };
    });

    it('should be able to instantiate GoogleSpeechToText', () => {
        // This test will verify that the class can be imported and instantiated
        // Note: Actual API calls would require mocking or real credentials
        expect(() => {
            googleSTT = new GoogleSpeechToText(mockConfig);
        }).not.toThrow();
        expect(googleSTT).toBeDefined();
    });

    it('should return correct provider name', () => {
        googleSTT = new GoogleSpeechToText(mockConfig);
        expect(googleSTT.getName()).toBe('Google Speech-to-Text');
    });

    it('should have transcribe and transcribeBuffer methods', () => {
        googleSTT = new GoogleSpeechToText(mockConfig);
        expect(typeof googleSTT.transcribe).toBe('function');
        expect(typeof googleSTT.transcribeBuffer).toBe('function');
    });
});