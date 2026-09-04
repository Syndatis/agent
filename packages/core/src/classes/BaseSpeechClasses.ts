import { Readable } from 'stream';

import { 
  SpeechToText, 
  TextToSpeech, 
  STTConfig, 
  TTSConfig, 
  STTOptions, 
  TTSOptions, 
  TranscriptionResult, 
  SynthesisResult,
  type RetryPolicy,
} from './SpeechInterfaces.js';

abstract class BaseSpeechProvider<Config extends { retryPolicy?: RetryPolicy }> {
  protected config: Config;

  constructor(config: Config) {
    this.config = config;
  }

  setConfig(config: Config): void {
    this.config = { ...this.config, ...config };
  }

  getConfig(): Config {
    return { ...this.config };
  }

  protected async withRetry<T>(fn: () => Promise<T>): Promise<T> {
    const retryPolicy = this.config.retryPolicy;
    if (!retryPolicy) return fn();

    let lastError: unknown;
    let delay = retryPolicy.initialDelay;
    try {
      return await fn();
    } catch (error) {
      lastError = error;
    }

    for (let attempt = 0; attempt < retryPolicy.maxRetries; attempt += 1) {
      const jitter = retryPolicy.useJitter ? 0.5 + Math.random() : 1;
      delay = Math.min(delay * retryPolicy.backoffMultiplier * jitter, retryPolicy.maxDelay);
      await new Promise((resolve) => setTimeout(resolve, delay));
      try {
        return await fn();
      } catch (error) {
        lastError = error;
      }
    }

    throw lastError;
  }
}

/**
 * Abstract base class for Speech-to-Text implementations
 * Provides common functionality and enforces the SpeechToText interface
 */
export abstract class BaseSpeechToText extends BaseSpeechProvider<STTConfig> implements SpeechToText {
  
  /**
   * Create a new BaseSpeechToText instance
   * @param config - Configuration for the STT provider
   */
  constructor(config: STTConfig) {
    super(config);
  }
  
  /**
   * Get the name of the STT provider
   * @returns Provider name
   */
  abstract getName(): string;
  
  /**
   * Transcribe audio from a file
   * @param audioFilePath - Path to the audio file
   * @param options - Transcription options
   * @returns Transcription result
   */
  abstract transcribe(audioFilePath: string, options?: STTOptions): Promise<TranscriptionResult>;
  
  /**
   * Transcribe audio from a buffer
   * @param audioBuffer - Audio data as a buffer
   * @param mimeType - MIME type of the audio data
   * @param options - Transcription options
   * @returns Transcription result
   */
  abstract transcribeBuffer(audioBuffer: Buffer, mimeType: string, options?: STTOptions): Promise<TranscriptionResult>;
  
  /**
   * Stream audio for real-time transcription
   * @param audioStream - Readable stream of audio data
   * @param mimeType - MIME type of the audio data
   * @param options - Transcription options
   * @returns Transcription result
   */
  abstract transcribeStream?(audioStream: Readable, mimeType: string, options?: STTOptions): Promise<TranscriptionResult>;
  
}

/**
 * Abstract base class for Text-to-Speech implementations
 * Provides common functionality and enforces the TextToSpeech interface
 */
export abstract class BaseTextToSpeech extends BaseSpeechProvider<TTSConfig> implements TextToSpeech {
  
  /**
   * Create a new BaseTextToSpeech instance
   * @param config - Configuration for the TTS provider
   */
  constructor(config: TTSConfig) {
    super(config);
  }
  
  /**
   * Get the name of the TTS provider
   * @returns Provider name
   */
  abstract getName(): string;
  
  /**
   * Synthesize speech from text
   * @param text - Text to synthesize
   * @param options - Synthesis options
   * @returns Synthesis result
   */
  abstract synthesize(text: string, options?: TTSOptions): Promise<SynthesisResult>;
  
  /**
   * Stream synthesized speech
   * @param text - Text to synthesize
   * @param options - Synthesis options
   * @returns Readable stream of audio data
   */
  abstract synthesizeStream?(text: string, options?: TTSOptions): Promise<Readable>;
  
}
