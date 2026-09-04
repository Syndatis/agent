import { ConnectionConfig } from '../types/connection.js';

import { SpeechToText, TextToSpeech, STTOptions, TTSOptions, TranscriptionResult, SynthesisResult } from './SpeechInterfaces.js';
import { SpeechProcessorFactory } from './SpeechProcessorFactory.js';

/**
 * High-level service for speech processing operations
 * Provides a unified interface for speech-to-text and text-to-speech operations
 * Handles provider initialization and delegation to appropriate implementations
 */
export class SpeechService {
  private sttProcessor: SpeechToText | null = null;
  private ttsProcessor: TextToSpeech | null = null;
  
  /**
   * Initialize the Speech-to-Text processor with a connection
   * @param connection - The ID of the STT connection or a ConnectionConfig object
   */
  async initializeSTT(connection: string | ConnectionConfig): Promise<void> {
    this.sttProcessor = await SpeechProcessorFactory.createSpeechToText(connection);
  }
  
  /**
   * Initialize the Text-to-Speech processor with a connection
   * @param connection - The ID of the TTS connection or a ConnectionConfig object
   */
  async initializeTTS(connection: string | ConnectionConfig): Promise<void> {
    this.ttsProcessor = await SpeechProcessorFactory.createTextToSpeech(connection);
  }
  
  /**
   * Transcribe audio from a file
   * @param audioFilePath - Path to the audio file
   * @param options - Transcription options
   * @returns Promise resolving to the transcription result
   * @throws Error if STT processor is not initialized
   */
  async transcribe(audioFilePath: string, options?: STTOptions): Promise<TranscriptionResult> {
    if (!this.sttProcessor) {
      throw new Error('STT processor not initialized. Call initializeSTT() first.');
    }
    if (typeof audioFilePath !== 'string' || audioFilePath.trim().length === 0) {
      throw new Error('Audio file path is required.');
    }
    return this.sttProcessor.transcribe(audioFilePath, options);
  }
  
  /**
   * Transcribe audio from a buffer
   * @param audioBuffer - Audio data as a buffer
   * @param mimeType - MIME type of the audio data
   * @param options - Transcription options
   * @returns Promise resolving to the transcription result
   * @throws Error if STT processor is not initialized
   */
  async transcribeBuffer(audioBuffer: Buffer, mimeType: string, options?: STTOptions): Promise<TranscriptionResult> {
    if (!this.sttProcessor) {
      throw new Error('STT processor not initialized. Call initializeSTT() first.');
    }
    if (!Buffer.isBuffer(audioBuffer) || audioBuffer.length === 0) {
      throw new Error('Audio buffer must not be empty.');
    }
    if (!/^audio\/[a-z0-9.+-]+$/i.test(mimeType)) {
      throw new Error(`Invalid audio MIME type: ${mimeType || '(empty)'}`);
    }
    return this.sttProcessor.transcribeBuffer(audioBuffer, mimeType, options);
  }
  
  /**
   * Synthesize speech from text
   * @param text - Text to synthesize
   * @param options - Synthesis options
   * @returns Promise resolving to the synthesis result
   * @throws Error if TTS processor is not initialized
   */
  async synthesize(text: string, options?: TTSOptions): Promise<SynthesisResult> {
    if (!this.ttsProcessor) {
      throw new Error('TTS processor not initialized. Call initializeTTS() first.');
    }
    if (typeof text !== 'string' || text.trim().length === 0) {
      throw new Error('Text to synthesize must not be empty.');
    }
    return this.ttsProcessor.synthesize(text, options);
  }
  
  /**
   * Get the name of the current STT provider
   * @returns Provider name or null if not initialized
   */
  getSTTName(): string | null {
    return this.sttProcessor?.getName() || null;
  }
  
  /**
   * Get the name of the current TTS provider
   * @returns Provider name or null if not initialized
   */
  getTTSName(): string | null {
    return this.ttsProcessor?.getName() || null;
  }
  
  /**
   * Check if the STT processor is initialized
   * @returns True if STT processor is initialized
   */
  isSTTInitialized(): boolean {
    return this.sttProcessor !== null;
  }
  
  /**
   * Check if the TTS processor is initialized
   * @returns True if TTS processor is initialized
   */
  isTTSInitialized(): boolean {
    return this.ttsProcessor !== null;
  }
}
