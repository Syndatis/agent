# Speech Processing Abstraction Layer Architecture

## Overview

This document describes the architectural design for SpeechToText (STT) and TextToSpeech (TTS) abstraction layers that follow the same pattern as the existing LLMExecutor.ts abstraction. The design provides a unified interface for speech processing capabilities across multiple providers while maintaining consistency with the existing codebase patterns.

## 1. Core Interfaces

### 1.1 SpeechToText Interface

The SpeechToText interface provides a standardized way to convert audio to text across different providers:

```typescript
export interface SpeechToText {
  /**
   * Get the name of the STT provider
   */
  getName(): string;

  /**
   * Transcribe audio from a file
   * @param audioFilePath - Path to the audio file
   * @param options - Transcription options
   */
  transcribe(audioFilePath: string, options?: STTOptions): Promise<TranscriptionResult>;

  /**
   * Transcribe audio from a buffer
   * @param audioBuffer - Audio data as a buffer
   * @param mimeType - MIME type of the audio data
   * @param options - Transcription options
   */
  transcribeBuffer(audioBuffer: Buffer, mimeType: string, options?: STTOptions): Promise<TranscriptionResult>;

  /**
   * Stream audio for real-time transcription
   * @param audioStream - Readable stream of audio data
   * @param mimeType - MIME type of the audio data
   * @param options - Transcription options
   */
  transcribeStream?(audioStream: Readable, mimeType: string, options?: STTOptions): Promise<TranscriptionResult>;

  /**
   * Set configuration for the STT provider
   * @param config - Configuration object
   */
  setConfig(config: STTConfig): void;

  /**
   * Get current configuration
   */
  getConfig(): STTConfig;
}
```

### 1.2 TextToSpeech Interface

The TextToSpeech interface provides a standardized way to convert text to audio across different providers:

```typescript
export interface TextToSpeech {
  /**
   * Get the name of the TTS provider
   */
  getName(): string;

  /**
   * Synthesize speech from text
   * @param text - Text to synthesize
   * @param options - Synthesis options
   */
  synthesize(text: string, options?: TTSOptions): Promise<SynthesisResult>;

  /**
   * Stream synthesized speech
   * @param text - Text to synthesize
   * @param options - Synthesis options
   */
  synthesizeStream?(text: string, options?: TTSOptions): Promise<Readable>;

  /**
   * Set configuration for the TTS provider
   * @param config - Configuration object
   */
  setConfig(config: TTSConfig): void;

  /**
   * Get current configuration
   */
  getConfig(): TTSConfig;
}
```

### 1.3 Base Classes

Abstract base classes hold what every provider shares, so a provider implements only its own calls:

```typescript
export abstract class BaseSpeechToText implements SpeechToText {
  protected config: STTConfig;
  
  constructor(config: STTConfig) {
    this.config = config;
  }
  
  abstract getName(): string;
  abstract transcribe(audioFilePath: string, options?: STTOptions): Promise<TranscriptionResult>;
  abstract transcribeBuffer(audioBuffer: Buffer, mimeType: string, options?: STTOptions): Promise<TranscriptionResult>;
  
  setConfig(config: STTConfig): void {
    this.config = { ...this.config, ...config };
  }
  
  getConfig(): STTConfig {
    return { ...this.config };
  }
}

export abstract class BaseTextToSpeech implements TextToSpeech {
  protected config: TTSConfig;
  
  constructor(config: TTSConfig) {
    this.config = config;
  }
  
  abstract getName(): string;
  abstract synthesize(text: string, options?: TTSOptions): Promise<SynthesisResult>;
  
  setConfig(config: TTSConfig): void {
    this.config = { ...this.config, ...config };
  }
  
  getConfig(): TTSConfig {
    return { ...this.config };
  }
}
```

### 1.3 Supporting Types

