import { describe, it, expect, beforeEach } from 'vitest';

import { OpenAISpeechToText, OpenAITextToSpeech } from '../../src/classes/providers/OpenAIProvider';
import { STTConfig, TTSConfig } from '../../src/classes/SpeechInterfaces';

describe('OpenAISpeechToText', () => {
  let openaiSTT: OpenAISpeechToText;
  let mockConfig: STTConfig;

  beforeEach(() => {
    // Mock configuration for testing
    mockConfig = {
      provider: 'openai-stt',
      apiKey: 'test-api-key',
      defaultLanguage: 'en-US',
      defaultModel: 'whisper-1',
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

  it('should be able to instantiate OpenAISpeechToText', () => {
    // This test will verify that the class can be imported and instantiated
    // Note: Actual API calls would require real credentials
    expect(() => {
      openaiSTT = new OpenAISpeechToText(mockConfig);
    }).not.toThrow();
    expect(openaiSTT).toBeDefined();
  });

  it('should return correct provider name', () => {
    openaiSTT = new OpenAISpeechToText(mockConfig);
    expect(openaiSTT.getName()).toBe('OpenAI Speech-to-Text');
  });

  it('should have transcribe and transcribeBuffer methods', () => {
    openaiSTT = new OpenAISpeechToText(mockConfig);
    expect(typeof openaiSTT.transcribe).toBe('function');
    expect(typeof openaiSTT.transcribeBuffer).toBe('function');
  });

  it('should handle configuration correctly', () => {
    openaiSTT = new OpenAISpeechToText(mockConfig);
    const config = openaiSTT.getConfig();
    expect(config.provider).toBe('openai-stt');
    expect(config.apiKey).toBe('test-api-key');
    expect(config.defaultLanguage).toBe('en-US');
    expect(config.defaultModel).toBe('whisper-1');
  });
});

describe('OpenAITextToSpeech', () => {
  let openaiTTS: OpenAITextToSpeech;
  let mockConfig: TTSConfig;

  beforeEach(() => {
    // Mock configuration for testing
    mockConfig = {
      provider: 'openai-tts',
      apiKey: 'test-api-key',
      defaultLanguage: 'en-US',
      defaultVoice: 'alloy',
      defaultModel: 'tts-1',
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

  it('should be able to instantiate OpenAITextToSpeech', () => {
    // This test will verify that the class can be imported and instantiated
    // Note: Actual API calls would require real credentials
    expect(() => {
      openaiTTS = new OpenAITextToSpeech(mockConfig);
    }).not.toThrow();
    expect(openaiTTS).toBeDefined();
  });

  it('should return correct provider name', () => {
    openaiTTS = new OpenAITextToSpeech(mockConfig);
    expect(openaiTTS.getName()).toBe('OpenAI Text-to-Speech');
  });

  it('should have synthesize method', () => {
    openaiTTS = new OpenAITextToSpeech(mockConfig);
    expect(typeof openaiTTS.synthesize).toBe('function');
  });

  it('should handle configuration correctly', () => {
    openaiTTS = new OpenAITextToSpeech(mockConfig);
    const config = openaiTTS.getConfig();
    expect(config.provider).toBe('openai-tts');
    expect(config.apiKey).toBe('test-api-key');
    expect(config.defaultLanguage).toBe('en-US');
    expect(config.defaultVoice).toBe('alloy');
    expect(config.defaultModel).toBe('tts-1');
  });
});