import { describe, it, expect, beforeEach, vi, Mock  } from 'vitest';

import { LocalFasterWhisperSTT } from '../../src/classes/providers/LocalFasterWhisperProvider.js';
import { SpeechProcessorFactory } from '../../src/classes/SpeechProcessorFactory.js';
import { SpeechService } from '../../src/classes/SpeechService.js';
import { ConnectionService } from '../../src/services/ConnectionService.js';
import { transcribeAudioTool } from '../../src/tools/speech.js';

// Mock the ConnectionService
vi.mock('../../src/services/ConnectionService', () => {
  return {
    ConnectionService: {
      getConnection: vi.fn()
    }
  };
});

describe('Speech Processing Error Handling', () => {
  beforeEach(() => {
    // Restore per-test spies as well as call history; clearAllMocks alone left
    // a mocked factory installed for every test that followed it.
    vi.restoreAllMocks();
    vi.clearAllMocks();
  });

  describe('Connection Errors', () => {
    it('should handle connection not found error', async () => {
      // Mock the connection service to return null (not found)
      (ConnectionService.getConnection as Mock).mockResolvedValue(null);
      
      await expect(SpeechProcessorFactory.createSpeechToText('non-existent-connection'))
        .rejects.toThrow('Connection non-existent-connection not found');
    });

    it('should handle invalid connection ID', async () => {
      // Mock the connection service to throw an error
      (ConnectionService.getConnection as Mock).mockRejectedValue(new Error('Invalid connection ID'));
      
      await expect(SpeechProcessorFactory.createSpeechToText(''))
        .rejects.toThrow('Invalid connection ID');
    });
  });

  describe('Provider Errors', () => {
    it('should handle unsupported provider error', async () => {
      // Mock the connection service to return an unsupported provider
      (ConnectionService.getConnection as Mock).mockResolvedValue({
        id: 'unsupported-stt-1',
        name: 'Unsupported STT',
        provider: 'unsupported-stt'
      });

      await expect(SpeechProcessorFactory.createSpeechToText('unsupported-stt-1'))
        .rejects.toThrow('Unsupported STT provider: unsupported-stt');
    });

    it('should reject when OpenAI STT is configured without an api key', async () => {
      (ConnectionService.getConnection as Mock).mockResolvedValue({
        id: 'openai-stt-1',
        name: 'OpenAI Speech-to-Text',
        provider: 'openai-stt'
        // Missing required apiKey — the factory now eagerly validates
        // both the config-side apiKey AND the OPENAI_API_KEY env
        // fallback (since the OpenAI v5 SDK no longer rejects in its
        // constructor for missing creds). createSpeechToText must
        // refuse to build a client that would just blow up at first
        // request time.
      });

      // Stub the env fallback for the duration of this test. The
      // factory's `assertOpenAICredential` accepts either an explicit
      // apiKey on the config OR OPENAI_API_KEY in the environment;
      // we're testing the "neither is set" path, so we have to wipe
      // the env var that a developer's shell might have lingering.
      const prevEnv = process.env.OPENAI_API_KEY;
      delete process.env.OPENAI_API_KEY;
      try {
        await expect(SpeechProcessorFactory.createSpeechToText('openai-stt-1'))
          .rejects.toThrow(/apiKey|OPENAI_API_KEY|credentials/i);
      } finally {
        if (prevEnv !== undefined) process.env.OPENAI_API_KEY = prevEnv;
      }
    });
  });

  describe('SpeechService Errors', () => {
    it('should handle STT not initialized error', async () => {
      const speechService = new SpeechService();
      
      await expect(speechService.transcribe('/path/to/audio.wav'))
        .rejects.toThrow('STT processor not initialized. Call initializeSTT() first.');
        
      await expect(speechService.transcribeBuffer(Buffer.from('test'), 'audio/wav'))
        .rejects.toThrow('STT processor not initialized. Call initializeSTT() first.');
    });

    it('should handle TTS not initialized error', async () => {
      const speechService = new SpeechService();
      
      await expect(speechService.synthesize('Hello, world!'))
        .rejects.toThrow('TTS processor not initialized. Call initializeTTS() first.');
    });
  });

  describe('Tool Errors', () => {
    it('should handle tool execution errors', async () => {
      // Mock the connection service to return null (not found)
      (ConnectionService.getConnection as Mock).mockResolvedValue(null);
      
      await expect(transcribeAudioTool.executor({
        audioFilePath: '/path/to/audio.wav',
        connectionId: 'invalid-connection'
      })).rejects.toThrow('Failed to transcribe audio: Connection invalid-connection not found');
    });

    it('should handle file not found errors', async () => {
      // Mock the connection service to return a valid config
      (ConnectionService.getConnection as Mock).mockResolvedValue({
        id: 'faster-whisper',
        name: 'Local Faster-Whisper',
        provider: 'faster-whisper',
        metadata: {
          modelPath: '/path/to/model.bin'
        }
      });
      
      // Mock the factory to return a real LocalFasterWhisperSTT instance
      vi.spyOn(SpeechProcessorFactory, 'createSpeechToText').mockImplementation(async () => {
        const config = {
          provider: 'faster-whisper',
          metadata: {
            modelPath: '/path/to/model.bin'
          }
        };
        return new LocalFasterWhisperSTT(config as any);
      });
      
      // Try to transcribe a non-existent file
      await expect(transcribeAudioTool.executor({
        audioFilePath: '/path/to/non-existent-file.wav'
      })).rejects.toThrow('Failed to transcribe audio');
    });
  });

  describe('Edge Cases', () => {
    it('should handle empty audio file path', async () => {
      const speechService = new SpeechService();
      
      // Mock the factory to return our mock STT
      const mockSTT = {
        getName: vi.fn().mockReturnValue('Mock STT Provider'),
        transcribe: vi.fn()
      };
      
      vi.spyOn(SpeechProcessorFactory, 'createSpeechToText').mockResolvedValue(mockSTT as any);
      await speechService.initializeSTT('test-connection-id');
      
      await expect(speechService.transcribe(''))
        .rejects.toThrow('Audio file path is required');
      expect(mockSTT.transcribe).not.toHaveBeenCalled();
    });

    it('should handle empty buffer', async () => {
      const speechService = new SpeechService();
      
      // Mock the factory to return our mock STT
      const mockSTT = {
        getName: vi.fn().mockReturnValue('Mock STT Provider'),
        transcribeBuffer: vi.fn()
      };
      
      vi.spyOn(SpeechProcessorFactory, 'createSpeechToText').mockResolvedValue(mockSTT as any);
      await speechService.initializeSTT('test-connection-id');
      
      await expect(speechService.transcribeBuffer(Buffer.from(''), 'audio/wav'))
        .rejects.toThrow('Audio buffer must not be empty');
      expect(mockSTT.transcribeBuffer).not.toHaveBeenCalled();
    });

    it('should handle invalid MIME type', async () => {
      const speechService = new SpeechService();
      
      // Mock the factory to return our mock STT
      const mockSTT = {
        getName: vi.fn().mockReturnValue('Mock STT Provider'),
        transcribeBuffer: vi.fn()
      };
      
      vi.spyOn(SpeechProcessorFactory, 'createSpeechToText').mockResolvedValue(mockSTT as any);
      await speechService.initializeSTT('test-connection-id');
      
      await expect(speechService.transcribeBuffer(Buffer.from('test'), 'invalid/mime-type'))
        .rejects.toThrow('Invalid audio MIME type');
      expect(mockSTT.transcribeBuffer).not.toHaveBeenCalled();
    });
  });
});
