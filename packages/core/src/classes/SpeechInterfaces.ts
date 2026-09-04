import { Readable } from 'stream';

/**
 * Options for Speech-to-Text transcription
 */
export interface STTOptions {
 /**
   * Language code for the audio (e.g., 'en-US', 'es-ES')
   */
  language?: string;
  
  /**
   * Model to use for transcription
   */
  model?: string;
  
  /**
   * Sample rate of the audio in Hertz
   */
  sampleRate?: number;
  
  /**
   * Audio encoding format
   */
  encoding?: AudioEncoding;
  
  /**
   * Whether to filter profanity from the transcription
   */
  profanityFilter?: boolean;
  
  /**
   * Whether to enable word-level timing information
   */
  enableWordTimeOffsets?: boolean;
  
  /**
   * Whether to automatically add punctuation to the transcription
   */
  enableAutomaticPunctuation?: boolean;
  
  /**
   * Whether to enable speaker diarization
   */
  enableSpeakerDiarization?: boolean;
  
  /**
   * Number of speakers in the audio (for diarization)
   */
  diarizationSpeakerCount?: number;
  
  /**
   * Speech contexts to improve recognition accuracy
   */
  speechContexts?: SpeechContext[];
}

/**
 * Options for Text-to-Speech synthesis
 */
export interface TTSOptions {
 /**
   * Language code for the text (e.g., 'en-US', 'es-ES')
   */
  language?: string;
  
  /**
   * Voice to use for synthesis
   */
  voice?: string;
  
  /**
   * Model to use for synthesis
   */
  model?: string;
  
  /**
   * Audio encoding format for the output
   */
  audioEncoding?: AudioEncoding;
  
  /**
   * Speaking rate/speed (0.25-4.0)
   */
  speakingRate?: number;
  
  /**
   * Pitch adjustment (-20.0-20.0)
   */
  pitch?: number;
  
  /**
   * Volume gain in decibels
   */
  volumeGainDb?: number;
  
  /**
   * Sample rate for the output audio in Hertz
   */
  sampleRateHertz?: number;
  
  /**
   * Effects profile IDs for specific device optimizations
   */
  effectsProfileId?: string[];
}

/**
 * Configuration for Speech-to-Text providers
 */
export interface STTConfig {
  /**
   * Provider identifier (e.g., 'openai-stt', 'google-stt', 'faster-whisper')
   */
  provider: string;
  
  /**
   * API key for authentication (if required)
   */
  apiKey?: string;
  
  /**
   * Base URL for the API endpoint (if applicable)
   */
  baseUrl?: string;
  
  /**
   * Default language for transcriptions
   */
  defaultLanguage?: string;
  
  /**
   * Default model for transcriptions
   */
  defaultModel?: string;
  
  /**
   * Connection timeout in milliseconds
   */
  timeout?: number;
  
  /**
   * Retry policy configuration
   */
  retryPolicy?: RetryPolicy;
  
  /**
   * Additional provider-specific metadata
   */
  metadata?: Record<string, unknown>;
}

/**
 * Configuration for Text-to-Speech providers
 */
export interface TTSConfig {
  /**
   * Provider identifier (e.g., 'openai-tts', 'google-tts')
   */
  provider: string;
  
  /**
   * API key for authentication (if required)
   */
  apiKey?: string;
  
  /**
   * Base URL for the API endpoint (if applicable)
   */
  baseUrl?: string;
  
  /**
   * Default language for synthesis
   */
  defaultLanguage?: string;
  
  /**
   * Default voice for synthesis
   */
  defaultVoice?: string;
  
  /**
   * Default model for synthesis
   */
  defaultModel?: string;
  
  /**
   * Connection timeout in milliseconds
   */
  timeout?: number;
  
  /**
   * Retry policy configuration
   */
  retryPolicy?: RetryPolicy;
  
  /**
   * Additional provider-specific metadata
   */
  metadata?: Record<string, unknown>;
}

/**
 * Result of a speech transcription
 */
export interface TranscriptionResult {
 /**
   * Transcribed text
   */
  text: string;
  
  /**
   * Detected language (if available)
   */
  language?: string;
  
  /**
   * Confidence score of the transcription (0.0-1.0)
   */
  confidence?: number;
  
  /**
   * Word-level timing information (if enabled)
   */
  words?: WordInfo[];
  
  /**
   * Alternative transcriptions (if available)
   */
  alternatives?: TranscriptionAlternative[];
}

