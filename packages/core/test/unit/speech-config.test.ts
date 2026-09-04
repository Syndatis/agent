import { describe, it, expect, beforeEach, vi, Mock } from 'vitest';

import { 
  STTConfig, 
  TTSConfig 
} from '../../src/classes/SpeechInterfaces.js';
import { ConnectionService } from '../../src/services/ConnectionService.js';

// Mock the FileService used by ConnectionService
vi.mock('../../src/services/FileService', () => {
  return {
    FileService: {
      saveConnectionConfig: vi.fn(),
      loadConnectionConfig: vi.fn(),
      listConnectionFiles: vi.fn(),
      deleteConnectionConfig: vi.fn(),
      validateConnectionConfig: vi.fn().mockReturnValue(true)
    }
  };
});

describe('Speech Configuration Management', () => {
  beforeEach(() => {
    // Clear all mocks before each test
    vi.clearAllMocks();
  });

  describe('STT Configuration', () => {
    it('should validate OpenAI STT configuration', async () => {
      const config: STTConfig = {
        id: 'test-openai-stt',
        name: 'Test OpenAI STT',
        provider: 'openai-stt',
        apiKey: 'test-api-key',
        defaultModel: 'whisper-1',
        defaultLanguage: 'en-US'
      } as any;

      const validation = await ConnectionService.validateConnection(config);
      expect(validation.isValid).toBe(true);
    });

    it('should validate Google STT configuration', async () => {
      const config: STTConfig = {
        id: 'test-google-stt',
        name: 'Test Google STT',
        provider: 'google-stt',
        apiKey: 'test-api-key',
        baseUrl: 'https://speech.googleapis.com/v1',
        defaultLanguage: 'en-US'
      } as any;

      const validation = await ConnectionService.validateConnection(config);
      expect(validation.isValid).toBe(true);
    });

    it('should validate Local Faster-Whisper configuration', async () => {
      const config: STTConfig = {
        id: 'test-whisper',
        name: 'Test Faster-Whisper',
        provider: 'faster-whisper',
        metadata: {
          modelPath: '/path/to/model.bin'
        }
      } as any;

      const validation = await ConnectionService.validateConnection(config);
      expect(validation.isValid).toBe(true);
    });

    it('should validate Gemini STT configuration', async () => {
      const config: STTConfig = {
        id: 'test-gemini-stt',
        name: 'Test Gemini STT',
        provider: 'gemini-stt',
        apiKey: 'test-api-key',
        defaultModel: 'gemini-1.5-flash',
        defaultLanguage: 'en-US'
      } as any;

      const validation = await ConnectionService.validateConnection(config);
      expect(validation.isValid).toBe(true);
    });

    it('should reject invalid configurations', async () => {
      const config: any = {
        provider: 'openai-stt',
        // Missing required apiKey for OpenAI
      };

      const validation = await ConnectionService.validateConnection(config);
      expect(validation.isValid).toBe(false);
      expect(validation.errors).toContain('OpenAI STT connections require an API key');
    });
  });

  describe('TTS Configuration', () => {
    it('should validate OpenAI TTS configuration', async () => {
      const config: TTSConfig = {
        id: 'test-openai-tts',
        name: 'Test OpenAI TTS',
        provider: 'openai-tts',
        apiKey: 'test-api-key',
        defaultModel: 'tts-1',
        defaultLanguage: 'en-US',
        defaultVoice: 'alloy'
      } as any;

      const validation = await ConnectionService.validateConnection(config);
      expect(validation.isValid).toBe(true);
    });

    it('should validate Google TTS configuration', async () => {
      const config: TTSConfig = {
        id: 'test-google-tts',
        name: 'Test Google TTS',
        provider: 'google-tts',
        apiKey: 'test-api-key',
        baseUrl: 'https://texttospeech.googleapis.com/v1',
        defaultLanguage: 'en-US',
        defaultVoice: 'en-US-Wavenet-D'
      } as any;

      const validation = await ConnectionService.validateConnection(config);
      expect(validation.isValid).toBe(true);
    });

    it('should validate Gemini TTS configuration', async () => {
      const config: TTSConfig = {
        id: 'test-gemini-tts',
        name: 'Test Gemini TTS',
        provider: 'gemini-tts',
        apiKey: 'test-api-key',
        defaultLanguage: 'en-US'
      } as any;

      const validation = await ConnectionService.validateConnection(config);
      expect(validation.isValid).toBe(true);
    });

    it('should reject invalid TTS configurations', async () => {
      const config: any = {
        provider: 'openai-tts',
        // Missing required apiKey for OpenAI TTS
      };

      const validation = await ConnectionService.validateConnection(config);
      expect(validation.isValid).toBe(false);
      expect(validation.errors).toContain('OpenAI TTS connections require an API key');
    });
  });

  describe('Configuration CRUD Operations', () => {
    it('should create a new speech configuration', async () => {
      const config: STTConfig = {
        id: 'test-openai-stt',
        name: 'Test OpenAI STT',
        provider: 'openai-stt',
        apiKey: 'test-api-key',
        defaultModel: 'whisper-1'
      } as any;

      const result = await ConnectionService.createConnection(config as any);
      expect(result).toBeDefined();
      expect(result.id).toBe('test-openai-stt');
      expect(result.provider).toBe('openai-stt');
    });

    it('should retrieve an existing speech configuration', async () => {
      const mockConfig = {
        id: 'test-google-stt',
        name: 'Test Google STT',
        provider: 'google-stt',
        apiKey: 'test-api-key',
        baseUrl: 'https://speech.googleapis.com/v1'
      };

      // Mock the FileService to return our config
      const fileService = await import('../../src/services/FileService.js');
      (fileService.FileService.loadConnectionConfig as Mock).mockResolvedValue(mockConfig);

      const result = await ConnectionService.getConnection('test-google-stt');
      expect(result).toBeDefined();
      expect(result?.id).toBe('test-google-stt');
      expect(result?.provider).toBe('google-stt');
    });

    it('should list all speech configurations', async () => {
      const mockConfigs = [
        {
          id: 'test-openai-stt',
          name: 'Test OpenAI STT',
          provider: 'openai-stt',
          apiKey: 'test-api-key'
        },
        {
          id: 'test-google-stt',
          name: 'Test Google STT',
          provider: 'google-stt',
          apiKey: 'test-api-key'
        }
      ];

      // Mock the FileService to return our configs
      const fileService = await import('../../src/services/FileService.js');
      (fileService.FileService.listConnectionFiles as Mock).mockResolvedValue(['test-openai-stt', 'test-google-stt']);
      (fileService.FileService.loadConnectionConfig as Mock)
        .mockResolvedValueOnce(mockConfigs[0])
        .mockResolvedValueOnce(mockConfigs[1]);

      const result = await ConnectionService.listConnections();
      expect(result).toHaveLength(2);
      expect(result[0].provider).toBe('openai-stt');
      expect(result[1].provider).toBe('google-stt');
    });

    it('should update an existing speech configuration', async () => {
      const existingConfig = {
        id: 'test-openai-stt',
        name: 'Test OpenAI STT',
        provider: 'openai-stt',
        apiKey: 'old-api-key'
      };

      const updatedConfig = {
        apiKey: 'new-api-key'
      };

      // Mock the FileService
      const fileService = await import('../../src/services/FileService.js');
      (fileService.FileService.loadConnectionConfig as Mock).mockResolvedValue(existingConfig);
      (fileService.FileService.saveConnectionConfig as Mock).mockImplementation((_id, config) => config);

      const result = await ConnectionService.updateConnection('test-openai-stt', updatedConfig);
      expect(result).toBeDefined();
      expect(result?.apiKey).toBe('new-api-key');
      // Should preserve unchanged fields
      expect(result?.provider).toBe('openai-stt');
    });

    it('should delete a speech configuration', async () => {
      // Mock the FileService to simulate successful deletion
      const fileService = await import('../../src/services/FileService.js');
      (fileService.FileService.deleteConnectionConfig as Mock).mockResolvedValue(true);

      const result = await ConnectionService.deleteConnection('test-openai-stt');
      expect(result).toBe(true);
    });
  });
});