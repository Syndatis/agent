import fs from 'fs';
import os from 'os';
import path from 'path';

import { transcribe } from '../../lib/faster-whisper.js';
import { BaseSpeechToText } from '../BaseSpeechClasses.js';
import { STTConfig, STTOptions, TranscriptionResult } from '../SpeechInterfaces.js';

/**
 * Local Faster-Whisper Speech-to-Text provider implementation
 * Uses the local faster-whisper executable for speech transcription
 */
export class LocalFasterWhisperSTT extends BaseSpeechToText {
  transcribeStream(): Promise<TranscriptionResult> {
    throw new Error('Method not implemented.');
  }
  
  /**
   * Create a new LocalFasterWhisperSTT instance
   * @param config - Configuration for the Local Faster-Whisper STT provider
   */
  constructor(config: STTConfig) {
    super(config);
  }
  
  /**
   * Get the name of the STT provider
   * @returns Provider name
   */
  getName(): string {
    return 'Local Faster-Whisper';
  }
  
  /**
   * Transcribe audio from a file
   * @param audioFilePath - Path to the audio file
   * @param options - Transcription options
   * @returns Transcription result
   */
  async transcribe(audioFilePath: string, options?: STTOptions): Promise<TranscriptionResult> {
    try {
      // Use the existing transcribe function from faster-whisper.ts
      const result = transcribe(audioFilePath);
      
      // Map the faster-whisper response to TranscriptionResult format
      return this.mapFasterWhisperResult(result, options);
    } catch (error) {
      throw new Error(`Local Faster-Whisper transcription failed: ${error instanceof Error ? error.message : String(error)}`);
    }
  }
  
  /**
   * Transcribe audio from a buffer
   * @param audioBuffer - Audio data as a buffer
   * @param mimeType - MIME type of the audio data
   * @param options - Transcription options
   * @returns Transcription result
   */
  async transcribeBuffer(audioBuffer: Buffer, mimeType: string, options?: STTOptions): Promise<TranscriptionResult> {
    // Create a temporary file to store the buffer
    const tempDir = fs.mkdtempSync(path.join(os.tmpdir(), 'whisper-'));
    const tempFilePath = path.join(tempDir, `audio-${Date.now()}.${this.getExtension(mimeType)}`);
    
    try {
      // Write the buffer to the temporary file
      fs.writeFileSync(tempFilePath, audioBuffer);
      
      // Use the existing transcribe function
      return await this.transcribe(tempFilePath, options);
    } finally {
      // Clean up temporary file and directory
      try {
        if (fs.existsSync(tempFilePath)) {
          fs.unlinkSync(tempFilePath);
        }
        fs.rmdirSync(tempDir);
      } catch {
        // Ignore cleanup errors
      }
    }
  }
  
  /**
   * Map faster-whisper response to TranscriptionResult format
   * @param result - The raw faster-whisper result
   * @param options - Transcription options
   * @returns TranscriptionResult
   */
  private mapFasterWhisperResult(result: Record<string, any>, options?: STTOptions): TranscriptionResult {
    // Handle different output formats from faster-whisper and whisper-cli
    let text = '';
    let words: TranscriptionResult['words'] = undefined;
    
    // Check if this is whisper-cli format (has transcription array)
    if (result.transcription && Array.isArray(result.transcription)) {
      // whisper-cli format
      text = result.transcription.map((segment: any) => segment.text).join(' ');
      
      // Extract word timing information if available and requested
      if (options?.enableWordTimeOffsets) {
        words = [];
        for (const segment of result.transcription) {
          if (segment.words && Array.isArray(segment.words)) {
            for (const word of segment.words) {
              words.push({
                word: word.word,
                startTime: word.start ? word.start * 1000 : undefined, // Convert to milliseconds
                endTime: word.end ? word.end * 1000 : undefined,     // Convert to milliseconds
                confidence: word.probability
              });
            }
          }
        }
      }
    } else {
      // faster-whisper format
      text = result.text || '';
      
      // Extract word timing information if available and requested
      if (options?.enableWordTimeOffsets && result.words && Array.isArray(result.words)) {
        words = result.words.map((word: any) => ({
          word: word.word,
          startTime: word.start ? word.start * 1000 : undefined, // Convert to milliseconds
          endTime: word.end ? word.end * 1000 : undefined,       // Convert to milliseconds
          confidence: word.probability
        }));
      }
    }
    
    return {
      text: text,
      language: result.language || options?.language || this.config.defaultLanguage || 'en',
      confidence: result.confidence,
      words: words
    };
  }
  
  /**
   * Get file extension from MIME type
   * @param mimeType - MIME type of the audio file
   * @returns File extension
   */
  private getExtension(mimeType: string): string {
    const mimeToExtension: Record<string, string> = {
      'audio/wav': 'wav',
      'audio/x-wav': 'wav',
      'audio/mp3': 'mp3',
      'audio/mpeg': 'mp3',
      'audio/flac': 'flac',
      'audio/ogg': 'ogg',
      'audio/webm': 'webm',
      'audio/aac': 'aac'
    };
    
    return mimeToExtension[mimeType] || 'wav';
  }
}