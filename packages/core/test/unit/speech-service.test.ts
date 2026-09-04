import { describe, it, expect, beforeEach, vi, type Mock } from 'vitest';

import { SpeechProcessorFactory } from '../../src/classes/SpeechProcessorFactory';
import { SpeechService } from '../../src/classes/SpeechService';

// Mock the SpeechProcessorFactory
vi.mock('../../src/classes/SpeechProcessorFactory', () => {
  return {
    SpeechProcessorFactory: {
      createSpeechToText: vi.fn(),
      createTextToSpeech: vi.fn()
    }
  };
});

// Mock implementations for testing
const mockSTT = {
  getName: vi.fn().mockReturnValue('Mock STT Provider'),
  transcribe: vi.fn().mockResolvedValue({ text: 'Mock transcription result' }),
  transcribeBuffer: vi.fn().mockResolvedValue({ text: 'Mock transcription from buffer' })
};

const mockTTS = {
  getName: vi.fn().mockReturnValue('Mock TTS Provider'),
  synthesize: vi.fn().mockResolvedValue({ 
    audioContent: Buffer.from('Mock audio content'), 
    mimeType: 'audio/mpeg' 
  })
};

describe('SpeechService', () => {
  let speechService: SpeechService;

  beforeEach(() => {
    // Clear all mocks before each test
    vi.clearAllMocks();
    
    // Create a new instance of SpeechService for each test
    speechService = new SpeechService();
  });

  describe('initializeSTT', () => {
    it('should initialize STT processor', async () => {
      // Mock the factory to return our mock STT
      (SpeechProcessorFactory.createSpeechToText as Mock).mockResolvedValue(mockSTT);
      
      await speechService.initializeSTT('test-connection-id');
      
      expect(SpeechProcessorFactory.createSpeechToText).toHaveBeenCalledWith('test-connection-id');
      expect(speechService.isSTTInitialized()).toBe(true);
    });

    it('should get STT provider name', async () => {
      // Mock the factory to return our mock STT
      (SpeechProcessorFactory.createSpeechToText as Mock).mockResolvedValue(mockSTT);
      
      await speechService.initializeSTT('test-connection-id');
      const name = speechService.getSTTName();
      
      expect(name).toBe('Mock STT Provider');
    });

    it('should return null for STT name when not initialized', () => {
      const name = speechService.getSTTName();
      expect(name).toBeNull();
    });
  });

  describe('initializeTTS', () => {
    it('should initialize TTS processor', async () => {
      // Mock the factory to return our mock TTS
      (SpeechProcessorFactory.createTextToSpeech as Mock).mockResolvedValue(mockTTS);
      
      await speechService.initializeTTS('test-connection-id');
      
      expect(SpeechProcessorFactory.createTextToSpeech).toHaveBeenCalledWith('test-connection-id');
      expect(speechService.isTTSInitialized()).toBe(true);
    });

    it('should get TTS provider name', async () => {
      // Mock the factory to return our mock TTS
      (SpeechProcessorFactory.createTextToSpeech as Mock).mockResolvedValue(mockTTS);
      
      await speechService.initializeTTS('test-connection-id');
      const name = speechService.getTTSName();
      
      expect(name).toBe('Mock TTS Provider');
    });

    it('should return null for TTS name when not initialized', () => {
      const name = speechService.getTTSName();
      expect(name).toBeNull();
    });
  });

  describe('transcribe', () => {
    it('should transcribe audio file', async () => {
      // Mock the factory to return our mock STT
      (SpeechProcessorFactory.createSpeechToText as Mock).mockResolvedValue(mockSTT);
      
      // Initialize the STT processor
      await speechService.initializeSTT('test-connection-id');
      
      // Call transcribe
      const result = await speechService.transcribe('/path/to/audio.wav');
      
      expect(mockSTT.transcribe).toHaveBeenCalledWith('/path/to/audio.wav', undefined);
      expect(result.text).toBe('Mock transcription result');
    });

    it('should throw error when STT is not initialized', async () => {
      await expect(speechService.transcribe('/path/to/audio.wav'))
        .rejects.toThrow('STT processor not initialized. Call initializeSTT() first.');
    });
  });

  describe('transcribeBuffer', () => {
    it('should transcribe audio buffer', async () => {
      // Mock the factory to return our mock STT
      (SpeechProcessorFactory.createSpeechToText as Mock).mockResolvedValue(mockSTT);
      
      // Initialize the STT processor
      await speechService.initializeSTT('test-connection-id');
      
      // Create a mock buffer
      const buffer = Buffer.from('test audio data');
      
      // Call transcribeBuffer
      const result = await speechService.transcribeBuffer(buffer, 'audio/wav');
      
      expect(mockSTT.transcribeBuffer).toHaveBeenCalledWith(buffer, 'audio/wav', undefined);
      expect(result.text).toBe('Mock transcription from buffer');
    });

    it('should throw error when STT is not initialized', async () => {
      const buffer = Buffer.from('test audio data');
      await expect(speechService.transcribeBuffer(buffer, 'audio/wav'))
        .rejects.toThrow('STT processor not initialized. Call initializeSTT() first.');
    });
  });

  describe('synthesize', () => {
    it('should synthesize text to speech', async () => {
      // Mock the factory to return our mock TTS
      (SpeechProcessorFactory.createTextToSpeech as Mock).mockResolvedValue(mockTTS);
      
      // Initialize the TTS processor
      await speechService.initializeTTS('test-connection-id');
      
      // Call synthesize
      const result = await speechService.synthesize('Hello, world!');
      
      expect(mockTTS.synthesize).toHaveBeenCalledWith('Hello, world!', undefined);
      expect(result.audioContent).toBeInstanceOf(Buffer);
      expect(result.mimeType).toBe('audio/mpeg');
    });

    it('should throw error when TTS is not initialized', async () => {
      await expect(speechService.synthesize('Hello, world!'))
        .rejects.toThrow('TTS processor not initialized. Call initializeTTS() first.');
    });
  });
});
