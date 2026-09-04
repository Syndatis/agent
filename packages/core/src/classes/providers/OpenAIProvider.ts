import fs from 'fs';
import { Readable } from 'stream';

import OpenAI from 'openai';

import {
  BaseSpeechToText,
  BaseTextToSpeech
} from '../BaseSpeechClasses.js';
import {
  STTConfig,
  STTOptions,
  TranscriptionResult,
  TTSConfig,
  TTSOptions,
  SynthesisResult
} from '../SpeechInterfaces.js';

/**
* OpenAI Speech-to-Text provider implementation
 * Uses the OpenAI Whisper API for speech transcription
 */
export class OpenAISpeechToText extends BaseSpeechToText {
  transcribeStream(): Promise<TranscriptionResult> {
    throw new Error('Method not implemented.');
  }
  private openai: OpenAI;
  
  /**
   * Create a new OpenAISpeechToText instance
   * @param config - Configuration for the OpenAI STT provider
   */
  constructor(config: STTConfig) {
    super(config);
    
    // Initialize the OpenAI client with API key and other configuration
    this.openai = new OpenAI({
      apiKey: config.apiKey,
      baseURL: config.baseUrl,
      timeout: config.timeout
    });
  }
  
  /**
   * Get the name of the STT provider
   * @returns Provider name
   */
  getName(): string {
    return 'OpenAI Speech-to-Text';
  }
  
  /**
   * Transcribe audio from a file
   * @param audioFilePath - Path to the audio file
   * @param options - Transcription options
   * @returns Transcription result
   */
  async transcribe(audioFilePath: string, options?: STTOptions): Promise<TranscriptionResult> {
    try {
      // Create a readable stream from the file
      const file = fs.createReadStream(audioFilePath);
      
      // Prepare the transcription parameters
      const transcriptionParams: OpenAI.Audio.TranscriptionCreateParams = {
        file: file,
        model: options?.model || this.config.defaultModel || 'whisper-1',
        response_format: 'json',
        temperature: 0
      };
      
      // Add optional parameters if provided
      if (options?.language || this.config.defaultLanguage) {
        transcriptionParams.language = options?.language || this.config.defaultLanguage;
      }
      
      // Add prompt from speech contexts if provided
      if (options?.speechContexts && options.speechContexts.length > 0) {
        transcriptionParams.prompt = options.speechContexts.map(ctx => ctx.phrases.join(' ')).join(' ');
      }
      
      // Perform the transcription with retry logic
      const response = await this.withRetry(async () => {
        return await this.openai.audio.transcriptions.create(transcriptionParams);
      });
      
      // Map OpenAI API response to TranscriptionResult format
      return {
        text: response.text,
        confidence: undefined // OpenAI doesn't provide confidence scores
      };
    } catch (error) {
      throw new Error(`OpenAI transcription failed: ${error instanceof Error ? error.message : String(error)}`);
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
    try {
      // For Node.js, we need to create a file-like object that the OpenAI library can work with
      // We'll create a temporary file and then read it as a stream
      // Prepare the transcription parameters with the buffer as a file stream
      const transcriptionParams: OpenAI.Audio.TranscriptionCreateParams = {
        file: new Blob([new Uint8Array(audioBuffer)], { type: mimeType }) as any,
        model: options?.model || this.config.defaultModel || 'whisper-1',
        response_format: 'json',
        temperature: 0
      };
      
      // Add optional parameters if provided
      if (options?.language || this.config.defaultLanguage) {
        transcriptionParams.language = options?.language || this.config.defaultLanguage;
      }
      
      // Add prompt from speech contexts if provided
      if (options?.speechContexts && options.speechContexts.length > 0) {
        transcriptionParams.prompt = options.speechContexts.map(ctx => ctx.phrases.join(' ')).join(' ');
      }
      
      // Perform the transcription with retry logic
      const response = await this.withRetry(async () => {
        return await this.openai.audio.transcriptions.create(transcriptionParams);
      });
      
      // Map OpenAI API response to TranscriptionResult format
      return {
        text: response.text,
        confidence: undefined // OpenAI doesn't provide confidence scores
      };
    } catch (error) {
      throw new Error(`OpenAI transcription from buffer failed: ${error instanceof Error ? error.message : String(error)}`);
    }
  }
  
  /**
   * Get file extension from MIME type
   * @param mimeType - MIME type of the audio file
   * @returns File extension
   */
  private getFileExtension(mimeType: string): string {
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
    
    return mimeToExtension[mimeType] || 'tmp';
  }
}

/**
 * OpenAI Text-to-Speech provider implementation
 * Uses the OpenAI TTS API for speech synthesis
 */
export class OpenAITextToSpeech extends BaseTextToSpeech {
  synthesizeStream(): Promise<Readable> {
    throw new Error('Method not implemented.');
  }
  private openai: OpenAI;
  
