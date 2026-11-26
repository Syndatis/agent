import * as fs from 'fs';
import { Readable } from 'stream';

import speech, { SpeechClient, protos as speechProtos } from '@google-cloud/speech';
import textToSpeech, { TextToSpeechClient } from '@google-cloud/text-to-speech';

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
  SynthesisResult,
  WordInfo
} from '../SpeechInterfaces.js';

import { audioMimeType } from './audio-mime.js';

/**
 * Google Cloud Speech-to-Text provider implementation
 * Uses the Google Cloud Speech-to-Text API for speech transcription
 */
export class GoogleSpeechToText extends BaseSpeechToText {
  private client: SpeechClient;
  
  /**
   * Create a new GoogleSpeechToText instance
   * @param config - Configuration for the Google Cloud STT provider
   */
  constructor(config: STTConfig) {
    super(config);
    
    // Initialize the Google Cloud Speech client with API key and other configuration
    this.client = new speech.SpeechClient({
      apiKey: config.apiKey,
      apiEndpoint: config.baseUrl
    });
  }
  
  /**
   * Get the name of the STT provider
   * @returns Provider name
   */
  getName(): string {
    return 'Google Speech-to-Text';
  }
  
  /**
   * Transcribe audio from a file
   * @param audioFilePath - Path to the audio file
   * @param options - Transcription options
   * @returns Transcription result
   */
  async transcribe(audioFilePath: string, options?: STTOptions): Promise<TranscriptionResult> {
    return this.transcribeBuffer(await fs.promises.readFile(audioFilePath), audioMimeType(audioFilePath), options);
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
      // Prepare the audio configuration
      const audio = {
        content: audioBuffer.toString('base64'),
      };
      
      const config = { ...this.prepareRecognitionConfig(options), ...GoogleSpeechToText.encodingFor(mimeType, options) };
      
      // Create the recognition request
      const request = {
        audio: audio,
        config: config,
      };
      
      // Perform the transcription with retry logic
      const [response] = await this.withRetry(async () => {
        return await this.client.recognize(request);
      });
      
      // Map Google Cloud API response to TranscriptionResult format
      return this.mapTranscriptionResult(response, options);
    } catch (error) {
      throw new Error(`Google Cloud transcription from buffer failed: ${error instanceof Error ? error.message : String(error)}`);
    }
  }
  
  /**
   * How the audio is encoded, from its MIME type unless the options say. A
   * WAV or FLAC file names its own encoding and rate in its header; Opus in
   * Ogg or WebM needs its rate (48 kHz by default).
   */
  private static encodingFor(mimeType: string, options?: STTOptions): speechProtos.google.cloud.speech.v1.IRecognitionConfig {
    if (options?.encoding) return {};
    const type = mimeType.split(';')[0].trim().toLowerCase();
    if (type.includes('wav') || type.includes('flac')) return { encoding: undefined, sampleRateHertz: options?.sampleRate };
    if (type === 'audio/ogg' || type === 'audio/opus') return { encoding: 'OGG_OPUS', sampleRateHertz: options?.sampleRate ?? 48000 };
    if (type === 'audio/webm') return { encoding: 'WEBM_OPUS', sampleRateHertz: options?.sampleRate ?? 48000 };
    return {};
  }

  /**
   * Prepare the recognition configuration based on options
   * @param options - Transcription options
   * @returns Recognition configuration
   */
  private prepareRecognitionConfig(options?: STTOptions): speechProtos.google.cloud.speech.v1.IRecognitionConfig {
    const config: speechProtos.google.cloud.speech.v1.IRecognitionConfig = {
      encoding: options?.encoding || 'LINEAR16',
      sampleRateHertz: options?.sampleRate || 16000,
      languageCode: options?.language || this.config.defaultLanguage || 'en-US',
      enableWordTimeOffsets: options?.enableWordTimeOffsets ?? (this.config.metadata?.enableWordTimeOffsets as boolean | undefined) ?? false,
      enableAutomaticPunctuation: options?.enableAutomaticPunctuation ?? (this.config.metadata?.enableAutomaticPunctuation as boolean | undefined) ?? true,
      profanityFilter: options?.profanityFilter ?? (this.config.metadata?.profanityFilter as boolean | undefined) ?? false,
    };
    
    // Add diarization speaker count if provided
    if (options?.diarizationSpeakerCount) {
      config.diarizationConfig = {
        enableSpeakerDiarization: true,
        minSpeakerCount: options.diarizationSpeakerCount,
        maxSpeakerCount: options.diarizationSpeakerCount
      };
    }
    
    // Add speech contexts if provided
    if (options?.speechContexts && options.speechContexts.length > 0) {
      config.speechContexts = options.speechContexts.map(context => ({
        phrases: context.phrases,
        boost: context.boost
      }));
    }
    
    return config;
  }
  
  /**
   * Map Google Cloud API response to TranscriptionResult format
   * @param response - Google Cloud Speech API response
   * @param options - Transcription options
   * @returns Transcription result
   */
  private mapTranscriptionResult(
    response: speechProtos.google.cloud.speech.v1.IRecognizeResponse,
    options?: STTOptions
  ): TranscriptionResult {
    // Extract the transcription text
    const transcription = response.results
      ?.map(result => result.alternatives?.[0]?.transcript || '')
      .join('\n') || '';
    
    // Extract confidence score
    const confidence = response.results?.[0]?.alternatives?.[0]?.confidence ?? undefined;
    
    // Extract word-level timing information if enabled
    let words: WordInfo[] | undefined;
    if (options?.enableWordTimeOffsets || this.config.metadata?.enableWordTimeOffsets) {
      words = response.results?.[0]?.alternatives?.[0]?.words?.map(word => ({
        word: word.word || '',
        startTime: word.startTime ? ((Number(word.startTime.seconds) || 0) * 1000 + (Number(word.startTime.nanos) || 0) / 1000000) : undefined,
        endTime: word.endTime ? ((Number(word.endTime.seconds) || 0) * 1000 + (Number(word.endTime.nanos) || 0) / 1000000) : undefined,
        confidence: word.confidence ?? undefined
      })) || undefined;
    }
    
    return {
      text: transcription,
      language: options?.language || this.config.defaultLanguage || 'en-US',
      confidence: confidence,
      words: words
    };
  }
  
  
  /**
   * Stream audio for real-time transcription
   * @param audioStream - Readable stream of audio data
   * @param mimeType - MIME type of the audio data
   * @param options - Transcription options
   * @returns Transcription result
   */
  async transcribeStream(_audioStream: Readable, _mimeType: string, _options?: STTOptions): Promise<TranscriptionResult> {
    throw new Error('Streaming transcription not implemented for Google Cloud Speech-to-Text');
  }
}