```typescript
export interface STTOptions {
  language?: string;
  model?: string;
  sampleRate?: number;
  encoding?: AudioEncoding;
  profanityFilter?: boolean;
  enableWordTimeOffsets?: boolean;
  enableAutomaticPunctuation?: boolean;
  enableSpeakerDiarization?: boolean;
  diarizationSpeakerCount?: number;
  speechContexts?: SpeechContext[];
}

export interface TTSOptions {
  language?: string;
  voice?: string;
  model?: string;
  audioEncoding?: AudioEncoding;
  speakingRate?: number;
  pitch?: number;
  volumeGainDb?: number;
  sampleRateHertz?: number;
  effectsProfileId?: string[];
}

export interface STTConfig {
  provider: string;
  apiKey?: string;
  baseUrl?: string;
  defaultLanguage?: string;
  defaultModel?: string;
  timeout?: number;
  retryPolicy?: RetryPolicy;
  metadata?: Record<string, unknown>;
}

export interface TTSConfig {
  provider: string;
  apiKey?: string;
  baseUrl?: string;
  defaultLanguage?: string;
  defaultVoice?: string;
  defaultModel?: string;
  timeout?: number;
  retryPolicy?: RetryPolicy;
  metadata?: Record<string, unknown>;
}

export interface TranscriptionResult {
  text: string;
  language?: string;
  confidence?: number;
  words?: WordInfo[];
  alternatives?: TranscriptionAlternative[];
}

export interface SynthesisResult {
  audioContent: Buffer;
  mimeType: string;
  duration?: number;
}

export interface WordInfo {
  word: string;
  startTime?: number;
  endTime?: number;
  confidence?: number;
}

export interface TranscriptionAlternative {
  text: string;
  confidence?: number;
}

export interface SpeechContext {
  phrases: string[];
  boost?: number;
}

export type AudioEncoding = 
  | 'LINEAR16' 
  | 'FLAC' 
  | 'MP3' 
  | 'MULAW' 
  | 'AMR' 
  | 'AMR_WB' 
  | 'OGG_OPUS' 
  | 'SPEEX_WITH_HEADER_BYTE';

export interface RetryPolicy {
  maxRetries: number;
  initialDelay: number;
  maxDelay: number;
  backoffMultiplier: number;
  useJitter?: boolean;
}
```

## 2. Configuration Schema

### 2.1 Connection Configuration Extension

The speech processing providers will extend the existing connection configuration pattern. We'll add new provider types for speech processing:

```json
{
  "id": "openai-stt-1",
  "name": "OpenAI Speech-to-Text",
  "provider": "openai-stt",
  "apiKey": "sk-...",
  "model": "whisper-1",
  "timeout": 30000,
  "retryPolicy": {
    "maxRetries": 3,
    "initialDelay": 1000,
    "maxDelay": 10000,
    "backoffMultiplier": 2,
    "useJitter": true
  },
  "metadata": {
    "defaultLanguage": "en-US",
    "profanityFilter": true
  }
}
```

```json
{
  "id": "openai-tts-1",
  "name": "OpenAI Text-to-Speech",
  "provider": "openai-tts",
  "apiKey": "sk-...",
  "model": "tts-1",
  "timeout": 30000,
  "retryPolicy": {
    "maxRetries": 3,
    "initialDelay": 1000,
    "maxDelay": 10000,
    "backoffMultiplier": 2,
    "useJitter": true
  },
  "metadata": {
    "defaultLanguage": "en-US",
    "defaultVoice": "alloy"
  }
}
```

```json
{
  "id": "google-stt-1",
  "name": "Google Speech-to-Text",
  "provider": "google-stt",
  "apiKey": "AIza...",
  "baseUrl": "https://speech.googleapis.com/v1",
  "timeout": 30000,
  "retryPolicy": {
    "maxRetries": 3,
    "initialDelay": 1000,
    "maxDelay": 10000,
    "backoffMultiplier": 2,
    "useJitter": true
  },
  "metadata": {
    "defaultLanguage": "en-US",
    "profanityFilter": true,
    "enableWordTimeOffsets": false,
    "enableAutomaticPunctuation": true
  }
}
```

```json
{
  "id": "google-tts-1",
  "name": "Google Text-to-Speech",
  "provider": "google-tts",
  "apiKey": "AIza...",
  "baseUrl": "https://texttospeech.googleapis.com/v1",
  "timeout": 30000,
  "retryPolicy": {
    "maxRetries": 3,
    "initialDelay": 1000,
    "maxDelay": 10000,
    "backoffMultiplier": 2,
    "useJitter": true
  },
  "metadata": {
    "defaultLanguage": "en-US",
    "defaultVoice": "en-US-Wavenet-D"
  }
}
```

```json
{
  "id": "faster-whisper-local",
  "name": "Local Faster-Whisper",
  "provider": "faster-whisper",
  "timeout": 30000,
  "retryPolicy": {
    "maxRetries": 0
  },
  "metadata": {
    "defaultLanguage": "en",
    "modelPath": "/path/to/whisper.cpp/models/ggml-large-v3-turbo-q5_0.bin"
  }
}
```

`metadata.modelPath` is the model file for whisper.cpp's `whisper-cli`, or a file or model name for faster-whisper. Without it the provider reads `WHISPER_MODEL_PATH`; faster-whisper then falls back to `large-v3-turbo`, and whisper-cli fails with an error naming both settings.

