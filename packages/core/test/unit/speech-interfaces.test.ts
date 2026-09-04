import { describe, expect, it } from 'vitest';

import type {
  STTConfig,
  TTSConfig,
  STTOptions,
  TTSOptions,
  TranscriptionResult,
  SynthesisResult
} from '../../src/classes/SpeechInterfaces';

describe('Speech Interfaces', () => {
  it('should define configuration interfaces', () => {
    // Test that configuration interfaces are properly defined
    const sttConfig: STTConfig = {
      provider: 'test-provider',
      defaultLanguage: 'en-US'
    };

    const ttsConfig: TTSConfig = {
      provider: 'test-provider',
      defaultLanguage: 'en-US',
      defaultVoice: 'test-voice'
    };

    expect(sttConfig.provider).toBe('test-provider');
    expect(ttsConfig.provider).toBe('test-provider');
  });

  it('should define options interfaces', () => {
    // Test that options interfaces are properly defined
    const sttOptions: STTOptions = {
      language: 'en-US',
      enableWordTimeOffsets: true
    };

    const ttsOptions: TTSOptions = {
      language: 'en-US',
      voice: 'test-voice',
      speakingRate: 1.0
    };

    expect(sttOptions.language).toBe('en-US');
    expect(ttsOptions.voice).toBe('test-voice');
  });

  it('should define result interfaces', () => {
    // Test that result interfaces are properly defined
    const transcriptionResult: TranscriptionResult = {
      text: 'Test transcription',
      language: 'en-US',
      confidence: 0.95
    };

    const synthesisResult: SynthesisResult = {
      audioContent: Buffer.from('test audio content'),
      mimeType: 'audio/mpeg'
    };

    expect(transcriptionResult.text).toBe('Test transcription');
    expect(synthesisResult.mimeType).toBe('audio/mpeg');
  });
});
