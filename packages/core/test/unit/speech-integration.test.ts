import * as fs from 'fs';
import * as path from 'path';
import { fileURLToPath } from 'url';

import { describe, it, expect, beforeAll, beforeEach, vi, type Mock } from 'vitest';

import { SpeechProcessorFactory } from '../../src/classes/SpeechProcessorFactory';
import { SpeechService } from '../../src/classes/SpeechService';
import { ConnectionService } from '../../src/services/ConnectionService';
import { transcribeAudioTool } from '../../src/tools/speech';

const __filename = fileURLToPath(import.meta.url);
const __dirname = path.dirname(__filename);
const validAudioFilePath = path.resolve(__dirname, '..', 'docs', 'reptilianie.wav');

// Mock the ConnectionService
vi.mock('../../src/services/ConnectionService', () => {
  return {
    ConnectionService: {
      getConnection: vi.fn()
    }
  };
});

// Mock implementations for testing
const mockSTT = {
  getName: vi.fn().mockReturnValue('Mock STT Provider'),
  transcribe: vi.fn().mockResolvedValue({ 
    text: 'Przybyłem dzisiaj tutaj do Was, aby przejąć kontrolę nad Waszymi mózgami' 
  }),
  transcribeBuffer: vi.fn().mockResolvedValue({ 
    text: 'Przybyłem dzisiaj tutaj do Was, aby przejąć kontrolę nad Waszymi mózgami' 
  })
};

describe('Speech Processing Integration', () => {
  beforeEach(() => {
    // Drop spies attached by earlier tests so tests that deliberately
    // exercise the real code path (e.g. error handling) don't see a
    // leftover mock from a prior test. `clearAllMocks()` alone would
    // keep the spy installed.
    vi.restoreAllMocks();
    // Re-arm the module-level stubs that `restoreAllMocks()` wiped.
    mockSTT.getName.mockReturnValue('Mock STT Provider');
    mockSTT.transcribe.mockResolvedValue({
      text: 'Przybyłem dzisiaj tutaj do Was, aby przejąć kontrolę nad Waszymi mózgami',
    });
    mockSTT.transcribeBuffer.mockResolvedValue({
      text: 'Przybyłem dzisiaj tutaj do Was, aby przejąć kontrolę nad Waszymi mózgami',
    });
  });

  describe('SpeechService with SpeechProcessorFactory', () => {
    it('should work together to process speech', async () => {
      // Mock the factory to return our mock STT
      vi.spyOn(SpeechProcessorFactory, 'createSpeechToText').mockResolvedValue(mockSTT as any);
      
      // Create speech service and initialize STT
      const speechService = new SpeechService();
      await speechService.initializeSTT('test-connection-id');
      
      // Verify initialization
      expect(speechService.getSTTName()).toBe('Mock STT Provider');
      expect(speechService.isSTTInitialized()).toBe(true);
      
      // Process transcription
      const result = await speechService.transcribe('/path/to/audio.wav');
      
      // Verify the result
      expect(result.text).toBe('Przybyłem dzisiaj tutaj do Was, aby przejąć kontrolę nad Waszymi mózgami');
      expect(mockSTT.transcribe).toHaveBeenCalledWith('/path/to/audio.wav', undefined);
    });
  });

  describe('transcribeAudioTool', () => {
    it('should transcribe audio using the speech service', async () => {
      // Mock the connection service to return a configuration
      (ConnectionService.getConnection as Mock).mockResolvedValue({
        id: 'faster-whisper',
        name: 'Local Faster-Whisper',
        provider: 'faster-whisper',
        metadata: {
          modelPath: '/path/to/model.bin'
        }
      });
      
      // Mock the factory to return our mock STT
      vi.spyOn(SpeechProcessorFactory, 'createSpeechToText').mockResolvedValue(mockSTT as any);
      
      // Test the tool executor
      const result = await transcribeAudioTool.executor({
        audioFilePath: '/path/to/audio.wav'
      });
      
      // Parse the result
      const parsedResult = JSON.parse(result);
      
      // Verify the result
      expect(parsedResult.text).toBe('Przybyłem dzisiaj tutaj do Was, aby przejąć kontrolę nad Waszymi mózgami');
    });

    it('should handle errors gracefully', async () => {
      // Mock the connection service to return null (not found)
      (ConnectionService.getConnection as Mock).mockResolvedValue(null);
      
      // Test the tool executor with an invalid connection
      await expect(transcribeAudioTool.executor({
        audioFilePath: '/path/to/audio.wav',
        connectionId: 'invalid-connection'
      })).rejects.toThrow('Failed to transcribe audio: Connection invalid-connection not found');
    });
  });

  describe('Real audio file processing', () => {
    beforeAll(() => {
      if (!fs.existsSync(validAudioFilePath)) {
        console.warn(`Warning: Test audio file ${validAudioFilePath} not found. Some tests may fail or be skipped.`);
      }
    });

    it('should have the test audio file available', () => {
      // This test just verifies that the test audio file exists
      expect(fs.existsSync(validAudioFilePath)).toBe(true);
    });
  });
});