```json
{
  "id": "gemini-stt-1",
  "name": "Gemini Speech-to-Text",
  "provider": "gemini-stt",
  "apiKey": "AIza...",
  "model": "gemini-1.5-flash",
  "timeout": 30000,
  "retryPolicy": {
    "maxRetries": 3,
    "initialDelay": 1000,
    "maxDelay": 10000,
    "backoffMultiplier": 2,
    "useJitter": true
  },
  "metadata": {
    "defaultLanguage": "en-US"
  }
}
```

```json
{
  "id": "gemini-tts-1",
  "name": "Gemini Text-to-Speech",
  "provider": "gemini-tts",
  "apiKey": "AIza...",
  "timeout": 30000,
  "retryPolicy": {
    "maxRetries": 3,
    "initialDelay": 1000,
    "maxDelay": 10000,
    "backoffMultiplier": 2,
    "useJitter": true
  },
  "metadata": {
    "defaultLanguage": "en-US"
  }
}
```

### 2.2 FileService Integration

Speech configurations will be stored and managed using the existing FileService pattern, with a dedicated directory for speech configurations:

```
~/.synagent/
├── connections/
│   ├── openai-stt-1.json
│   ├── openai-tts-1.json
│   ├── google-stt-1.json
│   ├── google-tts-1.json
│   ├── gemini-stt-1.json
│   ├── gemini-tts-1.json
│   └── faster-whisper-local.json
└── speech/
    ├── profiles/
    └── contexts/
```

### 2.3 Configuration Schema Definition

The JSON schema for speech processing configurations extends the existing ConnectionConfig schema:

```json
{
  "$schema": "http://json-schema.org/draft-07/schema#",
  "type": "object",
  "required": ["id", "name", "provider"],
  "properties": {
    "id": {
      "type": "string",
      "minLength": 1,
      "description": "Unique identifier for this connection"
    },
    "name": {
      "type": "string",
      "minLength": 1,
      "description": "Human-readable name for the connection"
    },
    "provider": {
      "type": "string",
      "minLength": 1,
      "description": "Provider name (e.g., openai-stt, google-tts, faster-whisper)"
    },
    "baseUrl": {
      "type": "string",
      "description": "Base URL for the API endpoint"
    },
    "apiKey": {
      "type": "string",
      "description": "API key for authentication"
    },
    "model": {
      "type": "string",
      "description": "Model name to use with this connection"
    },
    "timeout": {
      "type": "number",
      "minimum": 0,
      "description": "Connection timeout in milliseconds"
    },
    "retryPolicy": {
      "type": "object",
      "properties": {
        "maxRetries": {
          "type": "integer",
          "minimum": 0,
          "description": "Maximum number of retry attempts"
        },
        "initialDelay": {
          "type": "number",
          "minimum": 0,
          "description": "Initial delay before first retry (in milliseconds)"
        },
        "maxDelay": {
          "type": "number",
          "minimum": 0,
          "description": "Maximum delay between retries (in milliseconds)"
        },
        "backoffMultiplier": {
          "type": "number",
          "minimum": 0,
          "exclusiveMinimum": 0,
          "description": "Backoff multiplier for exponential backoff strategy"
        },
        "useJitter": {
          "type": "boolean",
          "description": "Whether to use jitter in retry delays"
        }
      },
      "required": ["maxRetries", "initialDelay", "maxDelay", "backoffMultiplier"]
    },
    "metadata": {
      "type": "object",
      "description": "Additional provider-specific settings and metadata",
      "properties": {
        "defaultLanguage": {
          "type": "string",
          "description": "Default language code for processing"
        },
        "defaultVoice": {
          "type": "string",
          "description": "Default voice for TTS providers"
        },
        "modelPath": {
          "type": "string",
          "description": "Path to local model files for local providers"
        },
        "profanityFilter": {
          "type": "boolean",
          "description": "Whether to filter profanity in transcriptions"
        },
        "enableWordTimeOffsets": {
          "type": "boolean",
          "description": "Whether to include word-level timing information"
        },
        "enableAutomaticPunctuation": {
          "type": "boolean",
          "description": "Whether to automatically add punctuation"
        }
      }
    }
  }
}
```

## 3. Provider Implementations

### 3.1 Base Classes

