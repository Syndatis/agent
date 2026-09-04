import { ConnectionService } from '../services/ConnectionService.js';
import { ConnectionConfig } from '../types/connection.js';

import { GeminiSpeechToText, GeminiTextToSpeech } from './providers/GeminiProvider.js';
import { GoogleSpeechToText, GoogleTextToSpeech } from './providers/GoogleProvider.js';
import { LocalFasterWhisperSTT } from './providers/LocalFasterWhisperProvider.js';
import { OpenAISpeechToText, OpenAITextToSpeech } from './providers/OpenAIProvider.js';
import { SpeechToText, TextToSpeech, STTConfig, TTSConfig } from './SpeechInterfaces.js';

/**
 * Factory class for creating speech processing providers
 * Provides a centralized way to instantiate Speech-to-Text and Text-to-Speech providers
 * based on connection configurations
 */
export class SpeechProcessorFactory {
  /**
   * Create a Speech-to-Text provider instance based on connection configuration
   * @param connection - The ID of the connection or a ConnectionConfig object
   * @returns Promise resolving to a SpeechToText provider instance
   * @throws Error if connection is not found or provider is not supported
   */
  static async createSpeechToText(connection: string | ConnectionConfig): Promise<SpeechToText> {
    // Get the connection configuration
    let config: ConnectionConfig | null;
    if (typeof connection === 'string') {
      config = await ConnectionService.getConnection(connection);
      if (!config) {
        throw new Error(`Connection ${connection} not found`);
      }
    } else {
      config = connection;
    }
    
    // Convert ConnectionConfig to STTConfig
    const sttConfig: STTConfig = {
      provider: config.provider,
      apiKey: config.apiKey,
      baseUrl: config.baseUrl,
      defaultLanguage: config.metadata?.defaultLanguage as string,
      defaultModel: config.model,
      timeout: config.timeout,
      retryPolicy: config.retryPolicy,
      metadata: config.metadata
    };
    
    // Create the appropriate provider based on the provider type
    switch (config.provider) {
      case 'openai-stt':
        // OpenAI's v5 SDK no longer rejects in the constructor when
        // `apiKey` is undefined — it lazily falls back to the
        // `OPENAI_API_KEY` env var and only complains at request
        // time. Validate up-front so misconfigured connections fail
        // loudly at create-time rather than blowing up mid-stream
        // when the first transcription is attempted.
        assertOpenAICredential(sttConfig.apiKey, 'STT');
        return new OpenAISpeechToText(sttConfig);
      case 'google-stt':
        return new GoogleSpeechToText(sttConfig);
      case 'gemini-stt':
        return new GeminiSpeechToText(sttConfig);
      case 'faster-whisper':
        return new LocalFasterWhisperSTT(sttConfig);
      default:
        throw new Error(`Unsupported STT provider: ${config.provider}`);
    }
  }
  
  /**
   * Create a Text-to-Speech provider instance based on connection configuration
   * @param connection - The ID of the connection or a ConnectionConfig object
   * @returns Promise resolving to a TextToSpeech provider instance
   * @throws Error if connection is not found or provider is not supported
   */
  static async createTextToSpeech(connection: string | ConnectionConfig): Promise<TextToSpeech> {
    // Get the connection configuration
    let config: ConnectionConfig | null;
    if (typeof connection === 'string') {
      config = await ConnectionService.getConnection(connection);
      if (!config) {
        throw new Error(`Connection ${connection} not found`);
      }
    } else {
      config = connection;
    }
    
    // Convert ConnectionConfig to TTSConfig
    const ttsConfig: TTSConfig = {
      provider: config.provider,
      apiKey: config.apiKey,
      baseUrl: config.baseUrl,
      defaultLanguage: config.metadata?.defaultLanguage as string,
      defaultVoice: config.metadata?.defaultVoice as string,
      defaultModel: config.model,
      timeout: config.timeout,
      retryPolicy: config.retryPolicy,
      metadata: config.metadata
    };
    
    // Create the appropriate provider based on the provider type
    switch (config.provider) {
      case 'openai-tts':
        assertOpenAICredential(ttsConfig.apiKey, 'TTS');
        return new OpenAITextToSpeech(ttsConfig);
      case 'google-tts':
        return new GoogleTextToSpeech(ttsConfig);
      case 'gemini-tts':
        return new GeminiTextToSpeech(ttsConfig);
      default:
        throw new Error(`Unsupported TTS provider: ${config.provider}`);
    }
  }
}

/**
 * Validate that an OpenAI provider was given a usable credential.
 * Accepts either an explicit `apiKey` on the connection or the
 * `OPENAI_API_KEY` environment variable (the same fallback the OpenAI
 * SDK uses internally). Throws a precise error message naming both
 * sources when neither is present, so the user knows where to fix it.
 */
function assertOpenAICredential(apiKey: string | undefined, kind: 'STT' | 'TTS'): void {
  const fromEnv = (process.env.OPENAI_API_KEY ?? '').trim();
  const fromConfig = (apiKey ?? '').trim();
  if (fromConfig.length === 0 && fromEnv.length === 0) {
    throw new Error(
      `OpenAI ${kind} provider requires an apiKey on the connection config or the OPENAI_API_KEY environment variable. ` +
        `Neither was set — refusing to construct a client that would fail on the first request.`,
    );
  }
}