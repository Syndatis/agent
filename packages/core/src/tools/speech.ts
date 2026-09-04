import { SpeechService } from '../classes/SpeechService.js';

/**
 * Type definition for Whisper transcription results
 */
export interface WhisperTranscription {
  segments: Array<{
    id: number;
    seek: number;
    start: number;
    end: number;
    text: string;
    tokens: number[];
    temperature: number;
    avg_logprob: number;
    compression_ratio: number;
    no_speech_prob: number;
  }>;
  language: string;
}

/**
 * Tool for transcribing audio files using configurable speech-to-text providers.
 * Supports multiple providers through the SpeechService abstraction layer.
 */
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
            description: "The ID of the STT connection to use. If not provided, will use a default connection.",
            required: false,
        }
    ],
    /**
     * Execute the audio transcription tool
     * @param params - Tool parameters including audio file path and optional connection ID
     * @returns JSON string containing the transcription result
     */
    executor: async (params: {
        audioFilePath: string,
        connectionId?: string,
        outputFormat?: 'json' | 'txt' | 'srt' | 'vtt' | 'csv'
    }) => {
        try {
            if (typeof params.audioFilePath !== 'string' || params.audioFilePath.trim().length === 0) {
                throw new Error('audioFilePath is required');
            }
            // Initialize the speech service
            const speechService = new SpeechService();
            
            // Use provided connection ID or default to 'faster-whisper' for backward compatibility
            const connectionId = params.connectionId || 'faster-whisper';
            
            // Initialize the STT processor with the specified connection
            await speechService.initializeSTT(connectionId);
            
            // Transcribe the audio file
            const result = await speechService.transcribe(params.audioFilePath);
            
            // Return the result as JSON string
            return JSON.stringify(result, null, 2);
        } catch (error) {
            // Handle errors appropriately with meaningful error messages
            const errorMessage = error instanceof Error ? error.message : String(error);
            throw new Error(`Failed to transcribe audio: ${errorMessage}`);
        }
    }
};