```typescript
export abstract class BaseSpeechToText implements SpeechToText {
  protected config: STTConfig;
  
  constructor(config: STTConfig) {
    this.config = config;
  }
  
  abstract getName(): string;
  abstract transcribe(audioFilePath: string, options?: STTOptions): Promise<TranscriptionResult>;
  abstract transcribeBuffer(audioBuffer: Buffer, mimeType: string, options?: STTOptions): Promise<TranscriptionResult>;
  
  setConfig(config: STTConfig): void {
    this.config = { ...this.config, ...config };
  }
  
  getConfig(): STTConfig {
    return { ...this.config };
  }
}

export abstract class BaseTextToSpeech implements TextToSpeech {
  protected config: TTSConfig;
  
  constructor(config: TTSConfig) {
    this.config = config;
  }
  
  abstract getName(): string;
  abstract synthesize(text: string, options?: TTSOptions): Promise<SynthesisResult>;
  
  setConfig(config: TTSConfig): void {
    this.config = { ...this.config, ...config };
  }
  
  getConfig(): TTSConfig {
    return { ...this.config };
  }
}
```

### 3.2 OpenAI Implementations

#### OpenAI SpeechToText

```typescript
import OpenAI from 'openai';

export class OpenAISpeechToText extends BaseSpeechToText {
  private openai: OpenAI;
  
  constructor(config: STTConfig) {
    super(config);
    this.openai = new OpenAI({
      apiKey: config.apiKey,
      baseURL: config.baseUrl,
      timeout: config.timeout
    });
  }
  
  getName(): string {
    return 'OpenAI Speech-to-Text';
 }
  
  async transcribe(audioFilePath: string, options?: STTOptions): Promise<TranscriptionResult> {
    const file = fs.createReadStream(audioFilePath);
    
    const response = await this.openai.audio.transcriptions.create({
      file,
      model: options?.model || this.config.defaultModel || 'whisper-1',
      language: options?.language || this.config.defaultLanguage,
      response_format: 'json',
      temperature: 0,
      prompt: options?.speechContexts?.map(ctx => ctx.phrases.join(' ')).join(' ')
    });
    
    return {
      text: response.text,
      language: response.language,
      confidence: undefined // OpenAI doesn't provide confidence scores
    };
  }
  
  async transcribeBuffer(audioBuffer: Buffer, mimeType: string, options?: STTOptions): Promise<TranscriptionResult> {
    // Convert buffer to file-like object
    const file = new File([audioBuffer], 'audio.tmp', { type: mimeType });
    
    const response = await this.openai.audio.transcriptions.create({
      file,
      model: options?.model || this.config.defaultModel || 'whisper-1',
      language: options?.language || this.config.defaultLanguage,
      response_format: 'json',
      temperature: 0,
      prompt: options?.speechContexts?.map(ctx => ctx.phrases.join(' ')).join(' ')
    });
    
    return {
      text: response.text,
      language: response.language,
      confidence: undefined
    };
  }
}
```

#### OpenAI TextToSpeech

```typescript
import OpenAI from 'openai';

export class OpenAITextToSpeech extends BaseTextToSpeech {
  private openai: OpenAI;
  
  constructor(config: TTSConfig) {
    super(config);
    this.openai = new OpenAI({
      apiKey: config.apiKey,
      baseURL: config.baseUrl,
      timeout: config.timeout
    });
  }
  
  getName(): string {
    return 'OpenAI Text-to-Speech';
  }
  
  async synthesize(text: string, options?: TTSOptions): Promise<SynthesisResult> {
    const response = await this.openai.audio.speech.create({
      model: options?.model || this.config.defaultModel || 'tts-1',
      voice: options?.voice as any || this.config.defaultVoice || 'alloy',
      input: text,
      response_format: 'mp3'
    });
    
    const buffer = Buffer.from(await response.arrayBuffer());
    
    return {
      audioContent: buffer,
      mimeType: 'audio/mpeg'
    };
  }
}
```

### 3.3 Google Cloud Implementations

#### Google SpeechToText

