import { describe, it, expect, beforeEach } from 'vitest';

import { GoogleSpeechToText, GoogleTextToSpeech } from '../../src/classes/providers/GoogleProvider';
import { STTConfig, TTSConfig } from '../../src/classes/SpeechInterfaces';

describe('GoogleSpeechToText', () => {
  let googleSTT: GoogleSpeechToText;
  let mockConfig: STTConfig;

  beforeEach(() => {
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
    // Note: Actual API calls would require real credentials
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

  it('should handle configuration correctly', () => {
    googleSTT = new GoogleSpeechToText(mockConfig);
    const config = googleSTT.getConfig();
    expect(config.provider).toBe('google-stt');
    expect(config.apiKey).toBe('test-api-key');
    expect(config.baseUrl).toBe('https://speech.googleapis.com/v1');
    expect(config.defaultLanguage).toBe('en-US');
  });
});

describe('GoogleTextToSpeech', () => {
  let googleTTS: GoogleTextToSpeech;
  let mockConfig: TTSConfig;

  beforeEach(() => {
    // Mock configuration for testing
    mockConfig = {
      provider: 'google-tts',
      apiKey: 'test-api-key',
      baseUrl: 'https://texttospeech.googleapis.com/v1',
      defaultLanguage: 'en-US',
      defaultVoice: 'en-US-Wavenet-D',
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

  it('should be able to instantiate GoogleTextToSpeech', () => {
    // This test will verify that the class can be imported and instantiated
    // Note: Actual API calls would require real credentials
    expect(() => {
      googleTTS = new GoogleTextToSpeech(mockConfig);
    }).not.toThrow();
    expect(googleTTS).toBeDefined();
  });

  it('should return correct provider name', () => {
    googleTTS = new GoogleTextToSpeech(mockConfig);
    expect(googleTTS.getName()).toBe('Google Text-to-Speech');
  });

  it('should have synthesize method', () => {
    googleTTS = new GoogleTextToSpeech(mockConfig);
    expect(typeof googleTTS.synthesize).toBe('function');
  });

  it('should handle configuration correctly', () => {
    googleTTS = new GoogleTextToSpeech(mockConfig);
    const config = googleTTS.getConfig();
    expect(config.provider).toBe('google-tts');
    expect(config.apiKey).toBe('test-api-key');
    expect(config.baseUrl).toBe('https://texttospeech.googleapis.com/v1');
    expect(config.defaultLanguage).toBe('en-US');
    expect(config.defaultVoice).toBe('en-US-Wavenet-D');
  });
});