/**
 * Result of speech synthesis
 */
export interface SynthesisResult {
  /**
   * Audio content as a buffer
   */
  audioContent: Buffer;
  
  /**
   * MIME type of the audio content
   */
  mimeType: string;
  
  /**
   * Duration of the audio in milliseconds (if available)
   */
  duration?: number;
}

/**
 * Word-level timing information
 */
export interface WordInfo {
  /**
   * The word text
   */
  word: string;
  
  /**
   * Start time in milliseconds
   */
  startTime?: number;
  
  /**
   * End time in milliseconds
   */
  endTime?: number;
  
  /**
   * Confidence score of the word recognition (0.0-1.0)
   */
  confidence?: number;
}

/**
 * Alternative transcription
 */
export interface TranscriptionAlternative {
  /**
   * Alternative transcribed text
   */
  text: string;
  
  /**
   * Confidence score of the alternative (0.0-1.0)
   */
  confidence?: number;
}

/**
 * Speech context to improve recognition accuracy
 */
export interface SpeechContext {
  /**
   * Phrases to boost in recognition
   */
  phrases: string[];
  
  /**
   * Boost value for the phrases (0.0-20.0)
   */
  boost?: number;
}

/**
 * Audio encoding formats
 */
export type AudioEncoding = 
  | 'LINEAR16' 
  | 'FLAC' 
  | 'MP3' 
  | 'MULAW' 
  | 'AMR' 
  | 'AMR_WB' 
  | 'OGG_OPUS' 
  | 'SPEEX_WITH_HEADER_BYTE';

/**
 * Retry policy configuration
 */
export interface RetryPolicy {
  /**
   * Maximum number of retry attempts
   */
  maxRetries: number;
  
  /**
   * Initial delay before first retry (in milliseconds)
   */
  initialDelay: number;
  
  /**
   * Maximum delay between retries (in milliseconds)
   */
  maxDelay: number;
  
  /**
   * Backoff multiplier for exponential backoff strategy
   */
  backoffMultiplier: number;
  
  /**
   * Whether to use jitter in retry delays
   */
  useJitter?: boolean;
}

/**
 * Interface for Speech-to-Text providers
 */
export interface SpeechToText {
  /**
   * Get the name of the STT provider
   * @returns Provider name
   */
  getName(): string;

  /**
   * Transcribe audio from a file
   * @param audioFilePath - Path to the audio file
   * @param options - Transcription options
   * @returns Transcription result
   */
  transcribe(audioFilePath: string, options?: STTOptions): Promise<TranscriptionResult>;

  /**
   * Transcribe audio from a buffer
   * @param audioBuffer - Audio data as a buffer
   * @param mimeType - MIME type of the audio data
   * @param options - Transcription options
   * @returns Transcription result
   */
 transcribeBuffer(audioBuffer: Buffer, mimeType: string, options?: STTOptions): Promise<TranscriptionResult>;

  /**
   * Stream audio for real-time transcription
   * @param audioStream - Readable stream of audio data
   * @param mimeType - MIME type of the audio data
   * @param options - Transcription options
   * @returns Transcription result
   */
  transcribeStream?(audioStream: Readable, mimeType: string, options?: STTOptions): Promise<TranscriptionResult>;

  /**
   * Set configuration for the STT provider
   * @param config - Configuration object
   */
  setConfig(config: STTConfig): void;

  /**
   * Get current configuration
   * @returns Current configuration
   */
  getConfig(): STTConfig;
}

/**
 * Interface for Text-to-Speech providers
 */
export interface TextToSpeech {
  /**
   * Get the name of the TTS provider
   * @returns Provider name
   */
  getName(): string;

  /**
   * Synthesize speech from text
   * @param text - Text to synthesize
   * @param options - Synthesis options
   * @returns Synthesis result
   */
  synthesize(text: string, options?: TTSOptions): Promise<SynthesisResult>;

  /**
   * Stream synthesized speech
   * @param text - Text to synthesize
   * @param options - Synthesis options
   * @returns Readable stream of audio data
   */
  synthesizeStream?(text: string, options?: TTSOptions): Promise<Readable>;

  /**
   * Set configuration for the TTS provider
   * @param config - Configuration object
   */
  setConfig(config: TTSConfig): void;

  /**
   * Get current configuration
   * @returns Current configuration
   */
  getConfig(): TTSConfig;
}