```typescript
import speech from '@google-cloud/speech';

export class GoogleSpeechToText extends BaseSpeechToText {
  private client: speech.SpeechClient;
  
  constructor(config: STTConfig) {
    super(config);
    this.client = new speech.SpeechClient({
      key: config.apiKey,
      apiEndpoint: config.baseUrl
    });
  }
  
  getName(): string {
    return 'Google Speech-to-Text';
  }
  
  async transcribe(audioFilePath: string, options?: STTOptions): Promise<TranscriptionResult> {
    const audioBytes = fs.readFileSync(audioFilePath);
    const audio = {
      content: audioBytes.toString('base64'),
    };
    
    const config = {
      encoding: options?.encoding || 'LINEAR16',
      sampleRateHertz: options?.sampleRate || 16000,
      languageCode: options?.language || this.config.defaultLanguage || 'en-US',
      enableWordTimeOffsets: options?.enableWordTimeOffsets || false,
      enableAutomaticPunctuation: options?.enableAutomaticPunctuation || true,
      enableSpeakerDiarization: options?.enableSpeakerDiarization || false,
      diarizationSpeakerCount: options?.diarizationSpeakerCount,
      profanityFilter: options?.profanityFilter,
      speechContexts: options?.speechContexts
    };
    
    const request = {
      audio: audio,
      config: config,
    };
    
    const [response] = await this.client.recognize(request);
    const transcription = response.results
      ?.map(result => result.alternatives?.[0]?.transcript || '')
      .join('\n') || '';
    
    const confidence = response.results?.[0]?.alternatives?.[0]?.confidence;
    
    return {
      text: transcription,
      language: options?.language || this.config.defaultLanguage || 'en-US',
      confidence: confidence,
      words: response.results?.[0]?.alternatives?.[0]?.words?.map(word => ({
        word: word.word || '',
        startTime: word.startTime ? word.startTime.seconds * 1000 + (word.startTime.nanos / 100000) : undefined,
        endTime: word.endTime ? word.endTime.seconds * 1000 + (word.endTime.nanos / 1000000) : undefined,
        confidence: word.confidence
      }))
    };
  }
  
  async transcribeBuffer(audioBuffer: Buffer, mimeType: string, options?: STTOptions): Promise<TranscriptionResult> {
    const audio = {
      content: audioBuffer.toString('base64'),
    };
    
    const config = {
      encoding: options?.encoding || 'LINEAR16',
      sampleRateHertz: options?.sampleRate || 16000,
      languageCode: options?.language || this.config.defaultLanguage || 'en-US',
      enableWordTimeOffsets: options?.enableWordTimeOffsets || false,
      enableAutomaticPunctuation: options?.enableAutomaticPunctuation || true,
      enableSpeakerDiarization: options?.enableSpeakerDiarization || false,
      diarizationSpeakerCount: options?.diarizationSpeakerCount,
      profanityFilter: options?.profanityFilter,
      speechContexts: options?.speechContexts
    };
    
    const request = {
      audio: audio,
      config: config,
    };
    
    const [response] = await this.client.recognize(request);
    const transcription = response.results
      ?.map(result => result.alternatives?.[0]?.transcript || '')
      .join('\n') || '';
    
    const confidence = response.results?.[0]?.alternatives?.[0]?.confidence;
    
    return {
      text: transcription,
      language: options?.language || this.config.defaultLanguage || 'en-US',
      confidence: confidence,
      words: response.results?.[0]?.alternatives?.[0]?.words?.map(word => ({
        word: word.word || '',
        startTime: word.startTime ? word.startTime.seconds * 1000 + (word.startTime.nanos / 1000000) : undefined,
        endTime: word.endTime ? word.endTime.seconds * 1000 + (word.endTime.nanos / 1000000) : undefined,
        confidence: word.confidence
      }))
    };
  }
}
```

#### Google TextToSpeech

```typescript
import textToSpeech from '@google-cloud/text-to-speech';

export class GoogleTextToSpeech extends BaseTextToSpeech {
  private client: textToSpeech.TextToSpeechClient;
  
  constructor(config: TTSConfig) {
    super(config);
    this.client = new textToSpeech.TextToSpeechClient({
      key: config.apiKey,
      apiEndpoint: config.baseUrl
    });
 }
  
  getName(): string {
    return 'Google Text-to-Speech';
  }
  
  async synthesize(text: string, options?: TTSOptions): Promise<SynthesisResult> {
    const request = {
      input: { text },
      voice: {
        languageCode: options?.language || this.config.defaultLanguage || 'en-US',
        name: options?.voice || this.config.defaultVoice,
        ssmlGender: 'NEUTRAL'
      },
      audioConfig: {
        audioEncoding: options?.audioEncoding || 'MP3',
        speakingRate: options?.speakingRate,
        pitch: options?.pitch,
        volumeGainDb: options?.volumeGainDb,
        sampleRateHertz: options?.sampleRateHertz,
        effectsProfileId: options?.effectsProfileId
      }
    };
    
    const [response] = await this.client.synthesizeSpeech(request);
    
    if (!response.audioContent) {
      throw new Error('No audio content in response');
    }
    
    return {
      audioContent: Buffer.from(response.audioContent),
      mimeType: this.getAudioMimeType(request.audioConfig.audioEncoding)
    };
  }
  
  private getAudioMimeType(encoding: string | undefined): string {
    switch (encoding) {
      case 'MP3': return 'audio/mpeg';
      case 'LINEAR16': return 'audio/wav';
      case 'OGG_OPUS': return 'audio/ogg';
      default: return 'audio/mpeg';
    }
  }
}
```

