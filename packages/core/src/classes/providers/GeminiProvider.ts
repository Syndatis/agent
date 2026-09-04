import fs from 'fs';
import { Readable } from 'stream';

import { GoogleGenerativeAI } from '@google/generative-ai';
import { TextToSpeechClient } from '@google-cloud/text-to-speech';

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
 * Gemini Speech-to-Text provider implementation
 * Uses the Google Generative AI API for speech transcription
 */
export class GeminiSpeechToText extends BaseSpeechToText {
  transcribeStream(): Promise<TranscriptionResult> {
    throw new Error('Method not implemented.');
  }
  private genai: GoogleGenerativeAI;
  
  /**
   * Create a new GeminiSpeechToText instance
   * @param config - Configuration for the Gemini STT provider
   */
  constructor(config: STTConfig) {
    super(config);
    
    // Initialize the Google Generative AI client with API key and other configuration
    this.genai = new GoogleGenerativeAI(config.apiKey || '');
  }
  
  /**
   * Get the name of the STT provider
   * @returns Provider name
   */
  getName(): string {
    return 'Gemini Speech-to-Text';
  }
  
  /**
   * Transcribe audio from a file
   * @param audioFilePath - Path to the audio file
   * @param options - Transcription options
   * @returns Transcription result
   */
  async transcribe(audioFilePath: string, options?: STTOptions): Promise<TranscriptionResult> {
    try {
      // Read the audio file
      const audioBytes = fs.readFileSync(audioFilePath);
      
      // Get the model to use
      const model = this.genai.getGenerativeModel({
        model: options?.model || this.config.defaultModel || 'gemini-1.5-flash'
      });
      
      // Prepare the prompt for transcription
      const prompt = this.prepareTranscriptionPrompt(options);
      
      // Prepare the audio data
      const mimeType = this.getMimeType(audioFilePath);
      const audioData = audioBytes.toString('base64');
      
      // Perform the transcription with retry logic
      const result = await this.withRetry(async () => {
        const response = await model.generateContent([
          prompt,
          {
            inlineData: {
              data: audioData,
              mimeType: mimeType
            }
          }
        ]);
        return response.response;
      });
      
      // Extract the transcription text
      const text = result.text();
      
      // Map Gemini API response to TranscriptionResult format
      return {
        text: text,
        language: options?.language || this.config.defaultLanguage || 'en-US'
      };
    } catch (error) {
      throw new Error(`Gemini transcription failed: ${error instanceof Error ? error.message : String(error)}`);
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
      // Get the model to use
      const model = this.genai.getGenerativeModel({
        model: options?.model || this.config.defaultModel || 'gemini-1.5-flash'
      });
      
      // Prepare the prompt for transcription
      const prompt = this.prepareTranscriptionPrompt(options);
      
      // Prepare the audio data
      const audioData = audioBuffer.toString('base64');
      
      // Perform the transcription with retry logic
      const result = await this.withRetry(async () => {
        const response = await model.generateContent([
          prompt,
          {
            inlineData: {
              data: audioData,
              mimeType: mimeType
            }
          }
        ]);
        return response.response;
      });
      
      // Extract the transcription text
      const text = result.text();
      
      // Map Gemini API response to TranscriptionResult format
      return {
        text: text,
        language: options?.language || this.config.defaultLanguage || 'en-US'
      };
    } catch (error) {
      throw new Error(`Gemini transcription from buffer failed: ${error instanceof Error ? error.message : String(error)}`);
    }
  }
  
  /**
   * Prepare the transcription prompt based on options
   * @param options - Transcription options
   * @returns Transcription prompt
   */
  private prepareTranscriptionPrompt(options?: STTOptions): string {
    let prompt = 'Transcribe the speech in this audio file. Return only the transcription text.';
    
    if (options?.language) {
      prompt += ` The audio is in ${options.language}.`;
    }
    
    if (options?.enableAutomaticPunctuation) {
      prompt += ' Add proper punctuation to the transcription.';
    }
    
    if (options?.profanityFilter) {
      prompt += ' Filter out any profanity from the transcription.';
    }
    
    if (options?.speechContexts && options.speechContexts.length > 0) {
      const phrases = options.speechContexts.flatMap(context => context.phrases).join(', ');
      prompt += ` Pay special attention to these terms: ${phrases}.`;
    }
    
    return prompt;
  }
  
  /**
   * Get MIME type from file extension
   * @param filePath - Path to the audio file
   * @returns MIME type
   */
  private getMimeType(filePath: string): string {
    const ext = filePath.split('.').pop()?.toLowerCase();
    switch (ext) {
      case 'mp3': return 'audio/mpeg';
      case 'wav': return 'audio/wav';
      case 'flac': return 'audio/flac';
      case 'ogg': return 'audio/ogg';
      case 'aac': return 'audio/aac';
      case 'm4a': return 'audio/mp4';
      default: return 'audio/wav';
    }
  }
  
}

/**
* Gemini Text-to-Speech provider implementation
 * Uses the Google Generative AI API for speech synthesis
 *
 * Note: As of current knowledge, Gemini doesn't have native TTS capabilities.
 * This implementation follows the architectural design but throws an appropriate
 * error message indicating the limitation.
 */
export class GeminiTextToSpeech extends BaseTextToSpeech {
  private client: TextToSpeechClient;
  
  /**
   * Create a new GeminiTextToSpeech instance
   * @param config - Configuration for the Gemini TTS provider
   */
  constructor(config: TTSConfig) {
    super(config);
    
    // Initialize the Google Cloud Text-to-Speech client with API key and other configuration
    this.client = new TextToSpeechClient({
      key: config.apiKey,
      apiEndpoint: config.baseUrl
    });
  }
  
  /**
   * Get the name of the TTS provider
   * @returns Provider name
   */
  getName(): string {
    return 'Gemini Text-to-Speech';
  }
  
  /**
   * Synthesize speech from text
   *
   * @param text - Text to synthesize
   * @param options - Synthesis options including:
   *   - language: Language code for the text (e.g., 'en-US', 'es-ES')
   *   - voice: Voice to use for synthesis
   *   - model: Model to use for synthesis
   *   - audioEncoding: Audio encoding format for the output
   *   - speakingRate: Speaking rate/speed (0.25-4.0)
   *   - pitch: Pitch adjustment (-20.0-20.0)
   *   - volumeGainDb: Volume gain in decibels
   *   - sampleRateHertz: Sample rate for the output audio in Hertz
   *   - effectsProfileId: Effects profile IDs for specific device optimizations
   * @returns Synthesis result
   * @throws Error when Gemini doesn't support TTS capabilities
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
      const response = result[0];
      if (!response.audioContent) {
        throw new Error('No audio content in response');
      }
      
      // Map Google Cloud API response to SynthesisResult format
      return {
        audioContent: Buffer.from(response.audioContent as Uint8Array),
        mimeType: this.getAudioMimeType(audioConfig.audioEncoding)
      };
    } catch (error) {
      throw new Error(`Gemini synthesis failed: ${error instanceof Error ? error.message : String(error)}`);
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
    throw new Error('Streaming synthesis not implemented for Gemini Text-to-Speech');
  }

}
