import fs from 'fs';

import { GoogleGenerativeAI } from '@google/generative-ai';

import { BaseSpeechToText } from '../BaseSpeechClasses.js';
import {
  STTConfig,
  STTOptions,
  TranscriptionResult,
} from '../SpeechInterfaces.js';

import { GoogleTextToSpeech } from './GoogleProvider.js';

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
        model: options?.model || this.config.defaultModel || 'gemini-2.5-flash'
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
        model: options?.model || this.config.defaultModel || 'gemini-2.5-flash'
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
 * Gemini Text-to-Speech: Google Cloud Text-to-Speech under the Gemini name
 * (the Generative AI API has no synthesis endpoint of its own).
 */
export class GeminiTextToSpeech extends GoogleTextToSpeech {
  getName(): string {
    return 'Gemini Text-to-Speech';
  }
}