### 3.4 Gemini Implementations

#### Gemini SpeechToText

```typescript
import { GoogleGenerativeAI } from "@google/generative-ai";

export class GeminiSpeechToText extends BaseSpeechToText {
  private genai: GoogleGenerativeAI;
  
  constructor(config: STTConfig) {
    super(config);
    this.genai = new GoogleGenerativeAI(config.apiKey || '');
  }
  
  getName(): string {
    return 'Gemini Speech-to-Text';
  }
  
  async transcribe(audioFilePath: string, options?: STTOptions): Promise<TranscriptionResult> {
    // Gemini doesn't have a direct STT API, so we'll use the multimodal capability
    // This is a conceptual implementation as Gemini's STT capabilities may vary
    const model = this.genai.getGenerativeModel({ model: options?.model || this.config.defaultModel || "gemini-1.5-flash" });
    
    const audioBytes = fs.readFileSync(audioFilePath);
    
    const prompt = "Transcribe the speech in this audio file. Return only the transcription text.";
    
    const result = await model.generateContent([
      prompt,
      {
        inlineData: {
          data: audioBytes.toString("base64"),
          mimeType: this.getMimeType(audioFilePath)
        }
      }
    ]);
    
    const response = await result.response;
    const text = response.text();
    
    return {
      text: text,
      language: options?.language || this.config.defaultLanguage || 'en-US'
    };
  }
  
  async transcribeBuffer(audioBuffer: Buffer, mimeType: string, options?: STTOptions): Promise<TranscriptionResult> {
    const model = this.genai.getGenerativeModel({ model: options?.model || this.config.defaultModel || "gemini-1.5-flash" });
    
    const prompt = "Transcribe the speech in this audio file. Return only the transcription text.";
    
    const result = await model.generateContent([
      prompt,
      {
        inlineData: {
          data: audioBuffer.toString("base64"),
          mimeType: mimeType
        }
      }
    ]);
    
    const response = await result.response;
    const text = response.text();
    
    return {
      text: text,
      language: options?.language || this.config.defaultLanguage || 'en-US'
    };
  }
  
  private getMimeType(filePath: string): string {
    const ext = filePath.split('.').pop()?.toLowerCase();
    switch (ext) {
      case 'mp3': return 'audio/mpeg';
      case 'wav': return 'audio/wav';
      case 'flac': return 'audio/flac';
      case 'ogg': return 'audio/ogg';
      default: return 'audio/wav';
    }
  }
}
```

#### Gemini TextToSpeech

```typescript
// Note: As of current knowledge, Gemini doesn't have a native TTS API
// This would need to be implemented using a different provider or service
// For now, we'll provide a placeholder implementation

export class GeminiTextToSpeech extends BaseTextToSpeech {
  constructor(config: TTSConfig) {
    super(config);
  }
  
  getName(): string {
    return 'Gemini Text-to-Speech';
  }
  
  async synthesize(text: string, options?: TTSOptions): Promise<SynthesisResult> {
    // Placeholder implementation - Gemini doesn't currently have TTS capabilities
    // This would need to be implemented using a different service
    throw new Error('Gemini does not currently support Text-to-Speech. Please use a different provider.');
  }
}
```

### 3.4 Refactored Faster-Whisper Implementation

#### LocalFasterWhisperSTT

```typescript
import { transcribe } from '../lib/faster-whisper';

export class LocalFasterWhisperSTT extends BaseSpeechToText {
  constructor(config: STTConfig) {
    super(config);
  }
  
  getName(): string {
    return 'Local Faster-Whisper';
  }
  
  async transcribe(audioFilePath: string, options?: STTOptions): Promise<TranscriptionResult> {
    try {
      const result = transcribe(audioFilePath);
      
      return {
        text: result.text || '',
        language: result.language || options?.language || this.config.defaultLanguage || 'en',
        confidence: result.confidence,
        words: result.words?.map((word: any) => ({
          word: word.word,
          startTime: word.start ? word.start * 1000 : undefined,
          endTime: word.end ? word.end * 1000 : undefined,
          confidence: word.probability
        }))
      };
    } catch (error) {
      throw new Error(`Faster-Whisper transcription failed: ${error instanceof Error ? error.message : String(error)}`);
    }
  }
  
  async transcribeBuffer(audioBuffer: Buffer, mimeType: string, options?: STTOptions): Promise<TranscriptionResult> {
    // Save buffer to temporary file and use existing transcribe function
    const tempDir = fs.mkdtempSync(path.join(os.tmpdir(), 'whisper-'));
    const tempFilePath = path.join(tempDir, `audio-${Date.now()}.${this.getExtension(mimeType)}`);
    
    try {
      fs.writeFileSync(tempFilePath, audioBuffer);
      return await this.transcribe(tempFilePath, options);
    } finally {
      // Clean up temporary file
      try {
        fs.unlinkSync(tempFilePath);
        fs.rmdirSync(tempDir);
      } catch (error) {
        // Ignore cleanup errors
      }
    }
  }
  
  private getExtension(mimeType: string): string {
    const extensions: Record<string, string> = {
      'audio/wav': 'wav',
      'audio/mp3': 'mp3',
      'audio/mpeg': 'mp3',
      'audio/flac': 'flac',
      'audio/ogg': 'ogg'
    };
    return extensions[mimeType] || 'wav';
  }
}
```

