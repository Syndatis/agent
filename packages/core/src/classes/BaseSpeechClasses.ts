import { Readable } from 'stream';

import { backoffDelay, sleep } from '../lib/backoff.js';
import { isTransientProviderError } from '../lib/provider-errors.js';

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

  /**
   * Run `fn`, retrying a transient failure (lib/provider-errors) on the
   * config's policy, with the executors' backoff. A refusal (a 4xx other than
   * 408, 409 or 429) is not retried: asking again gets the same answer.
   */
  protected async withRetry<T>(fn: () => Promise<T>): Promise<T> {
    const retryPolicy = this.config.retryPolicy;
    if (!retryPolicy) return fn();
    for (let retry = 0; ; retry++) {
      try {
        return await fn();
      } catch (error) {
        if (retry >= retryPolicy.maxRetries || !isTransientProviderError(error)) throw error;
        await sleep(backoffDelay(retryPolicy, retry));
      }
    }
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