/**
 * Google Cloud Text-to-Speech provider implementation
 * Uses the Google Cloud Text-to-Speech API for speech synthesis
 */
export class GoogleTextToSpeech extends BaseTextToSpeech {
  private client: TextToSpeechClient;
  
  /**
   * Create a new GoogleTextToSpeech instance
   * @param config - Configuration for the Google Cloud TTS provider
   */
  constructor(config: TTSConfig) {
    super(config);
    
    // Initialize the Google Cloud Text-to-Speech client with API key and other configuration
    this.client = new textToSpeech.v1.TextToSpeechClient({
      apiKey: config.apiKey,
      apiEndpoint: config.baseUrl
    });
  }
  
  /**
   * Get the name of the TTS provider
   * @returns Provider name
   */
  getName(): string {
    return 'Google Text-to-Speech';
  }
  
  /**
   * Synthesize speech from text
   * @param text - Text to synthesize
   * @param options - Synthesis options
   * @returns Synthesis result
   */
  async synthesize(text: string, options?: TTSOptions): Promise<SynthesisResult> {
    try {
      // Prepare the synthesis input
      const input = { text: text };
      
      // Prepare the voice configuration
      const voice = {
        languageCode: options?.language || this.config.defaultLanguage || 'en-US',
        name: options?.voice || this.config.defaultVoice,
        ssmlGender: 'NEUTRAL' as const
      };
      
      // Prepare the audio configuration
      const audioConfig = {
        audioEncoding: options?.audioEncoding as any || 'MP3',
        speakingRate: options?.speakingRate,
        pitch: options?.pitch,
        volumeGainDb: options?.volumeGainDb,
        sampleRateHertz: options?.sampleRateHertz,
        effectsProfileId: options?.effectsProfileId
      };
      
      // Create the synthesis request
      const request = {
        input: input,
        voice: voice,
        audioConfig: audioConfig
      };
      
      // Perform the synthesis with retry logic
      const result = await this.withRetry(async () => {
        return await this.client.synthesizeSpeech(request);
      });
      
      // Check if audio content exists
      const response = Array.isArray(result) ? result[0] : result;
      if (!response.audioContent) {
        throw new Error('No audio content in response');
      }
      
      // Map Google Cloud API response to SynthesisResult format
      return {
        audioContent: Buffer.from(response.audioContent),
        mimeType: this.getAudioMimeType(audioConfig.audioEncoding)
      };
    } catch (error) {
      throw new Error(`Google Cloud synthesis failed: ${error instanceof Error ? error.message : String(error)}`);
    }
  }
  
  /**
   * Get MIME type for audio encoding
   * @param encoding - Audio encoding
   * @returns MIME type
   */
  private getAudioMimeType(encoding: string | null | undefined): string {
    switch (encoding) {
      case 'MP3':
        return 'audio/mpeg';
      case 'LINEAR16':
        return 'audio/wav';
      case 'OGG_OPUS':
        return 'audio/ogg';
      case 'MULAW':
        return 'audio/basic';
      case 'ALAW':
        return 'audio/alaw';
      default:
        return 'audio/mpeg';
    }
  }
  
  
  /**
   * Stream synthesized speech
   * @param text - Text to synthesize
   * @param options - Synthesis options
   * @returns Readable stream of audio data
   */
  async synthesizeStream(_text: string, _options?: TTSOptions): Promise<Readable> {
    throw new Error('Streaming synthesis not implemented for Google Cloud Text-to-Speech');
  }
}
