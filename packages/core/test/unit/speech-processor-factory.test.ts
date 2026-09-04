import { describe, it, expect, beforeEach, vi, type Mock } from 'vitest';

import { GeminiSpeechToText } from '../../src/classes/providers/GeminiProvider';
import { 
  GoogleSpeechToText, 
  GoogleTextToSpeech 
} from '../../src/classes/providers/GoogleProvider';
import { LocalFasterWhisperSTT } from '../../src/classes/providers/LocalFasterWhisperProvider';
import { 
  OpenAISpeechToText, 
  OpenAITextToSpeech 
} from '../../src/classes/providers/OpenAIProvider';
import { SpeechProcessorFactory } from '../../src/classes/SpeechProcessorFactory';
import { ConnectionService } from '../../src/services/ConnectionService';

// Mock the ConnectionService
vi.mock('../../src/services/ConnectionService', () => {
  return {
    ConnectionService: {
      getConnection: vi.fn()
    }
  };
});

describe('SpeechProcessorFactory', () => {
  beforeEach(() => {
    // Clear all mocks before each test
    vi.clearAllMocks();
  });

  describe('createSpeechToText', () => {
    it('should create OpenAISpeechToText instance', async () => {
      // Mock the connection service to return an OpenAI STT configuration
      (ConnectionService.getConnection as Mock).mockResolvedValue({
        id: 'openai-stt-1',
        name: 'OpenAI Speech-to-Text',
        provider: 'openai-stt',
        apiKey: 'test-api-key',
        model: 'whisper-1'
      });

      const processor = await SpeechProcessorFactory.createSpeechToText('openai-stt-1');
      expect(processor).toBeInstanceOf(OpenAISpeechToText);
      expect(processor.getName()).toBe('OpenAI Speech-to-Text');
    });

    it('should create GoogleSpeechToText instance', async () => {
      // Mock the connection service to return a Google STT configuration
      (ConnectionService.getConnection as Mock).mockResolvedValue({
        id: 'google-stt-1',
        name: 'Google Speech-to-Text',
        provider: 'google-stt',
        apiKey: 'test-api-key',
        baseUrl: 'https://speech.googleapis.com/v1'
      });

      const processor = await SpeechProcessorFactory.createSpeechToText('google-stt-1');
      expect(processor).toBeInstanceOf(GoogleSpeechToText);
      expect(processor.getName()).toBe('Google Speech-to-Text');
    });

    it('should create LocalFasterWhisperSTT instance', async () => {
      // Mock the connection service to return a Local Faster-Whisper configuration
      (ConnectionService.getConnection as Mock).mockResolvedValue({
        id: 'faster-whisper-local',
        name: 'Local Faster-Whisper',
        provider: 'faster-whisper',
        metadata: {
          modelPath: '/path/to/model.bin'
        }
      });

      const processor = await SpeechProcessorFactory.createSpeechToText('faster-whisper-local');
      expect(processor).toBeInstanceOf(LocalFasterWhisperSTT);
      expect(processor.getName()).toBe('Local Faster-Whisper');
    });

    it('should create GeminiSpeechToText instance', async () => {
      // Mock the connection service to return a Gemini STT configuration
      (ConnectionService.getConnection as Mock).mockResolvedValue({
        id: 'gemini-stt-1',
        name: 'Gemini Speech-to-Text',
        provider: 'gemini-stt',
        apiKey: 'test-api-key',
        model: 'gemini-1.5-flash'
      });

      const processor = await SpeechProcessorFactory.createSpeechToText('gemini-stt-1');
      expect(processor).toBeInstanceOf(GeminiSpeechToText);
      expect(processor.getName()).toBe('Gemini Speech-to-Text');
    });

    it('should throw error for unsupported STT provider', async () => {
      // Mock the connection service to return an unsupported provider
      (ConnectionService.getConnection as Mock).mockResolvedValue({
        id: 'unsupported-stt-1',
        name: 'Unsupported STT',
        provider: 'unsupported-stt'
      });

      await expect(SpeechProcessorFactory.createSpeechToText('unsupported-stt-1'))
        .rejects.toThrow('Unsupported STT provider: unsupported-stt');
    });

    it('should throw error when connection is not found', async () => {
      // Mock the connection service to return null (not found)
      (ConnectionService.getConnection as Mock).mockResolvedValue(null);

      await expect(SpeechProcessorFactory.createSpeechToText('non-existent-connection'))
        .rejects.toThrow('Connection non-existent-connection not found');
    });
  });

  describe('createTextToSpeech', () => {
    it('should create OpenAITextToSpeech instance', async () => {
      // Mock the connection service to return an OpenAI TTS configuration
      (ConnectionService.getConnection as Mock).mockResolvedValue({
        id: 'openai-tts-1',
        name: 'OpenAI Text-to-Speech',
        provider: 'openai-tts',
        apiKey: 'test-api-key',
        model: 'tts-1'
      });

      const processor = await SpeechProcessorFactory.createTextToSpeech('openai-tts-1');
      expect(processor).toBeInstanceOf(OpenAITextToSpeech);
      expect(processor.getName()).toBe('OpenAI Text-to-Speech');
    });

    it('should create GoogleTextToSpeech instance', async () => {
      // Mock the connection service to return a Google TTS configuration
      (ConnectionService.getConnection as Mock).mockResolvedValue({
        id: 'google-tts-1',
        name: 'Google Text-to-Speech',
        provider: 'google-tts',
        apiKey: 'test-api-key',
        baseUrl: 'https://texttospeech.googleapis.com/v1'
      });

      const processor = await SpeechProcessorFactory.createTextToSpeech('google-tts-1');
      expect(processor).toBeInstanceOf(GoogleTextToSpeech);
      expect(processor.getName()).toBe('Google Text-to-Speech');
    });

    it('should throw error for unsupported TTS provider', async () => {
      // Mock the connection service to return an unsupported provider
      (ConnectionService.getConnection as Mock).mockResolvedValue({
        id: 'unsupported-tts-1',
        name: 'Unsupported TTS',
        provider: 'unsupported-tts'
      });

      await expect(SpeechProcessorFactory.createTextToSpeech('unsupported-tts-1'))
        .rejects.toThrow('Unsupported TTS provider: unsupported-tts');
    });

    it('should create a GeminiTextToSpeech instance', async () => {
      (ConnectionService.getConnection as Mock).mockResolvedValue({
        id: 'gemini-tts-1',
        name: 'Gemini Text-to-Speech',
        provider: 'gemini-tts',
        apiKey: 'test-api-key'
      });

      const tts = await SpeechProcessorFactory.createTextToSpeech('gemini-tts-1');
      expect(tts).toBeDefined();
      expect(tts.getName()).toContain('Gemini');
    });

    it('should throw error when connection is not found', async () => {
      // Mock the connection service to return null (not found)
      (ConnectionService.getConnection as Mock).mockResolvedValue(null);

      await expect(SpeechProcessorFactory.createTextToSpeech('non-existent-connection'))
        .rejects.toThrow('Connection non-existent-connection not found');
    });
  });
});