## 4. Factory and Service Classes

### 4.1 SpeechProcessorFactory

```typescript
import { ConnectionService } from '../services/ConnectionService';
import { SpeechToText, TextToSpeech } from './SpeechInterfaces';
import { OpenAISpeechToText, OpenAITextToSpeech } from './providers/OpenAIProvider';
import { GoogleSpeechToText, GoogleTextToSpeech } from './providers/GoogleProvider';
import { LocalFasterWhisperSTT } from './providers/LocalFasterWhisperProvider';

export class SpeechProcessorFactory {
  static async createSpeechToText(connectionId: string): Promise<SpeechToText> {
    const config = await ConnectionService.getConnection(connectionId);
    if (!config) {
      throw new Error(`Connection ${connectionId} not found`);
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
    
    switch (config.provider) {
      case 'openai-stt':
        return new OpenAISpeechToText(sttConfig);
      case 'google-stt':
        return new GoogleSpeechToText(sttConfig);
      case 'gemini-stt':
        return new GeminiSpeechToText(sttConfig);
      case 'faster-whisper':
      case 'local-stt':
        return new LocalFasterWhisperSTT(sttConfig);
      default:
        throw new Error(`Unsupported STT provider: ${config.provider}`);
    }
 }
  
  static async createTextToSpeech(connectionId: string): Promise<TextToSpeech> {
    const config = await ConnectionService.getConnection(connectionId);
    if (!config) {
      throw new Error(`Connection ${connectionId} not found`);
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
    
    switch (config.provider) {
      case 'openai-tts':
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
```

### 4.2 SpeechService

```typescript
import { SpeechProcessorFactory } from './SpeechProcessorFactory';
import { SpeechToText, TextToSpeech, STTOptions, TTSOptions, TranscriptionResult, SynthesisResult } from './SpeechInterfaces';

export class SpeechService {
  private sttProcessor: SpeechToText | null = null;
  private ttsProcessor: TextToSpeech | null = null;
  
  async initializeSTT(connectionId: string): Promise<void> {
    this.sttProcessor = await SpeechProcessorFactory.createSpeechToText(connectionId);
  }
  
  async initializeTTS(connectionId: string): Promise<void> {
    this.ttsProcessor = await SpeechProcessorFactory.createTextToSpeech(connectionId);
  }
  
  async transcribe(audioFilePath: string, options?: STTOptions): Promise<TranscriptionResult> {
    if (!this.sttProcessor) {
      throw new Error('STT processor not initialized');
    }
    return this.sttProcessor.transcribe(audioFilePath, options);
  }
  
  async transcribeBuffer(audioBuffer: Buffer, mimeType: string, options?: STTOptions): Promise<TranscriptionResult> {
    if (!this.sttProcessor) {
      throw new Error('STT processor not initialized');
    }
    return this.sttProcessor.transcribeBuffer(audioBuffer, mimeType, options);
  }
  
  async synthesize(text: string, options?: TTSOptions): Promise<SynthesisResult> {
    if (!this.ttsProcessor) {
      throw new Error('TTS processor not initialized');
    }
    return this.ttsProcessor.synthesize(text, options);
  }
  
  getSTTName(): string | null {
    return this.sttProcessor?.getName() || null;
  }
  
  getTTSName(): string | null {
    return this.ttsProcessor?.getName() || null;
  }
}
```

## 5. Refactoring Plan for Existing Code

### 5.1 Current faster-whisper.ts Integration

The existing `faster-whisper.ts` implementation will be refactored into the `LocalFasterWhisperSTT` provider class while maintaining backward compatibility through a wrapper.