  /**
   * Create a new OpenAITextToSpeech instance
   * @param config - Configuration for the OpenAI TTS provider
   */
  constructor(config: TTSConfig) {
    super(config);
    
    // Initialize the OpenAI client with API key and other configuration
    this.openai = new OpenAI({
      apiKey: config.apiKey,
      baseURL: config.baseUrl,
      timeout: config.timeout
    });
  }
  
  /**
   * Get the name of the TTS provider
   * @returns Provider name
   */
  getName(): string {
    return 'OpenAI Text-to-Speech';
  }
  
  /**
   * Synthesize speech from text
   * @param text - Text to synthesize
   * @param options - Synthesis options
   * @returns Synthesis result
   */
  async synthesize(text: string, options?: TTSOptions): Promise<SynthesisResult> {
    try {
      // Determine the response format based on audioEncoding option
      const responseFormat = this.mapAudioEncoding(options?.audioEncoding);
      
      // Prepare the synthesis parameters
      const synthesisParams: OpenAI.Audio.SpeechCreateParams = {
        model: options?.model || this.config.defaultModel || 'tts-1',
        voice: this.mapVoice(options?.voice || this.config.defaultVoice || 'alloy'),
        input: text,
        response_format: responseFormat,
        speed: this.clampSpeed(options?.speakingRate)
      };
      
      // Perform the synthesis with retry logic
      const response = await this.withRetry(async () => {
        return await this.openai.audio.speech.create(synthesisParams);
      });
      
      // Convert the response to a buffer
      const buffer = Buffer.from(await response.arrayBuffer());
      
      // Map OpenAI API response to SynthesisResult format
      return {
        audioContent: buffer,
        mimeType: this.getMimeType(responseFormat)
      };
    } catch (error) {
      throw new Error(`OpenAI synthesis failed: ${error instanceof Error ? error.message : String(error)}`);
    }
  }
  
  /**
   * Map voice options to OpenAI voices
   * @param voice - Voice option
   * @returns OpenAI voice
   */
  private mapVoice(voice: string): OpenAI.Audio.SpeechCreateParams['voice'] {
    // OpenAI supports these voices: 'alloy', 'echo', 'fable', 'onyx', 'nova', 'shimmer'
    const validVoices = ['alloy', 'echo', 'fable', 'onyx', 'nova', 'shimmer'];
    if (validVoices.includes(voice)) {
      return voice as OpenAI.Audio.SpeechCreateParams['voice'];
    }
    return 'alloy'; // Default fallback
  }
  
  /**
   * Map audio encoding options to OpenAI response formats
   * @param encoding - Audio encoding option
   * @returns OpenAI response format
   */
  private mapAudioEncoding(encoding: string | undefined): OpenAI.Audio.SpeechCreateParams['response_format'] {
    // OpenAI supports these formats: 'mp3', 'opus', 'aac', 'flac'
    switch (encoding) {
      case 'MP3':
        return 'mp3';
      case 'OGG_OPUS':
        return 'opus';
      case 'FLAC':
        return 'flac';
      default:
        return 'mp3'; // Default to MP3
    }
  }
  
  /**
   * Get MIME type for audio format
   * @param format - Audio format
   * @returns MIME type
   */
  private getMimeType(format: OpenAI.Audio.SpeechCreateParams['response_format']): string {
    switch (format) {
      case 'mp3':
        return 'audio/mpeg';
      case 'opus':
        return 'audio/ogg';
      case 'aac':
        return 'audio/aac';
      case 'flac':
        return 'audio/flac';
      default:
        return 'audio/mpeg';
    }
  }
  
  /**
   * Clamp speaking rate to valid range for OpenAI (0.25-4.0)
   * @param rate - Speaking rate
   * @returns Clamped rate
   */
  private clampSpeed(rate: number | undefined): number {
    if (rate === undefined) {
      return 1.0; // Default speed
    }
    return Math.min(Math.max(rate, 0.25), 4.0);
  }
}

// File interface for browser-like environments
interface File {
  readonly size: number;
  readonly type: string;
  readonly name: string;
  arrayBuffer(): Promise<ArrayBuffer>;
  slice(start?: number, end?: number, contentType?: string): Blob;
  stream(): ReadableStream;
  text(): Promise<string>;
}

// Simple File constructor for Node.js environments
declare const File: {
  new (bits: BlobPart[], name: string, options?: FilePropertyBag): File;
};

type BlobPart = BufferSource | Blob | string;
