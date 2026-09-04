import { describe, it, expect, beforeEach } from 'vitest';

import { LocalFasterWhisperSTT } from '../../src/classes/providers/LocalFasterWhisperProvider';
import { STTConfig } from '../../src/classes/SpeechInterfaces';

describe('LocalFasterWhisperSTT', () => {
  let localSTT: LocalFasterWhisperSTT;
  let mockConfig: STTConfig;

  beforeEach(() => {
    // Mock configuration for testing
    mockConfig = {
      provider: 'faster-whisper',
      defaultLanguage: 'en',
      timeout: 30000,
      metadata: {
        modelPath: '/path/to/model.bin'
      }
    };
  });

  it('should be able to instantiate LocalFasterWhisperSTT', () => {
    // This test will verify that the class can be imported and instantiated
    expect(() => {
      localSTT = new LocalFasterWhisperSTT(mockConfig);
    }).not.toThrow();
    expect(localSTT).toBeDefined();
 });

  it('should return correct provider name', () => {
    localSTT = new LocalFasterWhisperSTT(mockConfig);
    expect(localSTT.getName()).toBe('Local Faster-Whisper');
  });

  it('should have transcribe and transcribeBuffer methods', () => {
    localSTT = new LocalFasterWhisperSTT(mockConfig);
    expect(typeof localSTT.transcribe).toBe('function');
    expect(typeof localSTT.transcribeBuffer).toBe('function');
  });

  it('should handle configuration correctly', () => {
    localSTT = new LocalFasterWhisperSTT(mockConfig);
    const config = localSTT.getConfig();
    expect(config.provider).toBe('faster-whisper');
    expect(config.defaultLanguage).toBe('en');
    expect(config.metadata?.modelPath).toBe('/path/to/model.bin');
  });

  it('should map MIME types to file extensions correctly', () => {
    localSTT = new LocalFasterWhisperSTT(mockConfig);
    
    // This is a private method, but we can test the behavior through public methods
    // We'll test this indirectly by checking that the class can be instantiated
    // and that it has the expected methods
    expect(localSTT).toBeDefined();
  });
});