### 5.2 Speech Tool Integration

The existing `transcribeAudioTool` will be updated to use the new abstraction:

```typescript
import { SpeechService } from '../services/SpeechService';

export const transcribeAudioTool = {
  name: "transcribeAudio",
  description: "Transcribes an audio file and returns the transcription in the specified format.",
  parameters: [
    {
      name: "audioFilePath",
      type: "string",
      description: "The path to the audio file to transcribe.",
      required: true,
    },
    {
      name: "connectionId",
      type: "string",
      description: "The ID of the STT connection to use.",
      required: false,
    }
  ],
  executor: async (params: { 
    audioFilePath: string, 
    connectionId?: string,
    outputFormat?: 'json' | 'txt' | 'srt' | 'vtt' | 'csv' 
  }) => {
    const speechService = new SpeechService();
    
    // Use default connection if none specified
    const connectionId = params.connectionId || 'default-stt';
    await speechService.initializeSTT(connectionId);
    
    const result = await speechService.transcribe(params.audioFilePath);
    return JSON.stringify(result, null, 2);
  }
};
```

## 6. Seamless Provider Switching

Switching between providers works through:

1. **Configuration-driven selection**: Providers are selected through connection configurations stored in the FileService
2. **Unified interfaces**: All providers implement the same interfaces, ensuring consistent behavior
3. **Factory pattern**: The SpeechProcessorFactory handles instantiation of appropriate provider implementations
4. **Runtime switching**: Applications can switch providers by changing the connection ID

## 7. Audio Format and Streaming Support

### 7.1 Supported Audio Formats

The abstraction layer supports common audio formats:
- WAV (LINEAR16)
- MP3
- FLAC
- OGG
- MULAW
- AMR

### 7.2 Streaming Capabilities

Providers that support streaming (like Google Cloud) implement optional streaming methods:
- `transcribeStream()` for real-time speech-to-text
- `synthesizeStream()` for streaming text-to-speech

## 8. Error Handling and Retries

Error handling:
1. **Provider-specific error handling**: Each provider handles errors according to its API
2. **Retry mechanisms**: Configurable retry policies through the connection configuration
3. **Timeout handling**: Configurable timeouts for API calls
4. **Graceful degradation**: Fallback mechanisms where possible

## 9. Security Considerations

1. **API key management**: Keys are stored securely through the existing ConnectionService
2. **Data privacy**: Audio data is processed according to provider privacy policies
3. **Local processing**: The faster-whisper option allows for completely local processing

## 10. Performance Considerations

1. **Caching**: Results can be cached for repeated requests
2. **Connection pooling**: Reuse of provider clients where applicable
3. **Asynchronous processing**: Non-blocking operations for better responsiveness
4. **Resource cleanup**: Proper cleanup of temporary files and connections

## 11. Implementation Roadmap

1. **Phase 1**: Define interfaces and base classes
2. **Phase 2**: Implement provider classes (OpenAI, Google Cloud, refactored faster-whisper)
3. **Phase 3**: Create factory and service classes
4. **Phase 4**: Integrate with existing tools and ConnectionService
5. **Phase 5**: Add streaming capabilities and advanced features
6. **Phase 6**: Testing and documentation

## 12. Testing Strategy

1. **Unit tests**: Test each provider implementation independently
2. **Integration tests**: Test the factory and service classes
3. **End-to-end tests**: Test with actual audio files and API calls
4. **Performance tests**: Measure latency and resource usage
5. **Compatibility tests**: Ensure backward compatibility with existing code

## 13. Mermaid Diagrams

### 13.1 Architecture Overview

```mermaid
graph TD
    A[Application] --> B[SpeechService]
    B --> C[SpeechProcessorFactory]
    C --> D[OpenAISpeechToText]
    C --> E[GoogleSpeechToText]
    C --> F[LocalFasterWhisperSTT]
    C --> G[OpenAITextToSpeech]
    C --> H[GoogleTextToSpeech]
    B --> I[ConnectionService]
    I --> J[FileService]
```

### 13.2 Provider Switching Flow

```mermaid
graph TD
    A[Initialize with connectionId] --> B[SpeechProcessorFactory]
    B --> C[Load Connection Config]
    C --> D{Provider Type?}
    D -->|openai-stt| E[OpenAISpeechToText]
    D -->|google-stt| F[GoogleSpeechToText]
    D -->|gemini-stt| I[GeminiSpeechToText]
    D -->|faster-whisper| G[LocalFasterWhisperSTT]
    E --> H[Return Processor]
    F --> H
    I --> H
    G --> H
```