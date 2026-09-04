import { describe, it, expect, beforeEach, vi } from 'vitest';

import { GeminiSpeechToText, GeminiTextToSpeech } from '../../src/classes/providers/GeminiProvider';
import { STTConfig, TTSConfig } from '../../src/classes/SpeechInterfaces';

/**
 * Stub Google Cloud TTS. Left real, `synthesizeSpeech` reaches for
 * application-default credentials and its gRPC auth chain rejects *after*
 * the assertion has already passed — an unhandled rejection that fails the
 * whole run while every test still reports green. Mocking it also makes the
 * failure deterministic rather than dependent on whether the machine
 * happens to have Google credentials configured.
 */
vi.mock('@google-cloud/text-to-speech', () => {
  // Declared inside the factory: vi.mock is hoisted above the file's own
  // top-level bindings, so referencing one from here is a TDZ error.
  class StubTextToSpeechClient {
    async synthesizeSpeech(): Promise<never> {
      throw new Error('UNAUTHENTICATED: invalid credentials');
    }
  }
  // The provider imports the SDK's named client constructor.
  return {
    TextToSpeechClient: StubTextToSpeechClient,
    default: {
      v1: { TextToSpeechClient: StubTextToSpeechClient },
      TextToSpeechClient: StubTextToSpeechClient,
    },
  };
});

describe('GeminiSpeechToText', () => {
  let geminiSTT: GeminiSpeechToText;
  let mockConfig: STTConfig;

  beforeEach(() => {
    // Mock configuration for testing
    mockConfig = {
      provider: 'gemini-stt',
      apiKey: 'test-api-key',
      defaultLanguage: 'en-US',
      defaultModel: 'gemini-1.5-flash',
      timeout: 30000,
      retryPolicy: {
        maxRetries: 3,
        initialDelay: 1000,
        maxDelay: 10000,
        backoffMultiplier: 2,
        useJitter: true
      }
    };
  });

  it('should be able to instantiate GeminiSpeechToText', () => {
    // This test will verify that the class can be imported and instantiated
    // Note: Actual API calls would require real credentials
    expect(() => {
      geminiSTT = new GeminiSpeechToText(mockConfig);
    }).not.toThrow();
    expect(geminiSTT).toBeDefined();
  });

  it('should return correct provider name', () => {
    geminiSTT = new GeminiSpeechToText(mockConfig);
    expect(geminiSTT.getName()).toBe('Gemini Speech-to-Text');
  });

  it('should have transcribe and transcribeBuffer methods', () => {
    geminiSTT = new GeminiSpeechToText(mockConfig);
    expect(typeof geminiSTT.transcribe).toBe('function');
    expect(typeof geminiSTT.transcribeBuffer).toBe('function');
  });

  it('should handle configuration correctly', () => {
    geminiSTT = new GeminiSpeechToText(mockConfig);
    const config = geminiSTT.getConfig();
    expect(config.provider).toBe('gemini-stt');
    expect(config.apiKey).toBe('test-api-key');
    expect(config.defaultLanguage).toBe('en-US');
    expect(config.defaultModel).toBe('gemini-1.5-flash');
  });
});

describe('GeminiTextToSpeech', () => {
  let geminiTTS: GeminiTextToSpeech;
  let mockConfig: TTSConfig;

  beforeEach(() => {
    // Mock configuration for testing
    mockConfig = {
      provider: 'gemini-tts',
      apiKey: 'test-api-key',
      defaultLanguage: 'en-US',
      timeout: 30000,
      retryPolicy: {
        maxRetries: 3,
        initialDelay: 1000,
        maxDelay: 10000,
        backoffMultiplier: 2,
        useJitter: true
      }
    };
  });

  it('should be able to instantiate GeminiTextToSpeech', () => {
    // This test will verify that the class can be imported and instantiated
    expect(() => {
      geminiTTS = new GeminiTextToSpeech(mockConfig);
    }).not.toThrow();
    expect(geminiTTS).toBeDefined();
  });

  it('should return correct provider name', () => {
    geminiTTS = new GeminiTextToSpeech(mockConfig);
    expect(geminiTTS.getName()).toBe('Gemini Text-to-Speech');
  });

  it('should have synthesize method', () => {
    geminiTTS = new GeminiTextToSpeech(mockConfig);
    expect(typeof geminiTTS.synthesize).toBe('function');
  });

  it('should handle configuration correctly', () => {
    geminiTTS = new GeminiTextToSpeech(mockConfig);
    const config = geminiTTS.getConfig();
    expect(config.provider).toBe('gemini-tts');
    expect(config.apiKey).toBe('test-api-key');
    expect(config.defaultLanguage).toBe('en-US');
  });

  it('rejects synthesis when credentials are invalid', async () => {
    // GeminiTextToSpeech delegates to Google Cloud TTS; with the client
    // stubbed to reject, this asserts the failure is propagated to the
    // caller rather than swallowed into an empty result.
    const noRetryConfig: TTSConfig = {
      ...mockConfig,
      retryPolicy: { maxRetries: 0, initialDelay: 10, maxDelay: 10, backoffMultiplier: 1, useJitter: false },
    };
    geminiTTS = new GeminiTextToSpeech(noRetryConfig);
    await expect(geminiTTS.synthesize('Hello, world!')).rejects.toThrow();
  }, 15000);
});
